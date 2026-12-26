"""Immutable manager attestations over warehouse balance snapshots."""
import hashlib
import json
import logging
from decimal import Decimal

from django.db.models import Max, Sum
from django.shortcuts import get_object_or_404
from django.utils import timezone

from catalog.models import SKU
from identity.errors import IdentityError
from identity.models import AuditEvent
from inventory import services as stock
from inventory.models import Balance, LedgerEntry, OpeningBalanceBatch, StockTransaction
from .models import ShiftBalanceLine, ShiftSignoff

logger = logging.getLogger('operations')


def _sku_totals(warehouse, balances):
    totals = {sku.pk: {'skuId': sku.pk, 'skuCode': sku.code, 'unit': sku.unit.code,
                       'onHand': 0, 'reserved': 0}
              for sku in SKU.objects.filter(organization=warehouse.organization).select_related('unit').order_by('code')}
    for balance in balances.iterator(chunk_size=1000):
        entry = totals.setdefault(balance.sku_id, {'skuId': balance.sku_id, 'skuCode': balance.sku.code,
                                                   'unit': balance.sku.unit.code, 'onHand': 0, 'reserved': 0})
        entry['onHand'] += balance.on_hand
        entry['reserved'] += balance.reserved
    return [
        {**entry, 'onHand': stock.quantity(entry['onHand']), 'reserved': stock.quantity(entry['reserved'])}
        for entry in sorted(totals.values(), key=lambda item: item['skuCode'])
    ]


def _closing_delta(warehouse, opening):
    rows = LedgerEntry.objects.filter(transaction__warehouse=warehouse, id__gt=opening.ledger_cursor)
    grouped = rows.values('balance__sku_id', 'balance__sku__code', 'balance__sku__unit__code').annotate(
        on_hand=Sum('on_hand_delta'), reserved=Sum('reserved_delta')).order_by('balance__sku__code')
    deltas = [{'skuId': row['balance__sku_id'], 'skuCode': row['balance__sku__code'],
               'unit': row['balance__sku__unit__code'],
               'onHandDelta': stock.quantity(row['on_hand'] or 0),
               'reservedDelta': stock.quantity(row['reserved'] or 0)} for row in grouped]
    return deltas, rows.count()


def snapshot_for(warehouse, shift_date, shift_code, phase):
    if phase == ShiftSignoff.Phase.OPENING:
        opening = None
        if StockTransaction.objects.filter(warehouse=warehouse).exists() and not OpeningBalanceBatch.objects.filter(
                warehouse=warehouse, status=OpeningBalanceBatch.Status.POSTED).exists():
            raise IdentityError('OPENING_BALANCE_REQUIRED', 'Reconcile and post the pilot opening stock before signing the beginning-of-shift balance.', 409)
    else:
        opening = get_object_or_404(ShiftSignoff, warehouse=warehouse, shift_date=shift_date,
                                    shift_code=shift_code, phase=ShiftSignoff.Phase.OPENING)

    balances = Balance.objects.filter(location__warehouse=warehouse).select_related(
        'location__bin', 'sku__unit').order_by('location_id', 'sku_id')
    summary = {'balanceCount': balances.count(), 'skuTotals': _sku_totals(warehouse, balances)}
    ledger_cursor = LedgerEntry.objects.filter(transaction__warehouse=warehouse).aggregate(value=Max('id'))['value'] or 0
    ledger_delta, ledger_entry_count = [], 0
    if opening:
        ledger_delta, ledger_entry_count = _closing_delta(warehouse, opening)
        summary.update({'openingSignoffId': opening.pk, 'openingSnapshotHash': opening.snapshot_hash,
                        'ledgerEntryCount': ledger_entry_count, 'ledgerDelta': ledger_delta})
        before = {item['skuId']: item for item in opening.summary['skuTotals']}
        delta = {item['skuId']: item for item in ledger_delta}
        after = {item['skuId']: item for item in summary['skuTotals']}
        for sku_id in set(before) | set(delta) | set(after):
            start = before.get(sku_id, {'onHand': '0.000000', 'reserved': '0.000000'})
            change = delta.get(sku_id, {'onHandDelta': '0.000000', 'reservedDelta': '0.000000'})
            finish = after.get(sku_id, {'onHand': '0.000000', 'reserved': '0.000000'})
            expected_on_hand = stock.units(Decimal(start['onHand'])) + stock.units(Decimal(change['onHandDelta']))
            expected_reserved = stock.units(Decimal(start['reserved'])) + stock.units(Decimal(change['reservedDelta']))
            if expected_on_hand != stock.units(Decimal(finish['onHand'])) or expected_reserved != stock.units(Decimal(finish['reserved'])):
                raise IdentityError('LEDGER_RECONCILIATION_FAILED', 'Current balances do not match the ledger since the opening signoff. Pause the pilot and reconcile inventory before signing.', 409)

    metadata = {'warehouseId': warehouse.pk, 'shiftDate': shift_date.isoformat(), 'shiftCode': shift_code,
                'phase': phase, 'ledgerCursor': ledger_cursor, 'summary': summary}
    if opening:
        metadata['openingSignoffId'] = opening.pk
        metadata['openingSnapshotHash'] = opening.snapshot_hash
    digest = hashlib.sha256(json.dumps(metadata, sort_keys=True, separators=(',', ':')).encode())
    for row in balances.iterator(chunk_size=1000):
        value = [row.location_id, row.location.code, row.location.kind, row.location.bin_id,
                 row.sku_id, row.sku.code, row.sku.unit.code, row.on_hand, row.reserved, row.revision]
        digest.update(b'\n')
        digest.update(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode())
    return {'summary': summary, 'snapshotHash': digest.hexdigest(), 'ledgerCursor': ledger_cursor,
            'opening': opening, 'ledgerDelta': summary.get('ledgerDelta', {}),
            'ledgerEntryCount': ledger_entry_count, 'balances': balances}


def signoff_data(signoff, *, replayed=False):
    return {'id': signoff.pk, 'warehouseId': signoff.warehouse_id,
            'shiftDate': signoff.shift_date.isoformat(), 'shiftCode': signoff.shift_code,
            'phase': signoff.phase, 'signedAt': signoff.signed_at,
            'signedBy': signoff.actor.display_name, 'signedById': signoff.actor_id,
            'note': signoff.note, 'balanceCount': signoff.balance_count,
            'ledgerCursor': signoff.ledger_cursor, 'openingSignoffId': signoff.opening_signoff_id,
            'ledgerEntryCount': signoff.ledger_entry_count, 'ledgerDelta': signoff.ledger_delta,
            'skuTotals': signoff.summary['skuTotals'], 'snapshotHash': signoff.snapshot_hash,
            'replayed': replayed}


def signoff_detail(signoff, *, limit=100, offset=0):
    result = signoff_data(signoff)
    rows = signoff.balances.select_related('location__bin', 'sku__unit').order_by('location__code', 'sku__code')
    result['balances'] = [{'locationId': row.location_id, 'locationCode': row.location.code,
                           'kind': row.location.kind, 'binId': row.location.bin_id,
                           'skuId': row.sku_id, 'skuCode': row.sku.code, 'unit': row.sku.unit.code,
                           'onHand': stock.quantity(row.on_hand), 'reserved': stock.quantity(row.reserved),
                           'revision': row.revision}
                          for row in rows[offset:offset + limit]]
    result['balanceOffset'] = offset
    return result


def preview_data(warehouse, data):
    shift_code = data['shiftCode'].strip().upper()
    snapshot = snapshot_for(warehouse, data['shiftDate'], shift_code, data['phase'])
    return {'warehouseId': warehouse.pk, 'shiftDate': data['shiftDate'].isoformat(),
            'shiftCode': shift_code, 'phase': data['phase'], 'balanceCount': snapshot['summary']['balanceCount'],
            'skuTotals': snapshot['summary']['skuTotals'], 'ledgerCursor': snapshot['ledgerCursor'],
            'openingSignoffId': snapshot['opening'].pk if snapshot['opening'] else None,
            'ledgerEntryCount': snapshot['ledgerEntryCount'], 'ledgerDelta': snapshot['ledgerDelta'],
            'snapshotHash': snapshot['snapshotHash']}


def create_signoff(warehouse, actor, data):
    shift_code = data['shiftCode'].strip().upper()
    request_data = {'shiftDate': data['shiftDate'].isoformat(), 'shiftCode': shift_code,
                    'phase': data['phase'], 'expectedSnapshotHash': data['expectedSnapshotHash'].lower(),
                    'confirmed': data['confirmed'], 'note': data['note'].strip(), 'actorId': actor.pk}
    request_hash = hashlib.sha256(json.dumps(request_data, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    existing = ShiftSignoff.objects.filter(warehouse=warehouse, idempotency_key=data['idempotencyKey']).select_related('actor').first()
    if existing:
        if existing.request_hash != request_hash:
            raise IdentityError('IDEMPOTENCY_CONFLICT', 'This signoff key was already used for a different confirmation.', 409)
        return existing, True
    if not data['confirmed']:
        raise IdentityError('CONFIRMATION_REQUIRED', 'Confirm that you reviewed and sign this exact balance snapshot.')
    if ShiftSignoff.objects.filter(warehouse=warehouse, shift_date=data['shiftDate'],
                                   shift_code=shift_code, phase=data['phase']).exists():
        raise IdentityError('SHIFT_ALREADY_SIGNED', 'This shift phase already has a signed balance record.', 409)
    snapshot = snapshot_for(warehouse, data['shiftDate'], shift_code, data['phase'])
    if snapshot['snapshotHash'] != data['expectedSnapshotHash'].lower():
        raise IdentityError('SNAPSHOT_CHANGED', 'Warehouse balances changed after preview. Review the new snapshot before signing.', 409)
    signoff = ShiftSignoff.objects.create(
        warehouse=warehouse, shift_date=data['shiftDate'], shift_code=shift_code, phase=data['phase'],
        idempotency_key=data['idempotencyKey'], request_hash=request_hash, actor=actor,
        note=data['note'].strip(), summary=snapshot['summary'], snapshot_hash=snapshot['snapshotHash'],
        balance_count=snapshot['summary']['balanceCount'], ledger_cursor=snapshot['ledgerCursor'],
        opening_signoff=snapshot['opening'], ledger_entry_count=snapshot['ledgerEntryCount'],
        ledger_delta=snapshot['ledgerDelta'],
    )
    ShiftBalanceLine.objects.bulk_create([
        ShiftBalanceLine(signoff=signoff, location=row.location, sku=row.sku,
                         on_hand=row.on_hand, reserved=row.reserved, revision=row.revision)
        for row in snapshot['balances'].iterator(chunk_size=1000)
    ], batch_size=1000)
    AuditEvent.objects.create(actor=actor, action=f'shift.{data["phase"]}_signoff',
                              target=f'{warehouse.pk}:{data["shiftDate"]}:{shift_code}:{signoff.pk}')
    logger.info('Shift balance signed warehouse=%s date=%s shift=%s phase=%s signoff=%s snapshot=%s',
                warehouse.pk, data['shiftDate'], shift_code, data['phase'], signoff.pk, signoff.snapshot_hash)
    return signoff, False
