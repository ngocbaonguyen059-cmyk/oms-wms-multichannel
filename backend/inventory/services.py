import hashlib
import json
from decimal import Decimal

from django.db import transaction
from django.db.models import F
from django.shortcuts import get_object_or_404
from django.utils import timezone

from catalog.models import Bin, SKU
from catalog.views import check_session_owner
from identity.errors import IdentityError
from identity.models import AuditEvent, Warehouse
from identity.services import accessible_warehouses, warehouse_role
from .models import Balance, LedgerEntry, Location, PickTask, Receipt, ReceiptLine, Reservation, StockTransaction

SCALE = 1000000
MAX_STOCK = 999999999999999


def units(value):
    return int(value * SCALE)


def quantity(value):
    return format(Decimal(value) / SCALE, '.6f')


def scope(request, warehouse_id, *, write=False, manager=False, lock=False):
    check_session_owner(request)
    warehouse = get_object_or_404(accessible_warehouses(request.user), pk=warehouse_id)
    if write or lock:
        # Every stock, bin and layout mutation locks the same warehouse first.
        warehouse = Warehouse.objects.select_for_update().get(pk=warehouse.pk)
    role = warehouse_role(request.user, warehouse)
    if (manager and role != 'manager') or (write and role not in ('manager','operator')):
        raise IdentityError('FORBIDDEN', 'This action requires warehouse manager access.' if manager else 'Warehouse operator access is required.', 403)
    return warehouse


def sku_for(warehouse, pk):
    return get_object_or_404(SKU, pk=pk, organization=warehouse.organization)


def location_for(warehouse, pk, *, destination=False):
    location = get_object_or_404(Location.objects.select_related('bin'), pk=pk, warehouse=warehouse, is_active=True)
    if location.bin and not location.bin.is_active:
        raise IdentityError('INACTIVE_BIN', 'This bin has been archived.', 409)
    if destination and location.bin and location.bin.status == 'blocked':
        raise IdentityError('BLOCKED_BIN', 'Stock cannot be put into a blocked bin.', 409)
    return location


def eligible(location):
    return bool(location.is_active and location.kind == 'bin' and location.bin and location.bin.is_active and location.bin.status not in ('blocked','reserved'))


def balance_for(location, sku):
    balance, _ = Balance.objects.get_or_create(location=location, sku=sku)
    return balance


def replay(warehouse, operation, data):
    fingerprint = hashlib.sha256(json.dumps({'operation':operation,'data':data}, sort_keys=True, default=str).encode()).hexdigest()
    existing = StockTransaction.objects.filter(warehouse=warehouse, idempotency_key=data['idempotencyKey']).first()
    if existing and existing.request_hash != fingerprint:
        raise IdentityError('IDEMPOTENCY_CONFLICT', 'This request key was used for a different operation. Use a new key for a new command.', 409)
    return existing, fingerprint


def begin(warehouse, actor, kind, data, fingerprint, reason, reference='', receipt=None):
    entry = StockTransaction.objects.create(warehouse=warehouse, actor=actor, kind=kind,
        idempotency_key=data['idempotencyKey'], request_hash=fingerprint, reason=reason, reference=reference, receipt=receipt)
    AuditEvent.objects.create(actor=actor, action='stock.'+kind, target=str(entry.pk))
    return entry


def apply(entry, balance, on_hand=0, reserved=0):
    next_hand, next_reserved = balance.on_hand + on_hand, balance.reserved + reserved
    if next_hand < 0 or next_reserved < 0 or next_reserved > next_hand:
        raise IdentityError('INSUFFICIENT_STOCK', 'Not enough unreserved stock for this operation.', 409)
    if next_hand > MAX_STOCK:
        raise IdentityError('QUANTITY_LIMIT', 'The resulting balance exceeds the supported quantity limit.')
    balance.on_hand, balance.reserved = next_hand, next_reserved
    balance.revision += 1
    balance.save(update_fields=['on_hand','reserved','revision'])
    LedgerEntry.objects.create(transaction=entry, balance=balance, on_hand_delta=on_hand, reserved_delta=reserved,
        on_hand_after=next_hand, reserved_after=next_reserved, revision=balance.revision)


def create_receipt(warehouse, actor, data):
    code = data['code'].upper()
    if len(code)>80:
        raise IdentityError('INVALID_CODE', 'Receipt code is too long after normalization.')
    ids = [line['skuId'] for line in data['lines']]
    if len(ids) != len(set(ids)):
        raise IdentityError('DUPLICATE_SKU', 'Combine duplicate SKU lines on the receipt.')
    receipt = Receipt.objects.create(warehouse=warehouse, code=code, supplier_reference=data['supplierReference'], created_by=actor)
    for line in data['lines']:
        ReceiptLine.objects.create(receipt=receipt, sku=sku_for(warehouse,line['skuId']), quantity=units(line['quantity']))
    AuditEvent.objects.create(actor=actor, action='receipt.created', target=str(receipt.pk))
    return receipt


def receive(warehouse, actor, receipt_id, data):
    receipt = get_object_or_404(Receipt, warehouse=warehouse, pk=receipt_id)
    old, fingerprint = replay(warehouse, f'receive:{receipt.pk}', data)
    if old: return old, True
    if receipt.status != 'draft':
        raise IdentityError('ALREADY_POSTED', 'This receipt has already been posted.', 409)
    destination = location_for(warehouse,data['locationId'],destination=True)
    if destination.kind != 'receiving':
        raise IdentityError('RECEIVING_REQUIRED', 'Receive goods into a receiving location, then put them away into bins.')
    entry = begin(warehouse,actor,'receipt',data,fingerprint,'Goods received against receipt',receipt.code,receipt)
    for line in receipt.lines.select_related('sku'):
        apply(entry,balance_for(destination,line.sku),on_hand=line.quantity)
    receipt.status='posted';receipt.posted_at=timezone.now();receipt.save(update_fields=['status','posted_at'])
    return entry, False


def transfer(warehouse, actor, data):
    old, fingerprint = replay(warehouse,'transfer',data)
    if old: return old, True
    sku = sku_for(warehouse,data['skuId'])
    source=location_for(warehouse,data['sourceLocationId'])
    target=location_for(warehouse,data['targetLocationId'],destination=True)
    if source.pk == target.pk:
        raise IdentityError('SAME_LOCATION', 'Choose two different locations.')
    if target.kind == 'bin':
        from . import slotting
        slotting.check_bin_compatibility(warehouse, target, sku)
    amount=units(data['quantity'])
    entry=begin(warehouse,actor,'transfer',data,fingerprint,data['reason'],data['reference'])
    # Canonical lock/touch order by location PK avoids deadlocks on reverse transfers (NFR-06).
    if source.pk < target.pk:
        src_bal = balance_for(source, sku)
        dst_bal = balance_for(target, sku)
    else:
        dst_bal = balance_for(target, sku)
        src_bal = balance_for(source, sku)
    apply(entry, src_bal, on_hand=-amount)
    apply(entry, dst_bal, on_hand=amount)
    return entry, False


def adjust(warehouse, actor, data, *, count=False):
    old, fingerprint=replay(warehouse,'count' if count else 'adjustment',data)
    if old:return old, True
    sku=sku_for(warehouse,data['skuId']);location=location_for(warehouse,data['locationId'])
    balance=balance_for(location,sku)
    if count and balance.revision != data['expectedRevision']:
        raise IdentityError('COUNT_CONFLICT', 'Stock changed since this count was opened. Reload and count again.', 409)
    delta=units(data['countedQuantity'])-balance.on_hand if count else units(data['delta'])
    if not count and delta==0:
        raise IdentityError('ZERO_ADJUSTMENT', 'Enter a non-zero adjustment.')
    entry=begin(warehouse,actor,'count' if count else 'adjustment',data,fingerprint,data['reason'],data['reference'])
    apply(entry,balance,on_hand=delta)
    return entry, False


def reserve(warehouse, actor, data):
    old, fingerprint=replay(warehouse,'reserve',data)
    if old:return old, True
    location=location_for(warehouse,data['locationId'])
    if not eligible(location):
        raise IdentityError('NOT_ELIGIBLE', 'Only active, unblocked storage bins can supply an order.', 409)
    balance=balance_for(location,sku_for(warehouse,data['skuId']));amount=units(data['quantity'])
    entry=begin(warehouse,actor,'reserve',data,fingerprint,'Stock held for order',data['orderReference'])
    apply(entry,balance,reserved=amount)
    hold=Reservation.objects.create(balance=balance,quantity=amount,order_reference=data['orderReference'],created_transaction=entry)
    PickTask.objects.create(reservation=hold,bin=location.bin)
    return entry, False


def release(warehouse, actor, reservation_id, data):
    hold=get_object_or_404(Reservation.objects.select_related('balance'),pk=reservation_id,balance__location__warehouse=warehouse)
    if hasattr(hold, 'order_allocation'):
        raise IdentityError('ORDER_WORKFLOW_REQUIRED', 'Release this hold by cancelling its shipment or order.', 409)
    old, fingerprint=replay(warehouse,f'release:{hold.pk}',data)
    if old:return old, True
    if hold.status!='active':raise IdentityError('ALREADY_RELEASED','This reservation has already been released.',409)
    entry=begin(warehouse,actor,'release',data,fingerprint,data['reason'],hold.order_reference)
    apply(entry,hold.balance,reserved=-hold.quantity)
    hold.status='released';hold.released_transaction=entry;hold.save(update_fields=['status','released_transaction'])
    PickTask.objects.filter(reservation=hold,status='pending').update(status='cancelled',revision=F('revision')+1)
    return entry, False


def archive_bin(warehouse, actor, bin_id):
    bin=get_object_or_404(Bin,pk=bin_id,warehouse=warehouse)
    if Balance.objects.filter(location__bin=bin,on_hand__gt=0).exists() or Reservation.objects.filter(balance__location__bin=bin,status='active').exists() or PickTask.objects.filter(bin=bin,status='pending').exists():
        raise IdentityError('BIN_IN_USE','Move all stock and release pending reservations/pick tasks before archiving this bin.',409)
    # Keep identity and ledger references permanently; the UI/API calls this archive.
    bin.is_active=False;bin.slotted_abc='';bin.save(update_fields=['is_active','slotted_abc'])
    Location.objects.filter(bin=bin).update(is_active=False)
    AuditEvent.objects.create(actor=actor,action='bin.archived',target=str(bin.pk))
    return bin
