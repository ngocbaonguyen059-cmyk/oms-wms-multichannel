"""Reconciled, one-time opening stock imports for pilot warehouses."""
import csv
from decimal import Decimal
import hashlib
import io
import json
import re
from pathlib import PureWindowsPath

from django.utils import timezone
from rest_framework.decorators import api_view

from catalog.models import SKU
from identity.errors import IdentityError
from identity.models import AuditEvent
from . import services as stock
from .models import Balance, Location, OpeningBalanceBatch, OpeningBalanceLine, StockTransaction
from .serializers import OpeningBalanceInput, OpeningReconcileInput, Quantity
from .views import parsed, response, transaction_data, write_operation

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_ROWS = 50000
REQUIRED_COLUMNS = {'bin_code', 'sku_code', 'quantity'}


def normalized_filename(name):
    clean = PureWindowsPath(str(name or '')).name
    clean = re.sub(r'[^A-Za-z0-9._ -]', '_', clean).strip(' .')
    return (clean or 'opening-stock.csv')[:255]


def read_csv(file, warehouse):
    if file is None:
        raise IdentityError('FILE_REQUIRED', 'Choose an opening stock CSV file.')
    if file.size > MAX_FILE_BYTES:
        raise IdentityError('FILE_TOO_LARGE', 'Opening stock CSV files must be 10 MB or smaller.', 413)
    raw = file.read()
    if not raw:
        raise IdentityError('EMPTY_FILE', 'The selected CSV file is empty.')
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError as exc:
        raise IdentityError('CSV_ENCODING', 'Save the CSV as UTF-8 and upload it again.') from exc
    reader = csv.DictReader(io.StringIO(text, newline=''), strict=True)
    if not reader.fieldnames:
        raise IdentityError('CSV_HEADER', 'The CSV needs bin_code, sku_code and quantity columns.')
    headings = [re.sub(r'[\s-]+', '_', value.strip().lower()) for value in reader.fieldnames if value]
    if len(headings) != len(reader.fieldnames) or len(set(headings)) != len(headings) or not REQUIRED_COLUMNS.issubset(headings):
        raise IdentityError('CSV_HEADER', 'Use one each of the bin_code, sku_code and quantity columns.')
    reader.fieldnames = headings

    locations = {}
    for location in Location.objects.filter(warehouse=warehouse, kind='bin', is_active=True, bin__is_active=True).select_related('bin'):
        key = location.code.strip().upper()
        if key in locations:
            raise IdentityError('AMBIGUOUS_BIN_CODE', f'Bin code {key} is ambiguous after case normalization.')
        locations[key] = location
    skus = {}
    for sku in SKU.objects.filter(organization=warehouse.organization).select_related('unit'):
        key = sku.code.strip().upper()
        if key in skus:
            raise IdentityError('AMBIGUOUS_SKU_CODE', f'SKU code {key} is ambiguous after case normalization.')
        skus[key] = sku

    lines, seen, errors = [], set(), []

    def safe_rows():
        try:
            yield from reader
        except csv.Error as exc:
            raise IdentityError('CSV_FORMAT', 'The uploaded CSV has invalid quoting or row formatting.') from exc

    for row_number, row in enumerate(safe_rows(), start=2):
        if not any(str(value or '').strip() for value in row.values()):
            continue
        if row_number > MAX_ROWS + 1:
            raise IdentityError('TOO_MANY_ROWS', f'An opening stock file can contain at most {MAX_ROWS} non-empty rows.', 413)
        if row.get(None):
            errors.append(f'Row {row_number}: more values than header columns.')
            continue
        bin_code = str(row.get('bin_code') or '').strip().upper()
        sku_code = str(row.get('sku_code') or '').strip().upper()
        try:
            location, sku = locations[bin_code], skus[sku_code]
            quantity = stock.units(Quantity().run_validation(str(row.get('quantity') or '').strip()))
            key = (location.pk, sku.pk)
            if key in seen:
                raise ValueError('The same bin and SKU appear more than once; combine them into one row.')
            seen.add(key)
            lines.append(OpeningBalanceLine(location=location, sku=sku, quantity=quantity))
        except KeyError:
            missing = 'bin' if bin_code not in locations else 'SKU'
            errors.append(f'Row {row_number}: unknown or inactive {missing} code.')
        except Exception as exc:
            errors.append(f'Row {row_number}: {str(exc)}')
        if len(errors) >= 25:
            break
    if errors:
        raise IdentityError('CSV_ROWS_INVALID', ' '.join(errors))
    if not lines or not any(line.quantity for line in lines):
        raise IdentityError('EMPTY_OPENING_BALANCE', 'Include at least one positive stock quantity.')
    return raw, lines


def sku_totals(lines):
    totals = {}
    for line in lines:
        entry = totals.setdefault(line.sku_id, {'skuId': line.sku_id, 'skuCode': line.sku.code, 'unit': line.sku.unit.code, 'quantity': 0})
        entry['quantity'] += line.quantity
    return [
        {**entry, 'quantity': stock.quantity(entry['quantity'])}
        for entry in sorted(totals.values(), key=lambda item: item['skuCode'])
    ]


def batch_data(batch, *, include_lines=False):
    lines = list(batch.lines.select_related('location', 'sku__unit').order_by('location__code', 'sku__code'))
    result = {
        'id': batch.pk, 'code': batch.code, 'status': batch.status,
        'sourceFilename': batch.source_filename, 'sourceSha256': batch.source_sha256,
        'contentSha256': batch.content_sha256 or None, 'lineCount': batch.line_count,
        'skuTotals': sku_totals(lines), 'createdAt': batch.created_at,
        'reconciledAt': batch.reconciled_at, 'postedAt': batch.posted_at,
        'transactionId': str(batch.transaction_id) if batch.transaction_id else None,
    }
    if include_lines:
        result['lines'] = [{'binCode': line.location.code, 'skuCode': line.sku.code,
                            'unit': line.sku.unit.code, 'quantity': stock.quantity(line.quantity)} for line in lines]
    return result


@api_view(['GET', 'POST'])
@write_operation
def opening_balances(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=request.method == 'POST')
    if request.method == 'GET':
        rows = OpeningBalanceBatch.objects.filter(warehouse=warehouse).order_by('-created_at')[:100]
        return response({'items': [batch_data(batch) for batch in rows]})

    data = parsed(OpeningBalanceInput, request.data)
    raw, lines = read_csv(request.FILES.get('file'), warehouse)
    batch = OpeningBalanceBatch.objects.create(
        warehouse=warehouse, code=data['code'].strip().upper(), source_filename=normalized_filename(request.FILES['file'].name),
        source_sha256=hashlib.sha256(raw).hexdigest(), line_count=len(lines), created_by=request.user,
    )
    for line in lines:
        line.batch = batch
    OpeningBalanceLine.objects.bulk_create(lines, batch_size=1000)
    AuditEvent.objects.create(actor=request.user, action='inventory.opening_balance_imported', target=str(batch.pk))
    return response(batch_data(batch, include_lines=True), 201)


@api_view(['GET'])
@write_operation
def opening_balance_detail(request, warehouse_id, batch_id):
    warehouse = stock.scope(request, warehouse_id, manager=True)
    batch = OpeningBalanceBatch.objects.get(warehouse=warehouse, pk=batch_id)
    return response(batch_data(batch, include_lines=True))


@api_view(['POST'])
@write_operation
def reconcile_opening_balance(request, warehouse_id, batch_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=True)
    batch = OpeningBalanceBatch.objects.select_for_update().get(warehouse=warehouse, pk=batch_id)
    data = parsed(OpeningReconcileInput, request.data)
    if data['expectedSourceSha256'].lower() != batch.source_sha256:
        raise IdentityError('SOURCE_HASH_MISMATCH', 'The uploaded file hash does not match the independent source file hash.', 409)
    if data['expectedLineCount'] != batch.line_count:
        raise IdentityError('LINE_COUNT_MISMATCH', 'The uploaded row count differs from the independently reconciled source file.', 409)

    expected = {}
    for item in data['skuTotals']:
        code = item['skuCode'].strip().upper()
        if code in expected:
            raise IdentityError('DUPLICATE_SKU_TOTAL', f'Provide one reconciliation total for each SKU ({code}).')
        expected[code] = stock.units(item['quantity'])
    lines = list(batch.lines.select_related('sku__unit').order_by('location__code', 'sku__code'))
    totals = {item['skuCode']: stock.units(Decimal(item['quantity'])) for item in sku_totals(lines)}
    if expected != totals:
        raise IdentityError('SKU_TOTAL_MISMATCH', 'One or more SKU totals differ from the uploaded file. No inventory was posted.', 409)

    content = [{'bin': line.location.code, 'sku': line.sku.code, 'quantity': line.quantity} for line in lines]
    content_hash = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if batch.status == OpeningBalanceBatch.Status.RECONCILED:
        if batch.content_sha256 == content_hash:
            return response({**batch_data(batch), 'replayed': True})
        raise IdentityError('BATCH_STATE', 'This batch was already reconciled with different contents.', 409)
    if batch.status != OpeningBalanceBatch.Status.DRAFT:
        raise IdentityError('BATCH_STATE', 'Only a draft opening batch can be reconciled.', 409)
    batch.status = OpeningBalanceBatch.Status.RECONCILED
    batch.content_sha256 = content_hash
    batch.reconciled_by = request.user
    batch.reconciled_at = timezone.now()
    batch.save(update_fields=['status','content_sha256','reconciled_by','reconciled_at'])
    AuditEvent.objects.create(actor=request.user, action='inventory.opening_balance_reconciled', target=str(batch.pk))
    import logging
    logging.getLogger('inventory.opening').info('Opening stock batch reconciled warehouse=%s batch=%s line_count=%s source_sha256=%s',
                                                 warehouse.pk, batch.pk, batch.line_count, batch.source_sha256)
    return response(batch_data(batch))


@api_view(['POST'])
@write_operation
def post_opening_balance(request, warehouse_id, batch_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=True)
    batch = OpeningBalanceBatch.objects.select_for_update().get(warehouse=warehouse, pk=batch_id)
    key = f'opening-{batch.pk:x}'
    command = {'idempotencyKey': key, 'batchId': batch.pk, 'sourceSha256': batch.source_sha256,
               'contentSha256': batch.content_sha256}
    old, fingerprint = stock.replay(warehouse, 'opening_balance', command)
    if old:
        if batch.status != OpeningBalanceBatch.Status.POSTED or batch.transaction_id != old.pk:
            raise IdentityError('BATCH_STATE', 'Opening balance posting state needs administrator review.', 409)
        return response({**transaction_data(old), 'replayed': True})
    if batch.status != OpeningBalanceBatch.Status.RECONCILED:
        raise IdentityError('BATCH_NOT_RECONCILED', 'Reconcile the CSV against the source totals before posting.', 409)
    if StockTransaction.objects.filter(warehouse=warehouse).exists() or Balance.objects.filter(
            location__warehouse=warehouse).exclude(on_hand=0, reserved=0).exists():
        raise IdentityError('OPENING_REQUIRES_EMPTY_WAREHOUSE', 'Opening balances can only be posted to a clean pilot warehouse with no stock transactions.', 409)

    entry = stock.begin(warehouse, request.user, 'opening_balance', command, fingerprint,
                        'Reconciled pilot opening inventory', batch.code)
    for line in batch.lines.select_related('location', 'sku').order_by('location_id', 'sku_id'):
        if line.quantity:
            stock.apply(entry, stock.balance_for(line.location, line.sku), on_hand=line.quantity)
    batch.status = OpeningBalanceBatch.Status.POSTED
    batch.transaction = entry
    batch.posted_by = request.user
    batch.posted_at = timezone.now()
    batch.save(update_fields=['status','transaction','posted_by','posted_at'])
    AuditEvent.objects.create(actor=request.user, action='inventory.opening_balance_posted', target=str(batch.pk))
    from operations.events import emit
    emit(warehouse.pk, 'stock.opening-balance-posted', {'batchId': batch.pk, 'lineCount': batch.line_count,
                                                        'transactionId': str(entry.pk)})
    import logging
    logging.getLogger('inventory.opening').info('Opening stock batch posted warehouse=%s batch=%s transaction=%s',
                                                 warehouse.pk, batch.pk, entry.pk)
    return response({**transaction_data(entry), 'replayed': False}, 201)


@api_view(['POST'])
@write_operation
def cancel_opening_balance(request, warehouse_id, batch_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=True)
    batch = OpeningBalanceBatch.objects.select_for_update().get(warehouse=warehouse, pk=batch_id)
    if batch.status == OpeningBalanceBatch.Status.CANCELLED:
        return response({'id': batch.pk, 'status': batch.status, 'replayed': True})
    if batch.status == OpeningBalanceBatch.Status.POSTED:
        raise IdentityError('POSTED_BATCH_IMMUTABLE', 'A posted opening balance cannot be cancelled. Correct it with an audited inventory count or adjustment.', 409)
    batch.status = OpeningBalanceBatch.Status.CANCELLED
    batch.cancelled_by = request.user
    batch.cancelled_at = timezone.now()
    batch.save(update_fields=['status','cancelled_by','cancelled_at'])
    AuditEvent.objects.create(actor=request.user, action='inventory.opening_balance_cancelled', target=str(batch.pk))
    return response({'id': batch.pk, 'status': batch.status})
