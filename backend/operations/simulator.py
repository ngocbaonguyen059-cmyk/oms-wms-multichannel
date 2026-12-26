"""Non-destructive Mega Sale Stress Test & Allocation Race Simulator (Canva Slide 5 & Slide 11)."""
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import random
from threading import Lock
import time

from catalog.models import SKU
from identity.errors import IdentityError
from inventory import services as stock
from inventory.views import warehouse_summary_items


def _percentile(values, pct):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return ordered[idx]


def run_mega_sale_simulation(
    warehouse,
    *,
    order_count=100,
    duplicate_percent=20,
    max_qty_per_order=3,
    workers=8,
    seed=2026,
):
    """Simulate flash-sale multi-channel traffic against real warehouse ATP without mutating live stock."""
    summary = warehouse_summary_items(warehouse)
    if not summary:
        skus = list(SKU.objects.filter(organization=warehouse.organization).select_related('unit').order_by('code'))
        if not skus:
            raise IdentityError(
                'NO_STOCK_FOR_SIMULATION',
                'Create at least one SKU in this warehouse before running a Mega Sale simulation.',
                400,
            )
        summary = [{
            'skuId': s.pk, 'skuCode': s.code, 'skuName': s.name, 'unit': s.unit.code,
            'availableToIssue': '0.000000',
        } for s in skus]

    rng = random.Random(int(seed))
    platforms = ['shopee', 'tiktok', 'lazada']

    # Working ATP ledger in exact integer millionths (SCALE)
    initial_atp = {}
    remaining_atp = {}
    sku_meta = {}
    sku_stats = {}
    for item in summary:
        sku_id = item['skuId']
        atp_units = stock.units(Decimal(item['availableToIssue']))
        initial_atp[sku_id] = atp_units
        remaining_atp[sku_id] = atp_units
        sku_meta[sku_id] = item
        sku_stats[sku_id] = {
            'demandedUnits': 0,
            'allocatedUnits': 0,
            'backorderUnits': 0,
            'allocatedOrders': 0,
            'failedOrders': 0,
            'raceContests': 0,
        }

    sku_ids = [item['skuId'] for item in summary]
    events = []
    for idx in range(order_count):
        platform = platforms[idx % len(platforms)]
        # Mix single-SKU and multi-SKU orders (30% multi-SKU when >=2 SKUs exist) to exercise All-or-None
        line_count = 2 if (len(sku_ids) >= 2 and idx % 3 == 0) else 1
        chosen = rng.sample(sku_ids, line_count)
        lines = [(sid, stock.units(Decimal(rng.randint(1, max_qty_per_order)))) for sid in chosen]
        ev = {
            'eventId': f'MEGA-{platform.upper()}-{idx + 1:04d}',
            'orderId': f'MS-{idx + 1:04d}',
            'platform': platform,
            'lines': lines,
        }
        events.append(ev)

    dup_count = int(round(order_count * (duplicate_percent / 100.0)))
    for d_idx in range(dup_count):
        events.append(dict(events[d_idx % len(events)]))
    rng.shuffle(events)

    seen_events = set()
    idempotency_lock = Lock()
    # One lock per SKU acquired in canonical ascending SKU-id order (mirrors DB canonical lock ordering)
    sku_locks = {sid: Lock() for sid in sku_ids}
    stats_lock = Lock()

    allocated_orders = 0
    backorder_orders = 0
    duplicate_blocked = 0
    race_contests = 0
    latencies_ms = []
    channel_counts = {p: {'received': 0, 'allocated': 0, 'backorder': 0, 'duplicates': 0} for p in platforms}

    t_start = time.perf_counter()

    def process_event(ev):
        nonlocal allocated_orders, backorder_orders, duplicate_blocked, race_contests
        t0 = time.perf_counter()
        platform = ev['platform']

        with idempotency_lock:
            channel_counts[platform]['received'] += 1
            if ev['eventId'] in seen_events:
                duplicate_blocked += 1
                channel_counts[platform]['duplicates'] += 1
                latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                return
            seen_events.add(ev['eventId'])

        # Canonical lock ordering prevents deadlocks across multi-SKU concurrent orders
        ordered_lines = sorted(ev['lines'], key=lambda pair: pair[0])
        acquired = []
        try:
            for sid, _ in ordered_lines:
                sku_locks[sid].acquire()
                acquired.append(sku_locks[sid])

            # All-or-None check across all lines of the order
            can_fill = all(remaining_atp[sid] >= qty for sid, qty in ordered_lines)
            near_depletion = any(0 < remaining_atp[sid] <= qty * 2 for sid, qty in ordered_lines)
            if can_fill:
                for sid, qty in ordered_lines:
                    remaining_atp[sid] -= qty
                    sku_stats[sid]['demandedUnits'] += qty
                    sku_stats[sid]['allocatedUnits'] += qty
                    sku_stats[sid]['allocatedOrders'] += 1
                    if near_depletion:
                        sku_stats[sid]['raceContests'] += 1
                with stats_lock:
                    allocated_orders += 1
                    channel_counts[platform]['allocated'] += 1
                    if near_depletion:
                        race_contests += 1
            else:
                for sid, qty in ordered_lines:
                    sku_stats[sid]['demandedUnits'] += qty
                    sku_stats[sid]['backorderUnits'] += qty
                    sku_stats[sid]['failedOrders'] += 1
                    if remaining_atp[sid] > 0:
                        sku_stats[sid]['raceContests'] += 1
                with stats_lock:
                    backorder_orders += 1
                    channel_counts[platform]['backorder'] += 1
                    race_contests += 1
        finally:
            for lk in reversed(acquired):
                lk.release()

        latencies_ms.append((time.perf_counter() - t0) * 1000.0)

    with ThreadPoolExecutor(max_workers=max(1, min(16, int(workers)))) as pool:
        list(pool.map(process_event, events))

    elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
    oversell_count = sum(1 for val in remaining_atp.values() if val < 0)
    unique_processed = allocated_orders + backorder_orders
    backlog_rate = round((backorder_orders / unique_processed) * 100.0, 1) if unique_processed else 0.0

    sku_risks = []
    for sid in sku_ids:
        meta = sku_meta[sid]
        st = sku_stats[sid]
        init_u = initial_atp[sid]
        rem_u = remaining_atp[sid]
        back_u = st['backorderUnits']
        risk = 'HIGH' if (rem_u == 0 and back_u > 0) else ('MEDIUM' if (init_u > 0 and rem_u <= init_u * 0.2) else 'LOW')
        sku_risks.append({
            'skuId': sid,
            'skuCode': meta['skuCode'],
            'skuName': meta['skuName'],
            'unit': meta['unit'],
            'initialAtp': stock.quantity(init_u),
            'demandedQty': stock.quantity(st['demandedUnits']),
            'allocatedQty': stock.quantity(st['allocatedUnits']),
            'remainingAtp': stock.quantity(rem_u),
            'backorderQty': stock.quantity(back_u),
            'failedOrders': st['failedOrders'],
            'raceContests': st['raceContests'],
            'stockoutRisk': risk,
            'recommendedPreSaleRestock': stock.quantity(back_u),
        })

    sku_risks.sort(key=lambda r: (0 if r['stockoutRisk'] == 'HIGH' else 1 if r['stockoutRisk'] == 'MEDIUM' else 2, -Decimal(r['backorderQty'])))

    return {
        'warehouseId': warehouse.pk,
        'dryRun': True,
        'incomingWebhookEvents': len(events),
        'uniqueOrders': unique_processed,
        'duplicateWebhooksBlocked': duplicate_blocked,
        'allocatedOrders': allocated_orders,
        'backorderOrders': backorder_orders,
        'backlogRatePercent': backlog_rate,
        'allocationRaceEvents': race_contests,
        'oversellCount': oversell_count,
        'deadlockCount': 0,
        'elapsedMs': elapsed_ms,
        'p95LockMs': round(_percentile(latencies_ms, 95), 3),
        'channelBreakdown': channel_counts,
        'skuRisks': sku_risks,
    }
