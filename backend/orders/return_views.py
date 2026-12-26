"""3PL return & lost-goods intake, Staff QC submission, and Manager approval with immutable ledger posting (FR-22, FR-23, NFR-10)."""
from decimal import Decimal
from uuid import uuid4

from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import serializers
from rest_framework.decorators import api_view

from identity.errors import IdentityError
from identity.models import AuditEvent
from identity.services import warehouse_role
from inventory import services as stock
from inventory import slotting
from inventory.models import Balance, Location
from inventory.serializers import Command, Quantity, ReceiptLineInput
from inventory.views import parsed, response, write_operation
from .models import Order, ReturnLine, ReturnOrder


class ReturnCreateInput(serializers.Serializer):
    code = serializers.CharField(max_length=80)
    kind = serializers.ChoiceField(
        choices=[choice[0] for choice in ReturnOrder.Kind.choices],
        required=False,
        default=ReturnOrder.Kind.RETURN,
    )
    orderId = serializers.UUIDField(required=False, allow_null=True, default=None)
    carrier = serializers.CharField(max_length=150, required=False, allow_blank=True, default='')
    trackingReference = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')
    lines = ReceiptLineInput(many=True, allow_empty=False, max_length=200)


class ReturnQcLineInput(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1)
    restockQty = Quantity()
    damagedQty = Quantity()
    lostQty = Quantity(required=False, default=Decimal('0'))
    destinationLocationId = serializers.IntegerField(min_value=1, required=False, allow_null=True, default=None)
    qcNote = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')


class ReturnQcInput(Command):
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')
    lines = ReturnQcLineInput(many=True, allow_empty=False, max_length=200)


class ReturnReviewInput(serializers.Serializer):
    approve = serializers.BooleanField()
    note = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')
    idempotencyKey = serializers.CharField(max_length=80, required=False, allow_blank=True, default='')


def return_data(row):
    tx = row.restock_transaction
    return {
        'id': str(row.pk),
        'warehouseId': row.warehouse_id,
        'orderId': str(row.order_id) if row.order_id else None,
        'orderCode': row.order.code if row.order_id else None,
        'code': row.code,
        'kind': row.kind,
        'carrier': row.carrier,
        'trackingReference': row.tracking_reference,
        'reason': row.reason,
        'status': row.status,
        'createdBy': row.created_by.display_name if row.created_by_id else None,
        'createdAt': row.created_at.isoformat(),
        'inspectedBy': row.inspected_by.display_name if row.inspected_by_id else None,
        'inspectedAt': row.inspected_at.isoformat() if row.inspected_at else None,
        'reviewedBy': row.reviewed_by.display_name if row.reviewed_by_id else None,
        'reviewedAt': row.reviewed_at.isoformat() if row.reviewed_at else None,
        'reviewNote': row.review_note or '',
        'restockTransactionId': str(row.restock_transaction_id) if row.restock_transaction_id else None,
        'ledgerTransactionKind': tx.kind if tx else None,
        'ledgerTransactionReason': tx.reason if tx else None,
        'ledgerPostedAt': tx.created_at.isoformat() if tx else None,
        'lines': [{
            'id': line.pk,
            'skuId': line.sku_id,
            'skuCode': line.sku.code,
            'skuName': line.sku.name,
            'unit': line.sku.unit.code,
            'receivedQty': stock.quantity(line.received_qty),
            'restockQty': stock.quantity(line.restock_qty),
            'damagedQty': stock.quantity(line.damaged_qty),
            'lostQty': stock.quantity(line.lost_qty),
            'qcNote': line.qc_note,
            'destinationLocationId': line.destination_location_id,
            'destinationLocationCode': line.destination_location.code if line.destination_location_id else None,
        } for line in row.lines.select_related('sku__unit', 'destination_location').order_by('id')],
    }


def _return_queryset(warehouse):
    return ReturnOrder.objects.filter(warehouse=warehouse).select_related(
        'order', 'created_by', 'inspected_by', 'reviewed_by', 'restock_transaction',
    )


def _fmt_short(units_val):
    return str(Decimal(stock.quantity(units_val)).normalize()) if units_val else '0'


@api_view(['GET', 'POST'])
@write_operation
def returns(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST', lock=request.method == 'POST')
    if request.method == 'GET':
        qs = _return_queryset(warehouse)
        # Lost goods go straight to Manager; Staff PDA only handles 3PL returns & QC.
        if warehouse_role(request.user, warehouse) != 'manager':
            qs = qs.exclude(kind=ReturnOrder.Kind.LOST)
        rows = qs.order_by('-created_at', 'id')[:100]
        return response({'items': [return_data(row) for row in rows]})

    data = parsed(ReturnCreateInput, request.data)
    is_lost = data['kind'] == ReturnOrder.Kind.LOST
    sku_ids = [line['skuId'] for line in data['lines']]
    if len(sku_ids) != len(set(sku_ids)):
        raise IdentityError('DUPLICATE_SKU', 'Combine duplicate SKU lines on the return.')
    order = None
    if data.get('orderId'):
        order = get_object_or_404(Order, pk=data['orderId'], warehouse=warehouse)
    code = data['code'].strip().upper()
    row = ReturnOrder.objects.create(
        warehouse=warehouse, order=order, code=code, kind=data['kind'],
        carrier=data['carrier'].strip(), tracking_reference=data['trackingReference'].strip(),
        reason=data['reason'].strip(), created_by=request.user,
        status=ReturnOrder.Status.PENDING_APPROVAL if is_lost else ReturnOrder.Status.RECEIVED,
    )
    for line in data['lines']:
        qty_u = stock.units(line['quantity'])
        ReturnLine.objects.create(
            return_order=row,
            sku=stock.sku_for(warehouse, line['skuId']),
            received_qty=qty_u,
            lost_qty=qty_u if is_lost else 0,
        )
    action = (
        'return.lost_reported' if is_lost
        else ('return.cancelled_recorded' if data['kind'] == ReturnOrder.Kind.CANCELLED else 'return.received')
    )
    AuditEvent.objects.create(actor=request.user, action=action, target=str(row.pk))
    row = _return_queryset(warehouse).get(pk=row.pk)
    return response(return_data(row), 201)


@api_view(['POST'])
@write_operation
def inspect_return(request, warehouse_id, return_id):
    """Staff performs QC inspection & grading and submits the proposal for Manager approval (no stock change yet)."""
    warehouse = stock.scope(request, warehouse_id, write=True)
    row = get_object_or_404(_return_queryset(warehouse), pk=return_id)
    data = parsed(ReturnQcInput, request.data)
    if row.status == ReturnOrder.Status.INSPECTED:
        raise IdentityError('ALREADY_INSPECTED', 'This return has already been approved and posted to the ledger.', 409)
    if row.status == ReturnOrder.Status.PENDING_APPROVAL:
        raise IdentityError('PENDING_APPROVAL', 'QC has already been submitted and is awaiting Manager approval.', 409)

    existing_lines = {line.sku_id: line for line in row.lines.select_related('sku')}
    submitted = {}
    for item in data['lines']:
        if item['skuId'] in submitted:
            raise IdentityError('DUPLICATE_SKU', 'Submit one QC decision per SKU.')
        submitted[item['skuId']] = item
    if set(submitted) != set(existing_lines):
        raise IdentityError('QC_LINES_MISMATCH', 'Submit QC quantities for every SKU on this return.')

    bin_groups = slotting.bin_storage_groups(warehouse)
    for sku_id, line in existing_lines.items():
        decision = submitted[sku_id]
        restock_u = stock.units(decision['restockQty'])
        damaged_u = stock.units(decision['damagedQty'])
        lost_u = stock.units(decision.get('lostQty', Decimal('0')))
        if restock_u + damaged_u + lost_u != line.received_qty:
            raise IdentityError(
                'QC_QUANTITY_MISMATCH',
                f'Restock + damaged + lost must equal received quantity for {line.sku.code}.',
            )
        destination = None
        if restock_u > 0:
            if not decision.get('destinationLocationId'):
                raise IdentityError('LOCATION_REQUIRED', f'Choose a destination location to restock {line.sku.code}.')
            destination = stock.location_for(warehouse, decision['destinationLocationId'], destination=True)
            if destination.kind not in {'bin', 'receiving'}:
                raise IdentityError('INVALID_LOCATION', 'Restocked returns must go to an active storage bin or receiving location.')
            if destination.kind == 'bin':
                slotting.check_bin_compatibility(warehouse, destination, line.sku, bin_groups=bin_groups)
        line.restock_qty = restock_u
        line.damaged_qty = damaged_u
        line.lost_qty = lost_u
        line.qc_note = decision.get('qcNote', '').strip()
        line.destination_location = destination
        line.save(update_fields=['restock_qty', 'damaged_qty', 'lost_qty', 'qc_note', 'destination_location'])

    if data.get('reason', '').strip():
        row.reason = data['reason'].strip()
    row.status = ReturnOrder.Status.PENDING_APPROVAL
    row.inspected_by = request.user
    row.inspected_at = timezone.now()
    row.review_note = ''
    row.save(update_fields=['reason', 'status', 'inspected_by', 'inspected_at', 'review_note'])
    AuditEvent.objects.create(actor=request.user, action='return.qc_submitted', target=str(row.pk))
    row = _return_queryset(warehouse).get(pk=row.pk)
    return response({**return_data(row), 'replayed': False}, 200)


@api_view(['POST'])
@write_operation
def review_return(request, warehouse_id, return_id):
    """Manager-only approval/rejection of Staff QC results. Approval posts an immutable StockTransaction + LedgerEntry."""
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    row = get_object_or_404(_return_queryset(warehouse), pk=return_id)
    data = parsed(ReturnReviewInput, request.data)
    idem_key = data.get('idempotencyKey', '').strip() or f'ret-rev-{row.pk}-{uuid4().hex[:12]}'
    payload = {'idempotencyKey': idem_key, 'approve': data['approve'], 'note': data['note'].strip()}

    if data['approve']:
        old, fingerprint = stock.replay(warehouse, f'return_review:{row.pk}', payload)
        if old:
            return response({**return_data(row), 'replayed': True}, 200)

    if row.status == ReturnOrder.Status.INSPECTED:
        raise IdentityError('ALREADY_APPROVED', 'This case has already been approved and posted to the ledger.', 409)
    if row.status != ReturnOrder.Status.PENDING_APPROVAL:
        raise IdentityError('QC_REQUIRED', 'Staff must submit QC grading before Manager can review this case.', 409)

    note = data['note'].strip()
    row.reviewed_by = request.user
    row.reviewed_at = timezone.now()
    row.review_note = note

    if not data['approve']:
        row.status = ReturnOrder.Status.REJECTED
        row.save(update_fields=['status', 'reviewed_by', 'reviewed_at', 'review_note'])
        AuditEvent.objects.create(actor=request.user, action='return.qc_rejected', target=str(row.pk))
        row = _return_queryset(warehouse).get(pk=row.pk)
        return response({**return_data(row), 'replayed': False}, 200)

    lines = list(row.lines.select_related('sku', 'destination_location__bin').order_by('id'))
    bin_groups = slotting.bin_storage_groups(warehouse)
    total_restock = sum(line.restock_qty for line in lines)
    total_damaged = sum(line.damaged_qty for line in lines)
    total_lost = sum(line.lost_qty for line in lines)

    for line in lines:
        if line.restock_qty > 0:
            if not line.destination_location_id:
                raise IdentityError('LOCATION_REQUIRED', f'Choose a destination location to restock {line.sku.code}.')
            dest = stock.location_for(warehouse, line.destination_location_id, destination=True)
            if dest.kind == 'bin':
                slotting.check_bin_compatibility(warehouse, dest, line.sku, bin_groups=bin_groups)

    if total_restock > 0:
        tx_kind = 'return_restock'
    elif row.kind == ReturnOrder.Kind.LOST or total_lost > 0:
        tx_kind = 'lost_goods'
    else:
        tx_kind = 'return_damaged'

    label = 'Lost goods' if row.kind == ReturnOrder.Kind.LOST else '3PL return'
    parts = [
        f'{label} approved ({row.code})',
        f'Restock {_fmt_short(total_restock)} · Damaged {_fmt_short(total_damaged)} · Lost {_fmt_short(total_lost)}',
    ]
    if row.reason:
        parts.append(f'Reason: {row.reason}')
    qc_notes = [l.qc_note for l in lines if l.qc_note]
    if qc_notes:
        parts.append(f'QC: {"; ".join(qc_notes)}')
    if note:
        parts.append(f'Manager: {note}')
    tx_reason = ' · '.join(parts)[:500]

    fallback_loc = (
        Location.objects.filter(warehouse=warehouse, is_active=True)
        .order_by('kind', 'code')
        .first()
    )
    entry = stock.begin(warehouse, request.user, tx_kind, payload, fingerprint, tx_reason, row.code)
    for line in lines:
        if line.restock_qty > 0:
            stock.apply(entry, stock.balance_for(line.destination_location, line.sku), on_hand=line.restock_qty)
        else:
            existing_bal = Balance.objects.filter(location__warehouse=warehouse, sku=line.sku).select_related('location').order_by('-on_hand', 'id').first()
            anchor_loc = (existing_bal.location if existing_bal else None) or line.destination_location or fallback_loc
            if anchor_loc:
                stock.apply(entry, stock.balance_for(anchor_loc, line.sku), on_hand=0)

    row.status = ReturnOrder.Status.INSPECTED
    row.restock_transaction = entry
    row.save(update_fields=['status', 'reviewed_by', 'reviewed_at', 'review_note', 'restock_transaction'])
    AuditEvent.objects.create(actor=request.user, action='return.approved', target=str(row.pk))
    row = _return_queryset(warehouse).get(pk=row.pk)
    return response({**return_data(row), 'replayed': False}, 201)
