"""One-click demo workspace reset to 0 (for live presentations & testing only)."""
from decimal import Decimal
import hashlib
import urllib.request

from django.conf import settings
from django.db import connection, transaction
from django.utils import timezone

from catalog.models import Bin, SKU
from channels.models import ChannelSkuMapping
from identity.models import Warehouse
from inventory import services as stock
from inventory.models import Location, OpeningBalanceBatch, OpeningBalanceLine, SlottingSchedule

TRANSACTIONAL_TABLES = [
    # Leaf-to-parent order across orders, inventory, channels, operations, identity audit
    'orders_allocation',
    'orders_returnline',
    'orders_returnorder',
    'orders_orderevent',
    'orders_shipment',
    'orders_dispatchdocument',
    'orders_orderline',
    'channels_channelorderlink',
    'orders_order',
    'inventory_ledgerentry',
    'inventory_picktask',
    'inventory_reservation',
    'inventory_cyclecountproposal',
    'inventory_openingbalanceline',
    'inventory_openingbalancebatch',
    'inventory_receiptline',
    'inventory_receipt',
    'inventory_stockpolicy',
    'inventory_balance',
    'inventory_binevent',
    'inventory_stocktransaction',
    'channels_channelsyncjob',
    'channels_webhookreceipt',
    'channels_heldunmappedorder',
    'channels_cancellationmarker',
    'operations_shiftbalanceline',
    'operations_shiftsignoff',
    'operations_warehouseevent',
    'identity_auditevent',
]

# Neat default opening bin distribution for the 17 fashion SKUs on HCM (ZONE-A tops, ZONE-B bottoms)
FASHION_OPENING_BINS = [
    ('GF-ZA-A01-R01-L01-P01', 'SKU-001'),
    ('GF-ZA-A01-R01-L01-P02', 'SKU-002'),
    ('GF-ZA-A01-R01-L01-P03', 'SKU-003'),
    ('GF-ZA-A01-R02-L01-P01', 'SKU-004'),
    ('GF-ZA-A01-R02-L01-P02', 'SKU-008'),
    ('GF-ZA-A01-R02-L01-P03', 'SKU-009'),
    ('GF-ZA-A01-R03-L01-P01', 'SKU-010'),
    ('GF-ZA-A01-R03-L01-P02', 'SKU-013'),
    ('GF-ZA-A01-R03-L01-P03', 'SKU-016'),
    ('GF-ZB-A01-R05-L01-P01', 'SKU-005'),
    ('GF-ZB-A01-R05-L01-P02', 'SKU-006'),
    ('GF-ZB-A01-R05-L01-P03', 'SKU-007'),
    ('GF-ZB-A01-R06-L01-P01', 'SKU-011'),
    ('GF-ZB-A01-R06-L01-P02', 'SKU-012'),
    ('GF-ZB-A01-R06-L01-P03', 'SKU-014'),
    ('GF-ZB-A01-R07-L01-P01', 'SKU-015'),
    ('GF-ZB-A01-R07-L01-P02', 'SKU-017'),
]


def demo_reset_allowed():
    if not getattr(settings, 'DEPLOYED', True):
        return True
    if getattr(settings, 'DEBUG', False) or getattr(settings, 'OMS_DEMO_AUTO_LOGIN', False):
        return True
    flag = getattr(settings, 'OMS_DEV_SKIP_LOGIN_FILE', None)
    return bool(flag and flag.exists())


def _reset_mock_channels_best_effort():
    url = getattr(settings, 'OMS_MOCK_CHANNELS_URL', 'http://127.0.0.1:4000').rstrip('/') + '/api/reset'
    try:
        req = urllib.request.Request(url, data=b'{}', headers={'Content-Type': 'application/json'}, method='POST')
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def _seed_hcm_opening_stock(actor, qty_per_sku):
    wh = Warehouse.objects.filter(pk='hcm', is_active=True).first()
    if not wh:
        return {'seededSkus': 0, 'totalUnits': 0, 'channelSynced': 0}

    locs = {loc.code.upper(): loc for loc in Location.objects.filter(warehouse=wh, kind='bin', is_active=True)}
    skus = {sku.code.upper(): sku for sku in SKU.objects.filter(organization=wh.organization)}
    qty_u = stock.units(Decimal(str(qty_per_sku)))

    lines_meta = []
    csv_rows = ['bin_code,sku_code,quantity']
    for bin_code, sku_code in FASHION_OPENING_BINS:
        loc = locs.get(bin_code.upper())
        sku = skus.get(sku_code.upper())
        if loc and sku:
            lines_meta.append((loc, sku))
            csv_rows.append(f'{loc.code},{sku.code},{qty_per_sku}')

    if not lines_meta:
        return {'seededSkus': 0, 'totalUnits': 0, 'channelSynced': 0}

    raw_bytes = ('\n'.join(csv_rows) + '\n').encode('utf-8')
    src_sha = hashlib.sha256(raw_bytes).hexdigest()
    now = timezone.now()
    batch = OpeningBalanceBatch.objects.create(
        warehouse=wh,
        code='OPEN-FASHION-01',
        status=OpeningBalanceBatch.Status.RECONCILED,
        source_filename='demo-opening-fashion.csv',
        source_sha256=src_sha,
        content_sha256=src_sha,
        line_count=len(lines_meta),
        created_by=actor,
        reconciled_by=actor,
        reconciled_at=now,
    )
    OpeningBalanceLine.objects.bulk_create([
        OpeningBalanceLine(batch=batch, location=loc, sku=sku, quantity=qty_u)
        for loc, sku in lines_meta
    ])

    cmd = {'idempotencyKey': f'opening-{batch.pk:x}', 'batchId': batch.pk, 'sourceSha256': src_sha}
    _, fingerprint = stock.replay(wh, 'opening_balance', cmd)
    entry = stock.begin(wh, actor, 'opening_balance', cmd, fingerprint, 'Demo opening inventory', batch.code)
    for loc, sku in sorted(lines_meta, key=lambda pair: (pair[0].pk, pair[1].pk)):
        stock.apply(entry, stock.balance_for(loc, sku), on_hand=qty_u)
    batch.status = OpeningBalanceBatch.Status.POSTED
    batch.transaction = entry
    batch.posted_by = actor
    batch.posted_at = timezone.now()
    batch.save(update_fields=['status', 'transaction', 'posted_by', 'posted_at'])

    from channels.services import enqueue_atp_sync, process_due_sync_jobs
    from operations.events import emit
    for _, sku in lines_meta:
        enqueue_atp_sync(wh, sku)
    emit(wh.pk, 'stock.opening-balance-posted', {
        'batchId': batch.pk,
        'lineCount': batch.line_count,
        'transactionId': str(entry.pk),
    })
    try:
        sync_res = process_due_sync_jobs(warehouse=wh)
    except Exception:
        sync_res = {'succeeded': 0}
    return {
        'seededSkus': len(lines_meta),
        'totalUnits': len(lines_meta) * int(qty_per_sku),
        'channelSynced': sync_res.get('succeeded', 0),
    }


def reset_demo_workspace(actor, *, seed_opening_stock=False, qty_per_sku=300, reset_mock_channels=True):
    """Reset all operational OMS-WMS tables back to 0 while preserving master setup."""
    from operations.events import notify
    from operations.metrics import tracker

    with transaction.atomic():
        with connection.cursor() as cur:
            for tbl in TRANSACTIONAL_TABLES:
                cur.execute(f'DELETE FROM "{tbl}"')

        # Reset bins cleanly (HCM back to P01..P03 active, all bins clear ABC/status)
        for b in Bin.objects.all():
            if b.warehouse_id == 'hcm':
                b.is_active = b.position <= 3
            b.slotted_abc = ''
            b.storage_group = ''
            b.status = 'available'
            b.save(update_fields=['is_active', 'slotted_abc', 'storage_group', 'status'])
            Location.objects.filter(bin=b).update(is_active=b.is_active)

        Location.objects.filter(bin__isnull=True).update(is_active=True)

        SlottingSchedule.objects.all().update(
            last_run_at=None,
            last_run_mode='',
            last_optimized_skus=0,
        )

        ChannelSkuMapping.objects.all().update(
            reported_channel_stock=0,
            last_synced_at=None,
        )

        # Clear any post_save signal events emitted during the reset itself
        with connection.cursor() as cur:
            cur.execute('DELETE FROM "operations_warehouseevent"')
            cur.execute('DELETE FROM "identity_auditevent"')

        transaction.on_commit(notify)

    tracker.reset()
    mock_reset_ok = _reset_mock_channels_best_effort() if reset_mock_channels else False

    seed_info = None
    if seed_opening_stock:
        with transaction.atomic():
            seed_info = _seed_hcm_opening_stock(actor, qty_per_sku)

    return {
        'ok': True,
        'clearedTables': len(TRANSACTIONAL_TABLES),
        'mockChannelsReset': mock_reset_ok,
        'seedOpeningStock': bool(seed_opening_stock),
        'seedInfo': seed_info,
        'activeSkus': SKU.objects.count(),
        'activeHcmBins': Bin.objects.filter(warehouse_id='hcm', is_active=True).count(),
    }
