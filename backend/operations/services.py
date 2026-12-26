import re
from django.shortcuts import get_object_or_404

from catalog.models import SKU
from identity.errors import IdentityError
from identity.services import warehouse_role
from inventory import services as stock
from inventory import slotting
from inventory.models import Balance, Location
from orders import services as orders
from orders.models import Allocation


def allocation_rows(warehouse):
    return Allocation.objects.filter(shipment__order__warehouse=warehouse).select_related(
        'shipment__order', 'line__sku__unit', 'reservation__picktask__bin', 'reservation__picktask__assigned_to',
        'reservation__balance__location__bin')


def _aisle_number(aisle_code):
    match = re.search(r'(\d+)', str(aisle_code or ''))
    return int(match.group(1)) if match else 0


def _serpentine_position(aisle_code, rack_code, level, position):
    """Order odd aisles forward and even aisles reverse to shorten picker walk distance (FR-18)."""
    reverse = (_aisle_number(aisle_code) % 2) == 0
    if reverse:
        return (tuple(-ord(ch) for ch in str(rack_code or '').upper()), -int(position or 0), int(level or 0))
    return (tuple(ord(ch) for ch in str(rack_code or '').upper()), int(position or 0), int(level or 0))


def route_sort_key(allocation):
    """Sort express & earliest-SLA orders first, then by serpentine warehouse walk route (FR-17, FR-18)."""
    order = allocation.shipment.order
    bin_obj = allocation.reservation.picktask.bin
    priority_rank = 0 if order.priority == 'express' else 1
    sla_rank = (0, order.sla_deadline.timestamp()) if order.sla_deadline else (1, float('inf'))
    return (
        priority_rank,
        sla_rank,
        bin_obj.zone.upper(),
        _aisle_number(bin_obj.aisle),
        bin_obj.aisle.upper(),
        _serpentine_position(bin_obj.aisle, bin_obj.rack, bin_obj.level, bin_obj.position),
        bin_obj.code.upper(),
        allocation.pk,
    )


def task_data(allocation):
    hold, line = allocation.reservation, allocation.line
    task = hold.picktask
    order = allocation.shipment.order
    bin_obj = task.bin
    return {'id': task.pk, 'revision': task.revision, 'status': task.status,
            'orderId': str(allocation.shipment.order_id), 'orderCode': order.code,
            'priority': order.priority,
            'slaDeadline': order.sla_deadline.isoformat() if order.sla_deadline else None,
            'binId': task.bin_id, 'binCode': bin_obj.code,
            'zone': bin_obj.zone, 'aisle': bin_obj.aisle, 'rack': bin_obj.rack,
            'level': bin_obj.level, 'position': bin_obj.position,
            'skuId': line.sku_id, 'skuCode': line.sku.code, 'skuName': line.sku.name,
            'unit': line.sku.unit.code, 'quantity': stock.quantity(hold.quantity),
            'assignedToId': task.assigned_to_id,
            'assignedTo': task.assigned_to.display_name if task.assigned_to_id else None,
            'completedAt': task.completed_at.isoformat() if task.completed_at else None}


def batch_groups(allocations):
    """Group pending pick allocations by (binCode, skuCode) for single-visit batch picking (FR-19)."""
    ordered = sorted(allocations, key=route_sort_key)
    groups = {}
    for alloc in ordered:
        task = alloc.reservation.picktask
        bin_obj = task.bin
        sku = alloc.line.sku
        key = (bin_obj.pk, sku.pk)
        entry = groups.get(key)
        if entry is None:
            entry = {
                'batchKey': f'{bin_obj.code}:{sku.code}',
                'binId': bin_obj.pk,
                'binCode': bin_obj.code,
                'zone': bin_obj.zone,
                'aisle': bin_obj.aisle,
                'rack': bin_obj.rack,
                'level': bin_obj.level,
                'position': bin_obj.position,
                'skuId': sku.pk,
                'skuCode': sku.code,
                'skuName': sku.name,
                'unit': sku.unit.code,
                'totalUnits': 0,
                'expressCount': 0,
                'tasks': [],
            }
            groups[key] = entry
        entry['totalUnits'] += alloc.reservation.quantity
        if alloc.shipment.order.priority == 'express':
            entry['expressCount'] += 1
        entry['tasks'].append(task_data(alloc))
    result = []
    for entry in groups.values():
        entry['totalQuantity'] = stock.quantity(entry.pop('totalUnits'))
        entry['taskCount'] = len(entry['tasks'])
        result.append(entry)
    return result


def complete(warehouse, actor, task_id, data):
    allocation = get_object_or_404(allocation_rows(warehouse), reservation__picktask__pk=task_id)
    task = allocation.reservation.picktask
    old, fingerprint = orders.replay(warehouse, f'mobile-pick:{task_id}', data)
    if old:
        if old.actor_id != actor.pk:
            raise IdentityError('SESSION_CHANGED', 'This confirmation belongs to another account.', 403)
        return old.result, True
    if task.status != 'pending':
        orders.fail('TASK_CLOSED', 'This task is already completed or cancelled. Refresh the task list.')
    if task.revision != data['expectedTaskRevision']:
        orders.fail('TASK_CONFLICT', 'This task changed or was reassigned. Review it before confirming again.')
    if task.assigned_to_id != actor.pk and warehouse_role(actor, warehouse) != 'manager':
        raise IdentityError('FORBIDDEN', 'This task is assigned to another employee.', 403)
    if data['binCode'].strip().upper() != task.bin.code.upper():
        orders.fail('BIN_MISMATCH', 'The scanned bin does not match this task.')
    if data['skuCode'].strip().upper() != allocation.line.sku.code.upper():
        orders.fail('SKU_MISMATCH', 'The scanned SKU does not match this task.')
    if stock.units(data['quantity']) != allocation.reservation.quantity:
        orders.fail('QUANTITY_MISMATCH', 'Confirm the full task quantity. Report shortages to a manager; do not submit a short pick.')
    staging = get_object_or_404(Location, warehouse=warehouse, is_active=True,
                                code=data['stagingCode'].strip().upper(), kind='transit')
    order = allocation.shipment.order
    result = orders.pick(order, actor, allocation, {**data, 'stagingLocationId': staging.pk}, fingerprint)
    # Revision of this task, not the whole order: coworkers can complete other
    # tasks offline without invalidating this employee's original confirmation.
    return orders.record(order, actor, 'mobile_pick', data, fingerprint, **result, taskId=task.pk)


def complete_batch(warehouse, actor, data):
    """Complete a batch of pending picks sharing one bin and SKU atomically (FR-19)."""
    task_ids = list(dict.fromkeys(data['taskIds']))
    allocations = list(allocation_rows(warehouse).filter(reservation__picktask__pk__in=task_ids).order_by('id'))
    if len(allocations) != len(task_ids):
        orders.fail('TASK_NOT_FOUND', 'One or more tasks in this batch do not exist in this warehouse.')

    staging = get_object_or_404(
        Location, warehouse=warehouse, is_active=True,
        code=data['stagingCode'].strip().upper(), kind='transit',
    )
    bin_code = data['binCode'].strip().upper()
    sku_code = data['skuCode'].strip().upper()
    role = warehouse_role(actor, warehouse)

    expected_total = 0
    results = []
    replayed_all = True
    for alloc in allocations:
        task = alloc.reservation.picktask
        sub_key = f"{data['idempotencyKey'][:60]}-t{task.pk}"
        sub_payload = {
            'idempotencyKey': sub_key,
            'binCode': bin_code,
            'skuCode': sku_code,
            'stagingCode': staging.code,
            'quantity': stock.quantity(alloc.reservation.quantity),
        }
        old, fingerprint = orders.replay(warehouse, f'batch-pick:{task.pk}', sub_payload)
        if old:
            if old.actor_id != actor.pk:
                raise IdentityError('SESSION_CHANGED', 'This batch confirmation belongs to another account.', 403)
            results.append({'taskId': task.pk, 'orderId': str(alloc.shipment.order_id), 'replayed': True})
            expected_total += alloc.reservation.quantity
            continue
        replayed_all = False
        if task.status != 'pending':
            orders.fail('TASK_CLOSED', f'Task {task.pk} is already completed or cancelled. Refresh batch tasks.')
        if task.assigned_to_id != actor.pk and role != 'manager':
            raise IdentityError('FORBIDDEN', f'Task {task.pk} is assigned to another employee.', 403)
        if task.bin.code.upper() != bin_code:
            orders.fail('BIN_MISMATCH', 'All tasks in a batch must match the scanned bin.')
        if alloc.line.sku.code.upper() != sku_code:
            orders.fail('SKU_MISMATCH', 'All tasks in a batch must match the scanned SKU.')
        expected_total += alloc.reservation.quantity

    if stock.units(data['quantity']) != expected_total:
        orders.fail('QUANTITY_MISMATCH', f'Confirm the full batch quantity ({stock.quantity(expected_total)}). Short picking is not allowed.')

    if not replayed_all:
        results = []
        for alloc in allocations:
            task = alloc.reservation.picktask
            sub_key = f"{data['idempotencyKey'][:60]}-t{task.pk}"
            sub_payload = {
                'idempotencyKey': sub_key,
                'binCode': bin_code,
                'skuCode': sku_code,
                'stagingCode': staging.code,
                'quantity': stock.quantity(alloc.reservation.quantity),
            }
            old, fingerprint = orders.replay(warehouse, f'batch-pick:{task.pk}', sub_payload)
            if old:
                results.append({'taskId': task.pk, 'orderId': str(alloc.shipment.order_id), 'replayed': True})
                continue
            order = alloc.shipment.order
            pick_res = orders.pick(order, actor, alloc, {**sub_payload, 'stagingLocationId': staging.pk}, fingerprint)
            orders.record(order, actor, 'batch_pick', sub_payload, fingerprint, **pick_res, taskId=task.pk)
            results.append({'taskId': task.pk, 'orderId': str(order.pk), 'replayed': False})

    return {
        'completedCount': len(results),
        'binCode': bin_code,
        'skuCode': sku_code,
        'totalQuantity': stock.quantity(expected_total),
        'items': results,
    }, replayed_all


def putaway_candidates(warehouse):
    """List receiving-location stock waiting for put-away, with ABC class and optimal bin suggestion (FR-14, FR-16)."""
    receiving_rows = list(Balance.objects.filter(
        location__warehouse=warehouse, location__kind='receiving', location__is_active=True, on_hand__gt=0,
    ).select_related('location', 'sku__unit').order_by('location__code', 'sku__code'))
    bins = Location.objects.filter(
        warehouse=warehouse, kind='bin', is_active=True, bin__is_active=True,
    ).exclude(bin__status='blocked').select_related('bin').order_by('bin__zone', 'bin__aisle', 'bin__rack', 'bin__level', 'bin__position', 'code')
    abc_map = {row['skuId']: row['abcClass'] for row in slotting.classify_abc(warehouse)['items']}
    suggestion_cache = {}
    items = []
    for b in receiving_rows:
        available = b.on_hand - b.reserved
        if available <= 0:
            continue
        if b.sku_id not in suggestion_cache:
            suggestion_cache[b.sku_id] = slotting.suggest_putaway_bins(warehouse, b.sku, limit=1, abc_map=abc_map)['items']
        top = suggestion_cache[b.sku_id][0] if suggestion_cache[b.sku_id] else None
        items.append({
            'balanceId': b.pk,
            'receivingLocationId': b.location_id,
            'receivingCode': b.location.code,
            'skuId': b.sku_id,
            'skuCode': b.sku.code,
            'skuName': b.sku.name,
            'unit': b.sku.unit.code,
            'quantity': stock.quantity(available),
            'abcClass': abc_map.get(b.sku_id, 'C'),
            'suggestedBin': {
                'binCode': top['binCode'],
                'zone': top['zone'],
                'aisle': top['aisle'],
                'distanceScore': top['distanceScore'],
                'reason': top['reason'],
            } if top else None,
        })
    return {
        'items': items,
        'bins': [{
            'locationId': loc.pk,
            'binId': loc.bin_id,
            'binCode': loc.code,
            'zone': loc.bin.zone,
            'aisle': loc.bin.aisle,
            'status': loc.bin.status,
        } for loc in bins],
    }


def complete_putaway(warehouse, actor, data):
    """Execute a barcode-verified receiving -> bin put-away transfer (FR-16)."""
    receiving = get_object_or_404(
        Location, warehouse=warehouse, kind='receiving', is_active=True,
        code=data['receivingCode'].strip().upper(),
    )
    target = get_object_or_404(
        Location.objects.select_related('bin'),
        warehouse=warehouse, kind='bin', is_active=True, bin__is_active=True,
        code=data['binCode'].strip().upper(),
    )
    if target.bin.status == 'blocked':
        raise IdentityError('BLOCKED_BIN', 'Stock cannot be put away into a blocked bin.', 409)
    sku = get_object_or_404(SKU, organization=warehouse.organization, code__iexact=data['skuCode'].strip())
    entry, replayed = stock.transfer(warehouse, actor, {
        'idempotencyKey': data['idempotencyKey'],
        'skuId': sku.pk,
        'sourceLocationId': receiving.pk,
        'targetLocationId': target.pk,
        'quantity': data['quantity'],
        'reason': data.get('reason') or 'Scanned put-away',
        'reference': f'{receiving.code}->{target.code}',
    })
    return {
        'transactionId': str(entry.pk),
        'receivingCode': receiving.code,
        'binCode': target.code,
        'skuCode': sku.code,
        'quantity': stock.quantity(stock.units(data['quantity'])),
        'replayed': replayed,
    }, replayed
