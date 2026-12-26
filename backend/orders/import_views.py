"""CSV and Excel (.xlsx) order import for retail/offline sales channels (FR-03)."""
import csv
import hashlib
import io
import re
from decimal import Decimal
import xml.etree.ElementTree as ET
import zipfile

from django.utils.dateparse import parse_datetime
from rest_framework.decorators import api_view

from catalog.models import SKU
from identity.errors import IdentityError
from identity.models import AuditEvent
from inventory import services as stock
from inventory.serializers import Quantity
from inventory.views import response, write_operation
from . import services

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_UNCOMPRESSED_XLSX_BYTES = 25 * 1024 * 1024
MAX_ROWS = 10000
REQUIRED_COLUMNS = {'order_code', 'customer_name', 'ship_to', 'sku_code', 'quantity'}
XLSX_NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
REL_NS = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'


def _col_index(cell_ref):
    letters = ''.join(ch for ch in str(cell_ref or '') if ch.isalpha()).upper()
    index = 0
    for ch in letters:
        index = index * 26 + (ord(ch) - ord('A') + 1)
    return max(0, index - 1)


def _read_xlsx_rows(raw):
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as exc:
        raise IdentityError('XLSX_FORMAT', 'The uploaded Excel file is not a valid .xlsx workbook.') from exc

    with zf:
        total_uncompressed = sum(info.file_size for info in zf.infolist())
        if total_uncompressed > MAX_UNCOMPRESSED_XLSX_BYTES:
            raise IdentityError('FILE_TOO_LARGE', 'The Excel workbook exceeds the maximum uncompressed size limit.', 413)

        shared_strings = []
        if 'xl/sharedStrings.xml' in zf.namelist():
            root = ET.fromstring(zf.read('xl/sharedStrings.xml'))
            for si in root.findall(f'{XLSX_NS}si'):
                parts = [node.text or '' for node in si.iter(f'{XLSX_NS}t')]
                shared_strings.append(''.join(parts))

        sheet_path = None
        if 'xl/workbook.xml' in zf.namelist() and 'xl/_rels/workbook.xml.rels' in zf.namelist():
            wb = ET.fromstring(zf.read('xl/workbook.xml'))
            rels = ET.fromstring(zf.read('xl/_rels/workbook.xml.rels'))
            rel_map = {rel.attrib.get('Id'): rel.attrib.get('Target', '') for rel in rels}
            first_sheet = wb.find(f'.//{XLSX_NS}sheet')
            if first_sheet is not None:
                rid = first_sheet.attrib.get(f'{REL_NS}id') or first_sheet.attrib.get('id')
                target = rel_map.get(rid, '').lstrip('/')
                if target:
                    sheet_path = target if target.startswith('xl/') else f'xl/{target}'
        if not sheet_path or sheet_path not in zf.namelist():
            sheet_path = next((name for name in sorted(zf.namelist()) if name.startswith('xl/worksheets/sheet') and name.endswith('.xml')), None)
        if not sheet_path:
            raise IdentityError('XLSX_FORMAT', 'No worksheet was found in the uploaded .xlsx workbook.')

        sheet_root = ET.fromstring(zf.read(sheet_path))
        matrix = []
        for row_el in sheet_root.findall(f'.//{XLSX_NS}sheetData/{XLSX_NS}row'):
            cells = {}
            max_col = -1
            for cell in row_el.findall(f'{XLSX_NS}c'):
                col = _col_index(cell.attrib.get('r'))
                max_col = max(max_col, col)
                ctype = cell.attrib.get('t', '')
                val = ''
                if ctype == 's':
                    v_el = cell.find(f'{XLSX_NS}v')
                    if v_el is not None and v_el.text and v_el.text.isdigit():
                        idx = int(v_el.text)
                        val = shared_strings[idx] if 0 <= idx < len(shared_strings) else ''
                elif ctype == 'inlineStr':
                    val = ''.join(node.text or '' for node in cell.iter(f'{XLSX_NS}t'))
                else:
                    v_el = cell.find(f'{XLSX_NS}v')
                    val = v_el.text if v_el is not None and v_el.text is not None else ''
                cells[col] = val
            if max_col >= 0:
                matrix.append([cells.get(i, '') for i in range(max_col + 1)])

    if not matrix:
        raise IdentityError('EMPTY_FILE', 'The selected Excel worksheet is empty.')
    raw_headers = matrix[0]
    headings = [re.sub(r'[\s-]+', '_', str(value or '').strip().lower()) for value in raw_headers if str(value or '').strip()]
    if len(headings) != len(raw_headers) or len(set(headings)) != len(headings) or not REQUIRED_COLUMNS.issubset(headings):
        raise IdentityError('CSV_HEADER', 'Use unique columns including order_code, customer_name, ship_to, sku_code and quantity.')

    rows = []
    for raw_row in matrix[1:]:
        if len(raw_row) > len(headings) and any(str(v or '').strip() for v in raw_row[len(headings):]):
            rows.append({None: raw_row[len(headings):]})
            continue
        rows.append({headings[i]: (raw_row[i] if i < len(raw_row) else '') for i in range(len(headings))})
    return rows


def _read_tabular_rows(file, raw):
    is_xlsx = str(getattr(file, 'name', '') or '').lower().endswith('.xlsx') or raw[:4] == b'PK\x03\x04'
    if is_xlsx:
        return _read_xlsx_rows(raw)
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError as exc:
        raise IdentityError('CSV_ENCODING', 'Save the CSV as UTF-8 (or upload .xlsx) and try again.') from exc

    reader = csv.DictReader(io.StringIO(text, newline=''), strict=True)
    if not reader.fieldnames:
        raise IdentityError('CSV_HEADER', 'The CSV needs order_code, customer_name, ship_to, sku_code and quantity columns.')
    headings = [re.sub(r'[\s-]+', '_', value.strip().lower()) for value in reader.fieldnames if value]
    if len(headings) != len(reader.fieldnames) or len(set(headings)) != len(headings) or not REQUIRED_COLUMNS.issubset(headings):
        raise IdentityError('CSV_HEADER', 'Use unique columns including order_code, customer_name, ship_to, sku_code and quantity.')
    reader.fieldnames = headings

    def safe_rows():
        try:
            yield from reader
        except csv.Error as exc:
            raise IdentityError('CSV_FORMAT', 'The uploaded CSV has invalid quoting or row formatting.') from exc

    return list(safe_rows())


def _parse_bool(value):
    return str(value or '').strip().lower() in {'1', 'true', 'yes', 'y'}


def _safe_key(file_hash, order_code):
    slug = re.sub(r'[^A-Za-z0-9_-]+', '_', order_code)[:48]
    return f'csv-{file_hash[:16]}-{slug}'[:80]


def parse_orders_csv(file, warehouse):
    if file is None:
        raise IdentityError('FILE_REQUIRED', 'Choose an orders CSV file.')
    if file.size > MAX_FILE_BYTES:
        raise IdentityError('FILE_TOO_LARGE', 'Order CSV files must be 10 MB or smaller.', 413)
    raw = file.read()
    if not raw:
        raise IdentityError('EMPTY_FILE', 'The selected file is empty.')

    rows = _read_tabular_rows(file, raw)

    skus = {}
    for sku in SKU.objects.filter(organization=warehouse.organization):
        key = sku.code.strip().upper()
        skus[key] = sku

    grouped = {}
    errors = []

    non_empty = 0
    for row_number, row in enumerate(rows, start=2):
        if not any(str(value or '').strip() for value in row.values()):
            continue
        non_empty += 1
        if non_empty > MAX_ROWS:
            raise IdentityError('TOO_MANY_ROWS', f'An order CSV can contain at most {MAX_ROWS} non-empty rows.', 413)
        if row.get(None):
            errors.append(f'Row {row_number}: more values than header columns.')
            continue

        order_code = str(row.get('order_code') or '').strip().upper()
        customer_name = str(row.get('customer_name') or '').strip()
        ship_to = str(row.get('ship_to') or '').strip()
        sku_code = str(row.get('sku_code') or '').strip().upper()
        reference = str(row.get('reference') or '').strip()
        priority = str(row.get('priority') or 'standard').strip().lower() or 'standard'
        sla_raw = str(row.get('sla_deadline') or '').strip()
        allow_partial = _parse_bool(row.get('allow_partial'))

        if not order_code or len(order_code) > 80:
            errors.append(f'Row {row_number}: order_code is required (max 80 chars).')
            continue
        if priority not in {'standard', 'express'}:
            errors.append(f'Row {row_number}: priority must be standard or express.')
            continue
        sla_deadline = None
        if sla_raw:
            sla_deadline = parse_datetime(sla_raw)
            if sla_deadline is None:
                errors.append(f'Row {row_number}: sla_deadline must be an ISO-8601 datetime.')
                continue
        sku = skus.get(sku_code)
        if not sku:
            errors.append(f'Row {row_number}: unknown SKU code {sku_code!r}.')
            continue
        try:
            qty = Quantity(positive=True).run_validation(str(row.get('quantity') or '').strip())
        except Exception as exc:
            errors.append(f'Row {row_number}: invalid quantity ({exc}).')
            continue

        entry = grouped.get(order_code)
        if entry is None:
            if not customer_name or not ship_to:
                errors.append(f'Row {row_number}: customer_name and ship_to are required for {order_code}.')
                continue
            entry = {
                'code': order_code,
                'customerName': customer_name[:150],
                'shipTo': ship_to[:500],
                'reference': reference[:200],
                'allowPartial': allow_partial,
                'priority': priority,
                'slaDeadline': sla_deadline,
                'lines': [],
                'seen_skus': set(),
            }
            grouped[order_code] = entry
        else:
            if customer_name and customer_name != entry['customerName']:
                errors.append(f'Row {row_number}: conflicting customer_name for order {order_code}.')
                continue
            if ship_to and ship_to != entry['shipTo']:
                errors.append(f'Row {row_number}: conflicting ship_to for order {order_code}.')
                continue

        if sku.pk in entry['seen_skus']:
            errors.append(f'Row {row_number}: duplicate SKU {sku_code} on order {order_code}.')
            continue
        if len(entry['lines']) >= 200:
            errors.append(f'Row {row_number}: order {order_code} exceeds 200 SKU lines.')
            continue
        entry['seen_skus'].add(sku.pk)
        entry['lines'].append({'skuId': sku.pk, 'quantity': Decimal(qty)})

        if len(errors) >= 25:
            break

    if errors:
        raise IdentityError('CSV_ROWS_INVALID', ' '.join(errors))
    if not grouped:
        raise IdentityError('EMPTY_CSV', 'Include at least one valid order row.')

    source_sha256 = hashlib.sha256(raw).hexdigest()
    orders_payload = []
    for order_code, entry in grouped.items():
        payload = {
            'idempotencyKey': _safe_key(source_sha256, order_code),
            'code': entry['code'],
            'customerName': entry['customerName'],
            'shipTo': entry['shipTo'],
            'reference': entry['reference'],
            'allowPartial': entry['allowPartial'],
            'priority': entry['priority'],
            'lines': entry['lines'],
        }
        if entry['slaDeadline'] is not None:
            payload['slaDeadline'] = entry['slaDeadline']
        orders_payload.append(payload)
    return source_sha256, orders_payload


@api_view(['POST'])
@write_operation
def import_orders_csv(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True)
    source_sha256, payloads = parse_orders_csv(request.FILES.get('file'), warehouse)
    auto_allocate = str(request.data.get('autoAllocate') or '').strip().lower() in {'1', 'true', 'yes'}
    created, replayed = [], 0
    for payload in payloads:
        result, was_replayed = services.create(warehouse, request.user, payload)
        if was_replayed:
            replayed += 1
        order_obj = result['order']
        if auto_allocate and order_obj.get('status') == 'draft':
            alloc_res, _ = services.command(
                warehouse, request.user, order_obj['id'], 'allocate',
                {'idempotencyKey': f"al-{payload['idempotencyKey'][:70]}", 'expectedRevision': order_obj['revision']},
            )
            order_obj = alloc_res['order']
        created.append(order_obj)
    AuditEvent.objects.create(
        actor=request.user,
        action='order.csv_imported',
        target=f'{warehouse.pk}:{len(created)}:{source_sha256[:12]}',
    )
    all_replayed = replayed == len(created)
    return response({
        'warehouseId': warehouse.pk,
        'sourceSha256': source_sha256,
        'importedCount': len(created) - replayed,
        'replayedCount': replayed,
        'orders': created,
    }, 200 if all_replayed else 201)
