import json
import time

from django.contrib.sessions.models import Session
from django.db import close_old_connections
from django.db.models import Max
from django.http import StreamingHttpResponse
from django.utils import timezone
from django.utils.crypto import constant_time_compare
from rest_framework import serializers
from rest_framework.decorators import api_view, renderer_classes
from rest_framework.renderers import BaseRenderer, JSONRenderer

from catalog.models import Bin, Layout
from identity.models import User
from identity.services import accessible_warehouses, warehouse_role
from inventory import services as stock
from inventory import slotting
from inventory.models import Balance, Location
from inventory.views import parsed, response, write_operation
from .events import current_seq, wait_for_change
from .models import WarehouseEvent
from .serializers import BatchCompleteInput, CompleteInput, CursorInput, PutawayInput, TaskListInput
from .services import allocation_rows, batch_groups, complete, complete_batch, complete_putaway, putaway_candidates, route_sort_key, task_data
from .simulator import run_mega_sale_simulation


def cursor(warehouse):
    return WarehouseEvent.objects.filter(warehouse=warehouse).aggregate(value=Max('id'))['value'] or 0


@api_view(['GET'])
@write_operation
def tasks(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, lock=True)
    data = parsed(TaskListInput, request.query_params)
    rows = allocation_rows(warehouse).filter(reservation__picktask__status=data['status']).order_by('id')
    if warehouse_role(request.user, warehouse) != 'manager':
        rows = rows.filter(reservation__picktask__assigned_to=request.user)
    ordered = sorted(rows, key=route_sort_key) if data['status'] == 'pending' else list(rows)
    total = len(ordered)
    page_rows = ordered[data['offset']:data['offset'] + data['limit']]
    return response({'items': [task_data(a) for a in page_rows],
        'total': total, 'offset': data['offset'], 'limit': data['limit'], 'cursor': cursor(warehouse),
        'staging': [{'id': loc.pk, 'code': loc.code} for loc in Location.objects.filter(warehouse=warehouse, kind='transit', is_active=True).order_by('code')]})


@api_view(['GET'])
@write_operation
def staff_orders(request, warehouse_id):
    """Return active fulfillment orders synced with pick -> pack -> dispatch stages for Staff UI."""
    from inventory.models import CycleCountProposal
    from orders.models import Order

    warehouse = stock.scope(request, warehouse_id, lock=True)
    role = warehouse_role(request.user, warehouse)
    shortage_qs = CycleCountProposal.objects.filter(
        warehouse=warehouse,
        source='picking_shortage',
        status='pending',
    ).values_list('reason', flat=True)
    shortage_reasons = list(shortage_qs)

    orders_qs = (
        Order.objects.filter(warehouse=warehouse, cancelled=False)
        .select_related('channel_link__account')
        .prefetch_related(
            'lines__sku__unit',
            'shipments__allocations__reservation__picktask__bin',
            'shipments__allocations__reservation__picktask__assigned_to',
            'shipments__allocations__line__sku__unit',
        )
        .order_by('-created_at', 'id')
    )

    active_statuses = {'allocated', 'picking', 'picked', 'packed'}
    items = []
    for order in orders_qs:
        shipments = list(order.shipments.all())
        if not shipments:
            continue
        shipment = next((s for s in shipments if s.status in active_statuses), None) or shipments[-1]
        if shipment.status == 'cancelled':
            continue
        allocs = list(shipment.allocations.all())
        if not allocs:
            continue
        task_list = [task_data(a) for a in sorted(allocs, key=route_sort_key)]
        if role != 'manager' and not any(t['assignedToId'] == request.user.pk for t in task_list):
            continue
        if role != 'manager':
            task_list = [t for t in task_list if t['assignedToId'] == request.user.pk]
        channel_link = getattr(order, 'channel_link', None)
        platform = channel_link.account.platform if channel_link else ''
        owner_name = next((t['assignedTo'] for t in task_list if t.get('assignedTo')), None)
        lines_summary = []
        by_sku = {}
        for a in allocs:
            sku = a.line.sku
            row = by_sku.setdefault(sku.pk, {
                'skuId': sku.pk, 'skuCode': sku.code, 'skuName': sku.name, 'unit': sku.unit.code, 'qtyUnits': 0,
            })
            row['qtyUnits'] += a.reservation.quantity
        for row in by_sku.values():
            lines_summary.append({
                'skuId': row['skuId'], 'skuCode': row['skuCode'], 'skuName': row['skuName'],
                'unit': row['unit'], 'quantity': stock.quantity(row['qtyUnits']),
            })
        shortage_count = sum(1 for r in shortage_reasons if order.code in (r or ''))
        items.append({
            'id': str(order.pk),
            'code': order.code,
            'customerName': order.customer_name,
            'shipTo': order.ship_to,
            'platform': platform,
            'assignedTo': owner_name,
            'priority': order.priority,
            'slaDeadline': order.sla_deadline.isoformat() if order.sla_deadline else None,
            'revision': order.revision,
            'status': shipment.status,
            'createdAt': order.created_at.isoformat(),
            'shipment': {
                'id': str(shipment.pk),
                'status': shipment.status,
                'packageCount': shipment.package_count,
                'carrier': shipment.carrier,
                'trackingReference': shipment.tracking_reference,
                'packedAt': shipment.packed_at.isoformat() if shipment.packed_at else None,
                'dispatchedAt': shipment.dispatched_at.isoformat() if shipment.dispatched_at else None,
            },
            'lines': lines_summary,
            'tasks': task_list,
            'pendingPickCount': sum(1 for t in task_list if t['status'] == 'pending'),
            'completedPickCount': sum(1 for t in task_list if t['status'] == 'completed'),
            'shortageCount': shortage_count,
        })

    # Sort express & active workflow stages first
    stage_rank = {'allocated': 0, 'picking': 0, 'picked': 1, 'packed': 2, 'dispatched': 4, 'delivered': 5, 'delivery_failed': 5}
    items.sort(key=lambda o: (
        stage_rank.get(o['status'], 5),
        0 if o['priority'] == 'express' else 1,
        o['slaDeadline'] or '9999',
        o['createdAt'],
    ))
    return response({
        'items': items,
        'total': len(items),
        'role': role,
        'cursor': cursor(warehouse),
        'staging': [{'id': loc.pk, 'code': loc.code} for loc in Location.objects.filter(warehouse=warehouse, kind='transit', is_active=True).order_by('code')],
    })


CARRIER_BY_PLATFORM = {
    'shopee': ('SPX Express', 'SPXVN'),
    'lazada': ('Lazada Express (LEX)', 'LEXVN'),
    'tiktok': ('J&T Express', 'JTVN'),
}


def _staff_order_scope(request, warehouse, order_id):
    """Load an order's active shipment and make sure the employee owns it (managers may act on any)."""
    from identity.errors import IdentityError
    from inventory.models import PickTask
    from orders.models import Order

    order = Order.objects.filter(pk=order_id, warehouse=warehouse, cancelled=False).first()
    if order is None:
        raise IdentityError('NOT_FOUND', 'Không tìm thấy đơn hàng.', 404)
    shipment = order.shipments.exclude(status='cancelled').order_by('-created_at', '-id').first()
    if shipment is None:
        raise IdentityError('NO_SHIPMENT', 'Đơn hàng chưa được cấp phát.', 409)
    if warehouse_role(request.user, warehouse) != 'manager' and not PickTask.objects.filter(
            reservation__order_allocation__shipment=shipment, assigned_to=request.user).exists():
        raise IdentityError('FORBIDDEN', 'Đơn hàng này được giao cho nhân viên khác.', 403)
    return order, shipment


def _label_payload(order, shipment):
    lines = {}
    for a in shipment.allocations.select_related('line__sku__unit', 'reservation'):
        row = lines.setdefault(a.line.sku_id, {'skuCode': a.line.sku.code, 'skuName': a.line.sku.name,
                                               'unit': a.line.sku.unit.code, 'units': 0})
        row['units'] += a.reservation.quantity
    channel_link = getattr(order, 'channel_link', None)
    return {
        'orderId': str(order.pk), 'orderCode': order.code, 'shipmentId': str(shipment.pk),
        'status': shipment.status, 'carrier': shipment.carrier, 'trackingReference': shipment.tracking_reference,
        'packageCount': shipment.package_count, 'customerName': order.customer_name, 'shipTo': order.ship_to,
        'priority': order.priority, 'platform': channel_link.account.platform if channel_link else '',
        'shopName': channel_link.account.shop_name if channel_link else '',
        'warehouseName': order.warehouse.name,
        'lines': [{'skuCode': r['skuCode'], 'skuName': r['skuName'], 'unit': r['unit'],
                   'quantity': stock.quantity(r['units'])} for r in lines.values()],
    }


class StaffPackInput(serializers.Serializer):
    packageCount = serializers.IntegerField(min_value=1, max_value=10000)


class StaffDispatchInput(serializers.Serializer):
    scannedTracking = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')


@api_view(['POST'])
@write_operation
def staff_order_pack(request, warehouse_id, order_id):
    """Step 2: the assigned employee confirms packing; packed lines always equal the picked lines."""
    from decimal import Decimal
    from uuid import uuid4
    from orders import services as order_services

    warehouse = stock.scope(request, warehouse_id, write=True)
    data = parsed(StaffPackInput, request.data)
    order, shipment = _staff_order_scope(request, warehouse, order_id)
    totals = {}
    for a in shipment.allocations.select_related('reservation'):
        totals[a.line.sku_id] = totals.get(a.line.sku_id, 0) + a.reservation.quantity
    command = {'idempotencyKey': f'staff-pack-{uuid4().hex}', 'expectedRevision': order.revision,
               'packageCount': data['packageCount'],
               'lines': [{'skuId': sku_id, 'quantity': Decimal(stock.quantity(units))} for sku_id, units in totals.items()]}
    result, _ = order_services.command(warehouse, request.user, order.pk, 'pack', command, shipment_id=shipment.pk)
    shipment.refresh_from_db()
    return response({**_label_payload(order, shipment), 'order': result.get('order')}, 201)


@api_view(['POST'])
@write_operation
def staff_order_label(request, warehouse_id, order_id):
    """Step 3: generate (once) and return the shipping label for a packed shipment."""
    import secrets
    from identity.errors import IdentityError
    from identity.models import AuditEvent

    warehouse = stock.scope(request, warehouse_id, write=True)
    order, shipment = _staff_order_scope(request, warehouse, order_id)
    if shipment.status not in ('packed', 'dispatched', 'delivered', 'delivery_failed'):
        raise IdentityError('NOT_PACKED', 'Đóng gói đơn hàng trước khi in tem vận chuyển.', 409)
    reprint = bool(shipment.tracking_reference)
    if not reprint:
        channel_link = getattr(order, 'channel_link', None)
        carrier, prefix = CARRIER_BY_PLATFORM.get(channel_link.account.platform if channel_link else '', ('Giao Hàng Nhanh (GHN)', 'GHNVN'))
        shipment.carrier = carrier
        shipment.tracking_reference = f'{prefix}{secrets.randbelow(10**10):010d}'
        shipment.save(update_fields=['carrier', 'tracking_reference'])
    AuditEvent.objects.create(actor=request.user, action='shipment.label_reprinted' if reprint else 'shipment.label_printed',
                              target=str(shipment.pk))
    from .events import emit
    emit(warehouse.pk, 'shipment.label-printed', {'orderId': str(order.pk), 'shipmentId': str(shipment.pk)})
    return response({**_label_payload(order, shipment), 'reprint': reprint}, 200 if reprint else 201)


@api_view(['POST'])
@write_operation
def staff_order_dispatch(request, warehouse_id, order_id):
    """Step 4: hand the labelled parcel to the carrier (goods issue + immutable dispatch document)."""
    from uuid import uuid4
    from identity.errors import IdentityError
    from orders import services as order_services

    warehouse = stock.scope(request, warehouse_id, write=True)
    data = parsed(StaffDispatchInput, request.data)
    order, shipment = _staff_order_scope(request, warehouse, order_id)
    if shipment.status != 'packed':
        raise IdentityError('NOT_PACKED', 'Chỉ xuất kho được đơn đã đóng gói.', 409)
    if not shipment.tracking_reference:
        raise IdentityError('LABEL_REQUIRED', 'In tem vận chuyển trước khi bàn giao xuất kho.', 409)
    scanned = data['scannedTracking'].strip().upper()
    if scanned and scanned != shipment.tracking_reference.upper():
        raise IdentityError('TRACKING_MISMATCH', 'Mã vận đơn vừa quét không khớp với tem của đơn này.', 409)
    command = {'idempotencyKey': f'staff-dispatch-{uuid4().hex}', 'expectedRevision': order.revision,
               'carrier': shipment.carrier, 'trackingReference': shipment.tracking_reference}
    result, _ = order_services.command(warehouse, request.user, order.pk, 'dispatch', command, shipment_id=shipment.pk)
    shipment.refresh_from_db()
    return response({**_label_payload(order, shipment), 'documentId': result.get('documentId'), 'order': result.get('order')}, 201)


@api_view(['GET'])
@write_operation
def batch_picks(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, lock=True)
    rows = allocation_rows(warehouse).filter(reservation__picktask__status='pending')
    if warehouse_role(request.user, warehouse) != 'manager':
        rows = rows.filter(reservation__picktask__assigned_to=request.user)
    groups = batch_groups(rows)
    return response({
        'items': groups,
        'total': len(groups),
        'cursor': cursor(warehouse),
        'staging': [{'id': loc.pk, 'code': loc.code} for loc in Location.objects.filter(warehouse=warehouse, kind='transit', is_active=True).order_by('code')],
    })


@api_view(['POST'])
@write_operation
def complete_batch_picks(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True)
    result, replayed = complete_batch(warehouse, request.user, parsed(BatchCompleteInput, request.data))
    return response({**result, 'replayed': replayed}, 200 if replayed else 201)


@api_view(['GET', 'POST'])
@write_operation
def staff_putaway(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST', lock=True)
    if request.method == 'GET':
        return response({**putaway_candidates(warehouse), 'cursor': cursor(warehouse)})
    result, replayed = complete_putaway(warehouse, request.user, parsed(PutawayInput, request.data))
    return response(result, 200 if replayed else 201)


@api_view(['POST'])
@write_operation
def complete_task(request, warehouse_id, task_id):
    warehouse = stock.scope(request, warehouse_id, write=True)
    result, replayed = complete(warehouse, request.user, task_id, parsed(CompleteInput, request.data))
    return response({**result, 'replayed': replayed}, 200 if replayed else 201)


def live_bin(bin, balances, abc_by_sku=None, bin_zones=None, bin_distances=None, bin_groups=None):
    abc_by_sku = abc_by_sku or {}
    bin_zones = bin_zones or {}
    bin_distances = bin_distances or {}
    bin_groups = bin_groups or {}
    stocked = [b for b in balances if b.on_hand > 0]
    if bin.status in ('blocked', 'reserved'):
        state = bin.status
    elif not stocked:
        state = 'empty'
    elif all(b.reserved == b.on_hand for b in stocked):
        state = 'reserved'
    else:
        state = 'partial' if bin.status == 'partial' or any(b.reserved > 0 for b in stocked) else 'occupied'

    bin_zone = bin_zones.get(bin.pk, 'C')
    bin_group = bin_groups.get(bin.pk, 'general')
    seg = slotting.analyze_bin_segregation(bin, bin_group, stocked)

    # Determine dominant ABC class stored in this bin by unreserved (available) volume first,
    # falling back to total on-hand volume if all units are currently reserved for picking.
    abc_class = None
    if stocked:
        unres_totals = {'A': 0, 'B': 0, 'C': 0}
        onhand_totals = {'A': 0, 'B': 0, 'C': 0}
        for b in stocked:
            tier = abc_by_sku.get(b.sku_id, {}).get('abcClass', 'C')
            unres_totals[tier] += max(0, b.on_hand - b.reserved)
            onhand_totals[tier] += b.on_hand
        pool = unres_totals if sum(unres_totals.values()) > 0 else onhand_totals
        abc_class = max(('A', 'B', 'C'), key=lambda t: (pool[t], {'A': 3, 'B': 2, 'C': 1}[t]))

    stock_rows = []
    has_movable_mismatch = False
    for b in stocked:
        info = abc_by_sku.get(b.sku_id, {})
        sku_abc = info.get('abcClass', 'C')
        sku_group = slotting.normalize_storage_group(b.sku.storage_group)
        rec_code = info.get('recommendedBinCode', '')
        avail_u = b.on_hand - b.reserved if stock.eligible(b.location) else 0
        row_conflict = b.sku_id in seg['conflictingSkuIds']
        aligned = bool((not rec_code or rec_code == bin.code or sku_abc == bin_zone) and not row_conflict)
        if not aligned and avail_u > 0:
            has_movable_mismatch = True
        stock_rows.append({
            'skuId': b.sku_id, 'skuCode': b.sku.code, 'skuName': b.sku.name, 'unit': b.sku.unit.code,
            'storageGroup': sku_group, 'storageGroupLabel': slotting.storage_group_label(sku_group),
            'segregationConflict': row_conflict,
            'onHand': stock.quantity(b.on_hand), 'reserved': stock.quantity(b.reserved),
            'available': stock.quantity(avail_u), 'revision': b.revision,
            'abcClass': sku_abc, 'recommendedBinCode': rec_code, 'slottingAligned': aligned,
        })

    slotted_abc = (bin.slotted_abc or None) if state != 'empty' else None
    return {
        'id': bin.pk, 'code': bin.code, 'rack': bin.rack, 'level': bin.level, 'position': bin.position,
        'zone': bin.zone, 'aisle': bin.aisle, 'state': state, 'operationalStatus': bin.status,
        'storageGroup': bin_group, 'storageGroupLabel': slotting.storage_group_label(bin_group),
        'explicitStorageGroup': bin.storage_group,
        'slottedAbc': slotted_abc,
        'abcClass': abc_class, 'abcZone': bin_zone, 'distanceScore': bin_distances.get(bin.pk),
        'slottingMismatch': has_movable_mismatch,
        'segregationConflict': seg['hasMovableConflict'],
        'segregationHasAnyConflict': seg['hasConflict'],
        'segregationIssues': seg['issues'],
        'stock': stock_rows,
    }


@api_view(['GET'])
@write_operation
def floor_state(request, warehouse_id):
    # A warehouse lock makes the snapshot + event cursor one consistent boundary.
    warehouse = stock.scope(request, warehouse_id, lock=True)
    layout = Layout.objects.filter(warehouse=warehouse).first()
    grouped = {}
    for balance in Balance.objects.filter(location__warehouse=warehouse, location__kind='bin', location__is_active=True).select_related('location__bin', 'sku__unit'):
        grouped.setdefault(balance.location.bin_id, []).append(balance)
    slotting.run_due_weekly_slotting(warehouse)
    abc_plan = slotting.classify_abc(warehouse, lookback_days=90)
    abc_schedule = slotting.schedule_data(slotting.get_slotting_schedule(warehouse))
    abc_by_sku = {item['skuId']: item for item in abc_plan['items']}
    bin_groups = slotting.bin_storage_groups(warehouse)
    bin_zones, bin_distances = slotting.bin_abc_zones(warehouse, bin_groups=bin_groups)
    bin_rows = [
        live_bin(bin, grouped.get(bin.pk, []), abc_by_sku=abc_by_sku, bin_zones=bin_zones, bin_distances=bin_distances, bin_groups=bin_groups)
        for bin in Bin.objects.filter(warehouse=warehouse, is_active=True).order_by('code')
    ]
    return response({
        'warehouseId': warehouse.pk, 'cursor': cursor(warehouse), 'at': timezone.now(),
        'published': layout.published if layout else None,
        'abcSummary': {
            'counts': abc_plan['counts'],
            'metricSource': abc_plan['metricSource'],
            'needsRelocationCount': abc_plan['needsRelocationCount'],
            'segregationConflictCount': abc_plan['segregationConflictCount'],
            'mismatchedBins': sum(1 for row in bin_rows if row['slottingMismatch']),
            'conflictedBins': sum(1 for row in bin_rows if row['segregationConflict']),
            'schedule': abc_schedule,
        },
        'bins': bin_rows,
    })


class EventRenderer(BaseRenderer):
    media_type = 'text/event-stream'
    format = 'sse'
    def render(self, data, accepted_media_type=None, renderer_context=None):
        return json.dumps(data).encode()


def session_still_allowed(user_id, session_key, warehouse_id):
    user = User.objects.filter(pk=user_id, is_active=True).first()
    session = Session.objects.filter(session_key=session_key, expire_date__gt=timezone.now()).first()
    if not user or not session:
        return False
    data = session.get_decoded()
    if str(data.get('_auth_user_id')) != str(user_id) or not constant_time_compare(data.get('_auth_user_hash', ''), user.get_session_auth_hash()):
        return False
    return accessible_warehouses(user).filter(pk=warehouse_id).exists()


def frame(kind, data, event_id=None):
    return (f'id: {event_id}\n' if event_id is not None else '') + f'event: {kind}\ndata: {json.dumps(data)}\n\n'


def stream_rows(warehouse_id, user_id, session_key, after, *, lifetime=20):
    deadline = time.monotonic() + lifetime
    yield 'retry: 2000\n\n'
    while time.monotonic() < deadline:
        close_old_connections()
        if not session_still_allowed(user_id, session_key, warehouse_id):
            yield frame('access-lost', {'message': 'Session or warehouse access changed.'})
            return
        seen_seq = current_seq()
        latest = WarehouseEvent.objects.filter(warehouse_id=warehouse_id).aggregate(value=Max('id'))['value'] or 0
        if after > latest:
            yield frame('reset', {'cursor': latest}, latest)
            after = latest
        rows = list(WarehouseEvent.objects.filter(warehouse_id=warehouse_id, id__gt=after).order_by('id')[:200])
        for row in rows:
            after = row.pk
            yield frame('warehouse', {'kind': row.kind, 'payload': row.payload}, row.pk)
        yield frame('ready', {'cursor': after})
        if len(rows) == 200:
            continue
        # Wake promptly after a local commit; durable polling covers other workers.
        wait_for_change(seen_seq, timeout=1)


@api_view(['GET'])
@renderer_classes([JSONRenderer, EventRenderer])
def events(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    if request.query_params.get('user') != str(request.user.pk):
        from identity.errors import IdentityError
        raise IdentityError('SESSION_CHANGED', 'Open this warehouse again with your current account.', 409)
    data = parsed(CursorInput, {'after': request.headers.get('Last-Event-ID') or request.query_params.get('after', 0)})
    result = StreamingHttpResponse(stream_rows(warehouse.pk, request.user.pk, request.session.session_key, data['after']), content_type='text/event-stream')
    result['Cache-Control'] = 'no-store'
    result['X-Accel-Buffering'] = 'no'
    return result


@api_view(['GET'])
def metrics(request):
    from identity.errors import IdentityError
    from identity.models import WarehouseMembership
    from operations.metrics import tracker
    is_manager = request.user.is_superuser or WarehouseMembership.objects.filter(
        user=request.user, is_active=True, role=WarehouseMembership.Role.MANAGER,
    ).exists()
    if not is_manager:
        raise IdentityError('FORBIDDEN', 'Manager or administrator access is required for operational metrics.', 403)
    return response(tracker.snapshot())


class MegaSaleInput(serializers.Serializer):
    orderCount = serializers.IntegerField(min_value=10, max_value=500, default=100)
    duplicatePercent = serializers.IntegerField(min_value=0, max_value=60, default=20)
    maxQtyPerOrder = serializers.IntegerField(min_value=1, max_value=10, default=3)
    workers = serializers.IntegerField(min_value=1, max_value=16, default=8)
    seed = serializers.IntegerField(min_value=1, max_value=999999, default=2026)


@api_view(['POST'])
def mega_sale_simulate(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    data = parsed(MegaSaleInput, request.data)
    result = run_mega_sale_simulation(
        warehouse,
        order_count=data['orderCount'],
        duplicate_percent=data['duplicatePercent'],
        max_qty_per_order=data['maxQtyPerOrder'],
        workers=data['workers'],
        seed=data['seed'],
    )
    return response(result)


class DemoResetInput(serializers.Serializer):
    seedOpeningStock = serializers.BooleanField(default=False)
    qtyPerSku = serializers.IntegerField(min_value=1, max_value=100000, default=300)
    resetMockChannels = serializers.BooleanField(default=True)


@api_view(['POST'])
def demo_reset(request):
    from identity.errors import IdentityError
    from identity.models import WarehouseMembership
    from .demo_reset import demo_reset_allowed, reset_demo_workspace

    if not demo_reset_allowed():
        raise IdentityError('FORBIDDEN', 'Demo reset is only enabled in local or demo environments.', 403)
    is_manager = request.user.is_superuser or WarehouseMembership.objects.filter(
        user=request.user, is_active=True, role=WarehouseMembership.Role.MANAGER,
    ).exists()
    if not is_manager:
        raise IdentityError('FORBIDDEN', 'Manager or administrator access is required to reset demo data.', 403)

    data = parsed(DemoResetInput, request.data)
    result = reset_demo_workspace(
        request.user,
        seed_opening_stock=data['seedOpeningStock'],
        qty_per_sku=data['qtyPerSku'],
        reset_mock_channels=data['resetMockChannels'],
    )
    return response(result)
