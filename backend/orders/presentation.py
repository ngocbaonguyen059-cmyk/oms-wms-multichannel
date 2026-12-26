from decimal import Decimal

from inventory.services import quantity, units

SHIPPED = {'dispatched', 'delivered', 'delivery_failed'}
OPEN = {'allocated', 'picking', 'picked', 'packed'}


def shipment_data(shipment):
    rows = shipment.allocations.select_related('line__sku', 'reservation__picktask', 'reservation__balance')
    document = getattr(shipment, 'document', None)
    return {
        'id': str(shipment.pk), 'status': shipment.status,
        'packageCount': shipment.package_count, 'carrier': shipment.carrier,
        'trackingReference': shipment.tracking_reference,
        'deliveredTo': shipment.delivered_to, 'deliveryReference': shipment.delivery_reference,
        'packedAt': shipment.packed_at.isoformat() if shipment.packed_at else None,
        'dispatchedAt': shipment.dispatched_at.isoformat() if shipment.dispatched_at else None,
        'deliveredAt': shipment.delivered_at.isoformat() if shipment.delivered_at else None,
        'documentId': str(document.pk) if document else None,
        'documentNumber': document.number if document else None,
        'allocations': [{
            'id': a.pk, 'lineId': a.line_id, 'skuId': a.line.sku_id,
            'skuCode': a.line.sku.code, 'quantity': quantity(a.reservation.quantity),
            'reservationId': str(a.reservation_id), 'reservationStatus': a.reservation.status,
            'locationId': a.reservation.balance.location_id,
            'pickTaskId': a.reservation.picktask.pk, 'sourceBinId': a.reservation.picktask.bin_id,
            'pickStatus': a.reservation.picktask.status,
            'assignedToId': a.reservation.picktask.assigned_to_id,
            'completedById': a.reservation.picktask.completed_by_id,
        } for a in rows],
    }


def order_data(order):
    shipments = [shipment_data(s) for s in order.shipments.order_by('created_at', 'id')]
    lines = []
    for line in order.lines.select_related('sku__unit').order_by('id'):
        shipped = held = delivered = 0
        for shipment in shipments:
            # Query-free rollups use the exact decimal strings, never binary floating point.
            amount = sum(units(Decimal(a['quantity'])) for a in shipment['allocations'] if a['lineId'] == line.pk)
            if shipment['status'] in SHIPPED:
                shipped += amount
            elif shipment['status'] in OPEN:
                held += amount
            if shipment['status'] == 'delivered':
                delivered += amount
        lines.append({'id': line.pk, 'skuId': line.sku_id, 'skuCode': line.sku.code,
                      'unit': line.sku.unit.code, 'quantity': quantity(line.quantity),
                      'reserved': quantity(held), 'dispatched': quantity(shipped),
                      'delivered': quantity(delivered),
                      'remaining': quantity(0 if order.cancelled else line.quantity - shipped - held),
                      'cancelled': quantity(line.quantity - shipped if order.cancelled else 0)})
    all_shipped = all(row['quantity'] == row['dispatched'] for row in lines)
    all_delivered = all(row['quantity'] == row['delivered'] for row in lines)
    any_shipped = any(s['status'] in SHIPPED for s in shipments)
    active = next((s for s in shipments if s['status'] in OPEN), None)
    status = ('partially_cancelled' if any_shipped else 'cancelled') if order.cancelled else (
        'delivered' if all_delivered else 'dispatched' if all_shipped else
        active['status'] if active else 'partially_dispatched' if any_shipped else 'draft')
    return {'id': str(order.pk), 'warehouseId': order.warehouse_id, 'code': order.code,
            'customerName': order.customer_name, 'shipTo': order.ship_to, 'reference': order.reference,
            'priority': order.priority,
            'slaDeadline': order.sla_deadline.isoformat() if order.sla_deadline else None,
            'holdExpiresAt': order.hold_expires_at.isoformat() if order.hold_expires_at else None,
            'allowPartial': order.allow_partial, 'status': status, 'revision': order.revision,
            'createdAt': order.created_at.isoformat(), 'lines': lines, 'shipments': shipments}
