"""Call mutations inside transaction.atomic after locking the warehouse.

Orders, inventory and layouts share that lock on PostgreSQL. SQLite rejects a
competing write with 409; retry the unchanged command/key after reloading.
"""
import hashlib
import json
import uuid
from datetime import timedelta

from django.shortcuts import get_object_or_404
from django.db.models import F, Sum
from django.utils import timezone

from identity.errors import IdentityError
from identity.models import AuditEvent, User, WarehouseMembership
from identity.services import warehouse_role
from inventory import services as stock
from inventory.models import Balance, Location, PickTask, Reservation, StockPolicy
from .models import Allocation, DispatchDocument, Order, OrderEvent, OrderLine, Shipment
from .presentation import OPEN, SHIPPED, order_data


def fail(code, message):
    raise IdentityError(code, message, 409)


def line_amounts(lines):
    amounts = {line['skuId']: stock.units(line['quantity']) for line in lines}
    if len(amounts) != len(lines):
        fail('DUPLICATE_SKU', 'Combine duplicate SKU lines.')
    return amounts


def replay(warehouse, operation, data):
    fingerprint = hashlib.sha256(json.dumps({'operation': operation, 'data': data}, sort_keys=True, default=str).encode()).hexdigest()
    event = OrderEvent.objects.filter(warehouse=warehouse, idempotency_key=data['idempotencyKey']).first()
    if event and event.request_hash != fingerprint:
        fail('IDEMPOTENCY_CONFLICT', 'This request key was already used for a different command.')
    return event, fingerprint


def check_revision(order, data):
    if order.revision != data['expectedRevision']:
        fail('ORDER_CONFLICT', 'This order changed. Reload before submitting a new command.')


def stock_entry(order, actor, kind, data, fingerprint, reason):
    # Separate namespace from phase-3 API request keys; one stock transaction per command.
    key = 'order-' + hashlib.sha256(data['idempotencyKey'].encode()).hexdigest()
    return stock.begin(order.warehouse, actor, kind, {'idempotencyKey': key}, fingerprint, reason, order.code)


def record(order, actor, kind, data, fingerprint, **extra):
    order.revision += 1
    order.save(update_fields=['revision', 'cancelled', 'hold_expires_at'])
    result = {'order': order_data(order), **extra}
    OrderEvent.objects.create(order=order, warehouse=order.warehouse, kind=kind,
        idempotency_key=data['idempotencyKey'], request_hash=fingerprint, actor=actor,
        reason=data.get('reason', ''), revision=order.revision, result=result)
    AuditEvent.objects.create(actor=actor, action='order.' + kind, target=str(order.pk))
    return result, False


def create(warehouse, actor, data):
    old, fingerprint = replay(warehouse, 'create', data)
    if old:
        return old.result, True
    amounts = line_amounts(data['lines'])
    code = data['code'].upper()
    if len(code) > 80:
        fail('INVALID_CODE', 'Order code is too long after normalization.')
    order = Order.objects.create(warehouse=warehouse, code=code, customer_name=data['customerName'],
        ship_to=data['shipTo'], reference=data['reference'],
        priority=data.get('priority', Order.Priority.STANDARD),
        sla_deadline=data.get('slaDeadline'),
        allow_partial=data['allowPartial'], created_by=actor)
    for sku_id, amount in amounts.items():
        OrderLine.objects.create(order=order, sku=stock.sku_for(warehouse, sku_id), quantity=amount)
    return record(order, actor, 'created', data, fingerprint)


def _auto_assign_pool(warehouse):
    """Build load-balanced picker pool (prefer active operators, fallback to active managers)."""
    from django.db.models import Count
    pool_qs = User.objects.filter(
        is_active=True,
        warehouse_memberships__warehouse=warehouse,
        warehouse_memberships__is_active=True,
        warehouse_memberships__role='operator',
    ).distinct().order_by('id')
    users = list(pool_qs)
    if not users:
        users = list(User.objects.filter(
            is_active=True,
            warehouse_memberships__warehouse=warehouse,
            warehouse_memberships__is_active=True,
            warehouse_memberships__role='manager',
        ).distinct().order_by('id'))
    if not users:
        return []
    counts = dict(
        PickTask.objects.filter(
            reservation__balance__location__warehouse=warehouse,
            status='pending',
            assigned_to_id__in=[u.pk for u in users],
        ).values('assigned_to_id').annotate(cnt=Count('id')).values_list('assigned_to_id', 'cnt')
    )
    return [[counts.get(u.pk, 0), u.pk, u] for u in users]


def _pick_next_assignee(pool):
    """Pick the least-loaded staff member and increment their in-flight count for round-robin balance."""
    if not pool:
        return None
    pool.sort(key=lambda item: (item[0], item[1]))
    chosen = pool[0]
    chosen[0] += 1
    return chosen[2]


def auto_assign_task(warehouse, task):
    pool = _auto_assign_pool(warehouse)
    assignee = _pick_next_assignee(pool)
    if assignee is None:
        return None
    task.assigned_to = assignee
    task.revision += 1
    task.save(update_fields=['assigned_to', 'revision'])
    return assignee


def allocate(order, actor, data, fingerprint):
    if order.cancelled:
        fail('ORDER_CLOSED', 'This order has been cancelled.')
    if order.shipments.filter(status__in=OPEN).exists():
        fail('OPEN_SHIPMENT', 'Complete or cancel the current shipment before allocating another.')
    outstanding = {}
    lines = {line.sku_id: line for line in order.lines.select_related('sku')}
    shipped_by_line = {}
    if order.shipments.filter(status__in=SHIPPED).exists():
        for row in Allocation.objects.filter(
            shipment__order=order, shipment__status__in=SHIPPED,
        ).values('line_id').annotate(total=Sum('reservation__quantity')):
            shipped_by_line[row['line_id']] = row['total'] or 0
    for sku_id, line in lines.items():
        shipped = shipped_by_line.get(line.pk, 0)
        if line.quantity > shipped:
            outstanding[sku_id] = line.quantity - shipped
    if not outstanding:
        fail('ORDER_COMPLETE', 'All ordered goods have already been dispatched.')
    requested = line_amounts(data['lines']) if 'lines' in data else outstanding
    if any(sku not in outstanding or amount > outstanding[sku] for sku, amount in requested.items()):
        fail('EXCEEDS_ORDER', 'Requested goods exceed the outstanding order quantities.')
    if not order.allow_partial and requested != outstanding:
        fail('PARTIAL_NOT_ALLOWED', 'This order requires all outstanding lines in one shipment.')
    shipment = Shipment.objects.create(order=order)
    entry = stock_entry(order, actor, 'order_reserve', data, fingerprint, 'Stock allocated to shipment')
    # One staff member owns the whole order (pick -> pack -> label -> dispatch), balanced by workload.
    existing_owner = PickTask.objects.filter(
        reservation__order_allocation__shipment__order=order, assigned_to__isnull=False,
    ).exclude(status='cancelled').values_list('assigned_to', flat=True).first()
    order_assignee = User.objects.filter(pk=existing_owner, is_active=True).first() if existing_owner else None
    if order_assignee is None:
        order_assignee = _pick_next_assignee(_auto_assign_pool(order.warehouse))
    for sku_id, amount in sorted(requested.items()):
        candidates = list(Balance.objects.filter(location__warehouse=order.warehouse, sku_id=sku_id,
            location__is_active=True, location__kind='bin', location__bin__is_active=True).exclude(
            location__bin__status__in=['blocked', 'reserved']).select_related('location__bin').order_by(
            'location__bin__zone', 'location__bin__aisle', 'location__bin__rack',
            'location__bin__level', 'location__bin__position', 'location__code', 'id'))
        policy = StockPolicy.objects.filter(warehouse=order.warehouse, sku_id=sku_id).first()
        if policy and policy.safety_stock > 0:
            total_eligible = sum(max(0, b.on_hand - b.reserved) for b in candidates)
            if total_eligible - amount < policy.safety_stock:
                fail('INSUFFICIENT_STOCK', f'Not enough ATP stock above safety buffer for SKU {lines[sku_id].sku.code}.')
        for balance in candidates:
            take = min(amount, balance.on_hand - balance.reserved)
            if take <= 0:
                continue
            stock.apply(entry, balance, reserved=take)
            hold = Reservation.objects.create(balance=balance, quantity=take, order_reference=order.code, created_transaction=entry)
            PickTask.objects.create(reservation=hold, bin=balance.location.bin, assigned_to=order_assignee)
            Allocation.objects.create(shipment=shipment, line=lines[sku_id], reservation=hold)
            amount -= take
            if amount == 0:
                break
        if amount:
            fail('INSUFFICIENT_STOCK', f'Not enough eligible stock for SKU {lines[sku_id].sku.code}. No goods were reserved; choose an explicit partial shipment if permitted.')
    ttl_minutes = data.get('holdTtlMinutes')
    if ttl_minutes:
        order.hold_expires_at = timezone.now() + timedelta(minutes=ttl_minutes)
    return {'shipmentId': str(shipment.pk), 'transactionId': str(entry.pk)}


def assigned_user(warehouse, user_id):
    user = get_object_or_404(User, pk=user_id, is_active=True)
    if not (user.is_superuser or WarehouseMembership.objects.filter(user=user, warehouse=warehouse, is_active=True, role__in=['manager', 'operator']).exists()):
        fail('INVALID_ASSIGNEE', 'Choose an active operator or manager assigned to this warehouse.')
    return user


def assign(order, actor, allocation, data, fingerprint):
    task = allocation.reservation.picktask
    if task.status != 'pending' or allocation.shipment.status not in OPEN:
        fail('TASK_CLOSED', 'Only pending picks can be assigned.')
    task.assigned_to = assigned_user(order.warehouse, data['userId'])
    task.revision += 1
    task.save(update_fields=['assigned_to', 'revision'])
    return {'pickTaskId': task.pk}


def pick(order, actor, allocation, data, fingerprint):
    hold = allocation.reservation
    task = hold.picktask
    if task.status != 'pending' or hold.status != 'active' or allocation.shipment.status not in {'allocated', 'picking'}:
        fail('TASK_CLOSED', 'This pick has already been completed or cancelled.')
    if task.assigned_to_id is None:
        fail('ASSIGNMENT_REQUIRED', 'Assign this pick before confirming it.')
    assigned_user(order.warehouse, task.assigned_to_id)
    if task.assigned_to_id != actor.pk and warehouse_role(actor, order.warehouse) != 'manager':
        raise IdentityError('FORBIDDEN', 'Only the assigned picker or a warehouse manager can complete this task.', 403)
    if not stock.eligible(hold.balance.location):
        fail('NOT_ELIGIBLE', 'The source bin is blocked, reserved or inactive. Resolve it before picking.')
    target = stock.location_for(order.warehouse, data['stagingLocationId'], destination=True)
    if target.kind != 'transit':
        fail('STAGING_REQUIRED', 'Picked goods must go to a transit / staging location.')
    entry = stock_entry(order, actor, 'order_pick', data, fingerprint, 'Picked goods moved to staging')
    hold.balance.refresh_from_db()
    stock.apply(entry, hold.balance, on_hand=-hold.quantity, reserved=-hold.quantity)
    destination = stock.balance_for(target, hold.balance.sku)
    stock.apply(entry, destination, on_hand=hold.quantity, reserved=hold.quantity)
    hold.balance = destination
    hold.save(update_fields=['balance'])
    task.status = 'completed'
    task.completed_by = actor
    task.completed_at = timezone.now()
    task.revision += 1
    task.save(update_fields=['status', 'completed_by', 'completed_at', 'revision'])
    shipment = allocation.shipment
    shipment.status = 'picking' if shipment.allocations.filter(reservation__picktask__status='pending').exists() else 'picked'
    shipment.save(update_fields=['status'])
    return {'shipmentId': str(shipment.pk), 'transactionId': str(entry.pk)}


def pack(order, actor, shipment, data, fingerprint):
    if shipment.status != 'picked':
        fail('PICKS_REQUIRED', 'Complete every pick in this shipment before packing.')
    expected = {}
    for a in shipment.allocations.select_related('line', 'reservation'):
        expected[a.line.sku_id] = expected.get(a.line.sku_id, 0) + a.reservation.quantity
    if line_amounts(data['lines']) != expected:
        fail('PACK_MISMATCH', 'Packed SKU quantities must exactly match the picked shipment. Short dispatch is not allowed.')
    shipment.package_count = data['packageCount']
    shipment.status = 'packed'
    shipment.packed_at = timezone.now()
    shipment.save(update_fields=['package_count', 'status', 'packed_at'])
    return {'shipmentId': str(shipment.pk)}


def dispatch(order, actor, shipment, data, fingerprint):
    if shipment.status != 'packed':
        fail('NOT_PACKED', 'Only a packed shipment can be dispatched, once.')
    entry = stock_entry(order, actor, 'order_dispatch', data, fingerprint, 'Goods issued against shipment')
    document_lines = []
    for a in shipment.allocations.select_related('reservation__balance__location', 'line__sku__unit'):
        hold = a.reservation
        if hold.status != 'active' or hold.balance.location.kind != 'transit' or not hold.balance.location.is_active:
            fail('INVALID_HOLD', 'The shipment must have active holds in an active staging location.')
        # Refetch: multiple allocations can share a staging balance after picking.
        balance = Balance.objects.get(pk=hold.balance_id)
        stock.apply(entry, balance, on_hand=-hold.quantity, reserved=-hold.quantity)
        hold.status = 'consumed'
        hold.released_transaction = entry
        hold.save(update_fields=['status', 'released_transaction'])
        document_lines.append({'skuId': a.line.sku_id, 'skuCode': a.line.sku.code,
            'skuName': a.line.sku.name, 'unit': a.line.sku.unit.code, 'quantity': stock.quantity(hold.quantity),
            'sourceBinId': hold.picktask.bin_id, 'stagingLocationId': balance.location_id})
    shipment.status = 'dispatched'
    shipment.carrier = data['carrier']
    shipment.tracking_reference = data['trackingReference']
    shipment.dispatched_at = timezone.now()
    shipment.save(update_fields=['status', 'carrier', 'tracking_reference', 'dispatched_at'])
    order.hold_expires_at = None
    doc_id = uuid.uuid4()
    document = DispatchDocument.objects.create(id=doc_id, number='OUT-' + doc_id.hex.upper(), shipment=shipment, transaction=entry,
        snapshot={'warehouseId': order.warehouse_id, 'orderId': str(order.pk), 'orderCode': order.code,
                  'shipmentId': str(shipment.pk), 'customerName': order.customer_name, 'shipTo': order.ship_to,
                  'actorId': actor.pk, 'issuedAt': shipment.dispatched_at.isoformat(),
                  'carrier': shipment.carrier, 'trackingReference': shipment.tracking_reference,
                  'packageCount': shipment.package_count, 'lines': document_lines})
    return {'shipmentId': str(shipment.pk), 'documentId': str(document.pk), 'transactionId': str(entry.pk)}


def delivery(order, actor, shipment, data, fingerprint):
    if shipment.status not in {'dispatched', 'delivery_failed'}:
        fail('NOT_IN_DELIVERY', 'Only an undelivered dispatched shipment accepts a delivery update.')
    if data['outcome'] == 'delivered':
        shipment.status = 'delivered'
        shipment.delivered_to = data['deliveredTo']
        shipment.delivery_reference = data['deliveryReference']
        shipment.delivered_at = timezone.now()
    else:
        shipment.status = 'delivery_failed'
    shipment.save(update_fields=['status', 'delivered_to', 'delivery_reference', 'delivered_at'])
    return {'shipmentId': str(shipment.pk)}


def release_shipments(order, actor, shipments, data, fingerprint):
    disposal = data.get('disposal') or 'staging'
    reason = data['reason']
    if disposal == 'qc_hold':
        reason = f'Cancel after pick · QC Hold: {reason}'[:500]
    elif disposal == 'restock':
        reason = f'Cancel after pick · Restock: {reason}'[:500]
    entry = stock_entry(order, actor, 'order_release', data, fingerprint, reason)
    for shipment in shipments:
        for a in shipment.allocations.select_related('reservation__picktask__bin', 'reservation__balance__location'):
            hold = a.reservation
            if hold.status != 'active':
                fail('INVALID_HOLD', 'A shipment hold is no longer active.')
            balance = Balance.objects.get(pk=hold.balance_id)
            if disposal == 'restock' and balance.location.kind == 'transit':
                source_loc = Location.objects.filter(
                    warehouse=order.warehouse, bin_id=hold.picktask.bin_id, is_active=True,
                ).first()
                if source_loc:
                    stock.apply(entry, balance, on_hand=-hold.quantity, reserved=-hold.quantity)
                    dest = stock.balance_for(source_loc, balance.sku)
                    stock.apply(entry, dest, on_hand=hold.quantity)
                else:
                    stock.apply(entry, balance, reserved=-hold.quantity)
            elif disposal == 'qc_hold' and balance.location.kind == 'transit':
                # Isolate cancelled picked stock out of sellable/staging on_hand (QC Hold — Slide 10)
                stock.apply(entry, balance, on_hand=-hold.quantity, reserved=-hold.quantity)
            else:
                stock.apply(entry, balance, reserved=-hold.quantity)
            hold.status = 'released'
            hold.released_transaction = entry
            hold.save(update_fields=['status', 'released_transaction'])
            PickTask.objects.filter(reservation=hold, status='pending').update(status='cancelled', revision=F('revision') + 1)
        shipment.status = 'cancelled'
        shipment.save(update_fields=['status'])
    order.hold_expires_at = None
    return {'transactionId': str(entry.pk), 'disposal': disposal}


def cancel_shipment(order, actor, shipment, data, fingerprint):
    if shipment.status not in OPEN:
        fail('SHIPMENT_CLOSED', 'Only an unshipped shipment can be cancelled. Dispatched goods require a separate returns process.')
    return {**release_shipments(order, actor, [shipment], data, fingerprint), 'shipmentId': str(shipment.pk)}


def cancel_order(order, actor, data, fingerprint):
    if order.cancelled:
        fail('ORDER_CLOSED', 'This order has already been cancelled.')
    # Cancel only the outstanding quantity; never reverse previously dispatched goods.
    if order_data(order)['status'] in {'dispatched', 'delivered'}:
        fail('ORDER_COMPLETE', 'All goods have been dispatched. Use a separate returns process.')
    shipments = list(order.shipments.filter(status__in=OPEN))
    result = release_shipments(order, actor, shipments, data, fingerprint) if shipments else {}
    order.cancelled = True
    return result


def command(warehouse, actor, order_id, action, data, *, shipment_id=None, task_id=None):
    order = get_object_or_404(Order, pk=order_id, warehouse=warehouse)
    old, fingerprint = replay(warehouse, f'{action}:{order.pk}:{shipment_id}:{task_id}', data)
    if old:
        return old.result, True
    check_revision(order, data)
    if task_id is not None:
        allocation = get_object_or_404(Allocation.objects.select_related('reservation__balance__location__bin', 'reservation__picktask', 'shipment'),
                                       shipment__order=order, reservation__picktask__pk=task_id)
        result = {'assign': assign, 'pick': pick}[action](order, actor, allocation, data, fingerprint)
    elif shipment_id is not None:
        shipment = get_object_or_404(Shipment, pk=shipment_id, order=order)
        result = {'pack': pack, 'dispatch': dispatch, 'delivery': delivery, 'release': cancel_shipment}[action](order, actor, shipment, data, fingerprint)
    else:
        result = {'allocate': allocate, 'cancel': cancel_order}[action](order, actor, data, fingerprint)
    return record(order, actor, action, data, fingerprint, **result)


def release_expired_holds(warehouse, actor, reason='Reservation expired past hold TTL'):
    now = timezone.now()
    expired_orders = list(
        Order.objects.filter(
            warehouse=warehouse,
            cancelled=False,
            hold_expires_at__isnull=False,
            hold_expires_at__lte=now,
        ).order_by('hold_expires_at', 'id')
    )
    released_ids = []
    for order in expired_orders:
        stale_shipments = list(order.shipments.filter(status__in={'allocated', 'picking'}))
        if not stale_shipments:
            order.hold_expires_at = None
            order.save(update_fields=['hold_expires_at'])
            continue
        idem_key = f'expire-{order.pk.hex[:16]}-r{order.revision}'
        data = {'idempotencyKey': idem_key, 'expectedRevision': order.revision, 'reason': reason}
        old, fingerprint = replay(warehouse, f'expired_release:{order.pk}', data)
        if old:
            continue
        result = release_shipments(order, actor, stale_shipments, data, fingerprint)
        record(order, actor, 'expired_release', data, fingerprint, **result)
        released_ids.append(str(order.pk))
    return {'releasedCount': len(released_ids), 'orderIds': released_ids}
