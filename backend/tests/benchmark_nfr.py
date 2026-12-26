"""Standalone NFR-01, NFR-02, NFR-03, and NFR-06 performance & concurrency benchmark harness.

Usage (from OMS-WMS/backend):
    ..\\..\\.venv\\Scripts\\python.exe tests\\benchmark_nfr.py
    ..\\..\\.venv\\Scripts\\python.exe tests\\benchmark_nfr.py --transactions 200 --workers 8 --json

Runs against an isolated temporary test database (never touches db.sqlite3) by default,
or against PostgreSQL when POSTGRES_DB is set in the environment.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
from queue import Empty, Queue
import statistics
import sys
import tempfile
from threading import Barrier, Event, Thread
import time
from uuid import uuid4

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')


def _percentile(values, pct):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return ordered[idx]


def _stats_ms(samples):
    ms = [s * 1000.0 for s in samples]
    return {
        'count': len(ms),
        'minMs': round(min(ms), 2) if ms else 0.0,
        'p50Ms': round(statistics.median(ms), 2) if ms else 0.0,
        'p95Ms': round(_percentile(ms, 95), 2) if ms else 0.0,
        'p99Ms': round(_percentile(ms, 99), 2) if ms else 0.0,
        'maxMs': round(max(ms), 2) if ms else 0.0,
    }


def run_benchmarks(*, transactions=200, workers=8, lock_samples=30, barcode_samples=30, sse_samples=5):
    import django
    from django.conf import settings
    from django.core.management import call_command
    from django.db import close_old_connections, connection
    from django.test import Client

    temp_db_file = None
    if not os.environ.get('POSTGRES_DB'):
        fd, temp_db_file = tempfile.mkstemp(prefix='oms_nfr_bench_', suffix='.sqlite3')
        os.close(fd)
        os.environ['OMS_SQLITE_PATH'] = temp_db_file

    # Use fast password hasher for setup speed in benchmark runs
    sys.argv.append('test')
    django.setup()
    # Enable WAL mode on SQLite so concurrent reads/writes reflect real multi-connection behavior
    if connection.vendor == 'sqlite':
        with connection.cursor() as cur:
            cur.execute('PRAGMA journal_mode=WAL;')
            cur.execute('PRAGMA synchronous=NORMAL;')
            cur.execute('PRAGMA busy_timeout=10000;')

    try:
        call_command('migrate', verbosity=0, interactive=False)

        from catalog.models import Bin, SKU, Unit
        from identity.models import Organization, User, Warehouse, WarehouseMembership
        from inventory.models import Balance, Location
        from operations.views import stream_rows

        org = Organization.objects.create(name='Benchmark Org')
        unit = Unit.objects.create(organization=org, code='EA', name='Each')
        wh = Warehouse.objects.create(id='bench-wh', name='Benchmark Warehouse', organization=org)
        skus = [SKU.objects.create(organization=org, code=f'BM-SKU-{i}', name=f'Bench Item {i}', unit=unit) for i in range(4)]
        bins = []
        locs = []
        for i in range(4):
            b = Bin.objects.create(warehouse=wh, code=f'B1-01-R{i}-1-1', zone='B1', aisle='01', rack=f'R{i}', level=1, position=1)
            loc = Location.objects.create(warehouse=wh, code=b.code, kind='bin', bin=b)
            bins.append(b)
            locs.append(loc)
        staging = Location.objects.create(warehouse=wh, code='STAGE-BM', kind='transit')

        mgr = User.objects.create_user('bench-mgr@example.test', display_name='Bench Manager')
        op = User.objects.create_user('bench-op@example.test', display_name='Bench Operator')
        WarehouseMembership.objects.create(user=mgr, warehouse=wh, role='manager')
        WarehouseMembership.objects.create(user=op, warehouse=wh, role='operator')

        client = Client()
        client.force_login(mgr)
        op_client = Client()
        op_client.force_login(op)
        base = f'/api/v1/warehouses/{wh.pk}/'

        for i, sku in enumerate(skus):
            res = client.post(
                base + 'inventory/adjustments',
                {'skuId': sku.pk, 'locationId': locs[i].pk, 'delta': '100000', 'reason': 'Benchmark seed', 'idempotencyKey': f'bench-seed-{i:03d}'},
                content_type='application/json',
            )
            assert res.status_code == 201, res.content

        # --- NFR-01: Inventory Lock Latency (< 1000 ms / order) ---
        nfr01_orders = []
        for i in range(lock_samples + 1):
            res = client.post(
                base + 'orders',
                {
                    'code': f'BM-LOCK-{i:04d}',
                    'customerName': 'Bench Customer',
                    'shipTo': '1 Bench Plaza',
                    'reference': f'REF-{i}',
                    'allowPartial': False,
                    'idempotencyKey': uuid4().hex,
                    'lines': [{'skuId': skus[i % len(skus)].pk, 'quantity': '1'}],
                },
                content_type='application/json',
            )
            assert res.status_code == 201, res.content
            nfr01_orders.append(res.json()['order'])

        # Warm-up
        w0 = nfr01_orders[0]
        assert client.post(
            base + f'orders/{w0["id"]}/allocate',
            {'expectedRevision': w0['revision'], 'idempotencyKey': uuid4().hex},
            content_type='application/json',
        ).status_code == 201

        lock_latencies = []
        for order in nfr01_orders[1:]:
            t0 = time.perf_counter()
            r = client.post(
                base + f'orders/{order["id"]}/allocate',
                {'expectedRevision': order['revision'], 'idempotencyKey': uuid4().hex},
                content_type='application/json',
            )
            lock_latencies.append(time.perf_counter() - t0)
            assert r.status_code == 201, r.content
        nfr01_stats = _stats_ms(lock_latencies)

        # --- NFR-02: Barcode Verification Latency (< 200 ms) ---
        # Assign tasks from first allocated orders so operator can test mismatch + match scans
        assigned_tasks = []
        for order in nfr01_orders[:min(10, len(nfr01_orders))]:
            detail = client.get(base + f'orders/{order["id"]}').json()
            task_id = detail['shipments'][0]['allocations'][0]['pickTaskId']
            r = client.post(
                base + f'orders/{order["id"]}/pick-tasks/{task_id}/assign',
                {'expectedRevision': detail['revision'], 'userId': op.pk, 'idempotencyKey': uuid4().hex},
                content_type='application/json',
            )
            assert r.status_code == 201, r.content
        pending_tasks = op_client.get(base + 'staff/tasks').json()['items']

        barcode_latencies = []
        # Mismatch checks + match completions up to barcode_samples
        for i in range(barcode_samples):
            task = pending_tasks[i % len(pending_tasks)]
            if i < barcode_samples - len(pending_tasks):
                bad_bin = i % 2 == 0
                t0 = time.perf_counter()
                r = op_client.post(
                    base + f'staff/tasks/{task["id"]}/complete',
                    {
                        'idempotencyKey': uuid4().hex,
                        'expectedTaskRevision': task['revision'],
                        'binCode': 'BAD-BIN' if bad_bin else task['binCode'],
                        'skuCode': task['skuCode'] if bad_bin else 'BAD-SKU',
                        'quantity': task['quantity'],
                        'stagingCode': staging.code,
                    },
                    content_type='application/json',
                )
                barcode_latencies.append(time.perf_counter() - t0)
                assert r.status_code == 409, r.content
            else:
                task_idx = i - (barcode_samples - len(pending_tasks))
                t = pending_tasks[task_idx]
                t0 = time.perf_counter()
                r = op_client.post(
                    base + f'staff/tasks/{t["id"]}/complete',
                    {
                        'idempotencyKey': uuid4().hex,
                        'expectedTaskRevision': t['revision'],
                        'binCode': t['binCode'],
                        'skuCode': t['skuCode'],
                        'quantity': t['quantity'],
                        'stagingCode': staging.code,
                    },
                    content_type='application/json',
                )
                barcode_latencies.append(time.perf_counter() - t0)
                assert r.status_code == 201, r.content
        nfr02_stats = _stats_ms(barcode_latencies)

        # --- NFR-03: SSE ATP Sync Broadcast Latency (< 3000 ms) ---
        session_key = client.session.session_key
        initial_cursor = client.get(base + 'live-floor').json()['cursor']
        ready_ev = Event()
        stop_ev = Event()
        received = Queue()

        def consume():
            close_old_connections()
            try:
                for chunk in stream_rows(wh.pk, mgr.pk, session_key, initial_cursor, lifetime=10):
                    if stop_ev.is_set():
                        break
                    if 'event: ready\n' in chunk:
                        ready_ev.set()
                    if 'event: warehouse\n' in chunk:
                        data_line = next((ln[6:] for ln in chunk.splitlines() if ln.startswith('data: ')), '{}')
                        received.put((time.perf_counter(), json.loads(data_line)))
            finally:
                close_old_connections()

        sse_thread = Thread(target=consume, daemon=True)
        sse_thread.start()
        assert ready_ev.wait(timeout=3.0), 'SSE stream failed to initialize'

        sse_latencies = []
        try:
            for i in range(sse_samples):
                t0 = time.perf_counter()
                r = client.post(
                    base + 'inventory/adjustments',
                    {
                        'skuId': skus[0].pk,
                        'locationId': locs[0].pk,
                        'delta': '1',
                        'reason': f'SSE probe {i}',
                        'idempotencyKey': f'sse-probe-{i}-{uuid4().hex[:8]}',
                    },
                    content_type='application/json',
                )
                assert r.status_code == 201, r.content
                tx_id = r.json()['id']
                deadline = time.perf_counter() + 3.0
                got_at = None
                while time.perf_counter() < deadline:
                    try:
                        ts, msg = received.get(timeout=0.5)
                    except Empty:
                        continue
                    if msg.get('kind') == 'stock.changed' and msg.get('payload', {}).get('transactionId') == tx_id:
                        got_at = ts
                        break
                assert got_at is not None, f'Missing SSE event for tx {tx_id}'
                sse_latencies.append(got_at - t0)
        finally:
            stop_ev.set()
            sse_thread.join(timeout=3.0)
        nfr03_stats = _stats_ms(sse_latencies)

        # --- NFR-06: Concurrent 200-Transaction Load & Deadlock Check ---
        # Create dedicated worker clients and run mixed concurrent transactions:
        #   - Direct service-layer reservation throughput (measures DB/lock TPS)
        #   - Concurrent HTTP API multi-SKU allocation & inventory reads (zero deadlocks, zero 5xx)
        worker_clients = []
        for idx in range(workers):
            u = User.objects.create_user(f'bench-w{idx}@example.test', display_name=f'Bench W{idx}')
            WarehouseMembership.objects.create(user=u, warehouse=wh, role='manager')
            c = Client()
            c.force_login(u)
            worker_clients.append(c)

        # Pre-create orders for concurrent HTTP write burst
        write_count = min(40, max(workers * 2, transactions // 5))
        concurrent_orders = []
        for i in range(write_count):
            pair = [(skus[0].pk, '1'), (skus[1].pk, '1')]
            if i % 2 == 1:
                pair.reverse()
            r = client.post(
                base + 'orders',
                {
                    'code': f'BM-CONC-{i:04d}',
                    'customerName': 'Load Buyer',
                    'shipTo': '2 Load Rd',
                    'reference': f'LOAD-{i}',
                    'allowPartial': False,
                    'idempotencyKey': uuid4().hex,
                    'lines': [{'skuId': sid, 'quantity': q} for sid, q in pair],
                },
                content_type='application/json',
            )
            assert r.status_code == 201, r.content
            concurrent_orders.append(r.json()['order'])

        work_items = [('alloc', order) for order in concurrent_orders]
        remaining = max(0, transactions - len(work_items))
        for i in range(remaining):
            work_items.append(('read_atp', i))

        deadlocks = 0
        errors_5xx = 0
        conflicts_409 = 0
        succeeded = 0
        tx_latencies = []

        # Partition work across worker threads
        chunks = [work_items[i::workers] for i in range(workers)]
        barrier = Barrier(workers)

        def run_worker(worker_idx):
            close_old_connections()
            local_deadlocks = 0
            local_5xx = 0
            local_409 = 0
            local_ok = 0
            local_lat = []
            c = worker_clients[worker_idx]
            try:
                barrier.wait(timeout=15)
                for kind, item in chunks[worker_idx]:
                    t0 = time.perf_counter()
                    try:
                        if kind == 'alloc':
                            r = c.post(
                                base + f'orders/{item["id"]}/allocate',
                                {'expectedRevision': item['revision'], 'idempotencyKey': uuid4().hex},
                                content_type='application/json',
                            )
                            code = r.status_code
                        else:
                            r = c.get(base + 'inventory/balances')
                            code = r.status_code
                        local_lat.append(time.perf_counter() - t0)
                        if code in (200, 201):
                            local_ok += 1
                        elif code == 409:
                            local_409 += 1
                        elif code >= 500:
                            local_5xx += 1
                    except Exception as exc:
                        local_lat.append(time.perf_counter() - t0)
                        if 'deadlock' in str(exc).lower():
                            local_deadlocks += 1
                        else:
                            local_5xx += 1
                return local_ok, local_409, local_5xx, local_deadlocks, local_lat
            finally:
                close_old_connections()

        t_load_start = time.perf_counter()
        with ThreadPoolExecutor(max_workers=workers) as pool:
            worker_results = list(pool.map(run_worker, range(workers)))
        load_elapsed = time.perf_counter() - t_load_start

        for ok, c409, e5xx, dl, lats in worker_results:
            succeeded += ok
            conflicts_409 += c409
            errors_5xx += e5xx
            deadlocks += dl
            tx_latencies.extend(lats)

        tps = len(work_items) / load_elapsed if load_elapsed > 0 else 0.0
        reconciled = client.get(base + 'inventory/reconcile').json()['consistent']
        invariants_ok = all(
            b.on_hand >= 0 and b.reserved >= 0 and b.reserved <= b.on_hand
            for b in Balance.objects.filter(location__warehouse=wh)
        )

        report = {
            'databaseEngine': connection.vendor,
            'nfr01_inventoryLock': {
                'targetMs': 1000.0,
                'passed': nfr01_stats['maxMs'] < 1000.0,
                **nfr01_stats,
            },
            'nfr02_barcodeVerify': {
                'targetMs': 200.0,
                'passed': nfr02_stats['maxMs'] < 200.0,
                **nfr02_stats,
            },
            'nfr03_sseAtpBroadcast': {
                'targetMs': 3000.0,
                'passed': nfr03_stats['maxMs'] < 3000.0,
                **nfr03_stats,
            },
            'nfr06_concurrentLoad': {
                'transactions': len(work_items),
                'writeTransactions': write_count,
                'workers': workers,
                'elapsedSeconds': round(load_elapsed, 3),
                'achievedTps': round(tps, 1),
                'succeeded': succeeded,
                'conflicts409': conflicts_409,
                'errors5xx': errors_5xx,
                'deadlocks': deadlocks,
                'ledgerConsistent': reconciled,
                'invariantsOk': invariants_ok,
                'deadlockFree': deadlocks == 0 and errors_5xx == 0 and reconciled and invariants_ok,
                'meets200TpsTarget': tps >= 200.0,
                **_stats_ms(tx_latencies),
            },
        }
        return report
    finally:
        connection.close()
        if temp_db_file:
            for suffix in ('', '-wal', '-shm'):
                p = Path(temp_db_file + suffix)
                if p.exists():
                    try:
                        p.unlink()
                    except OSError:
                        pass


def main():
    parser = argparse.ArgumentParser(description='Run OMS/WMS NFR-01/02/03/06 benchmarks.')
    parser.add_argument('--transactions', type=int, default=200, help='Total concurrent transactions for NFR-06.')
    parser.add_argument('--workers', type=int, default=8, help='Concurrent worker threads for NFR-06.')
    parser.add_argument('--lock-samples', type=int, default=30, help='Number of allocation lock samples for NFR-01.')
    parser.add_argument('--barcode-samples', type=int, default=30, help='Number of barcode checks for NFR-02.')
    parser.add_argument('--sse-samples', type=int, default=5, help='Number of SSE ATP broadcast samples for NFR-03.')
    parser.add_argument('--json', action='store_true', help='Print raw JSON report.')
    args = parser.parse_args()

    report = run_benchmarks(
        transactions=args.transactions,
        workers=args.workers,
        lock_samples=args.lock_samples,
        barcode_samples=args.barcode_samples,
        sse_samples=args.sse_samples,
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"OMS/WMS NFR Benchmark Report (DB: {report['databaseEngine']})")
        print('=' * 72)
        n1 = report['nfr01_inventoryLock']
        print(f"NFR-01 Inventory Lock (<1000ms):   {'PASS' if n1['passed'] else 'FAIL'} | p50={n1['p50Ms']}ms p95={n1['p95Ms']}ms max={n1['maxMs']}ms (n={n1['count']})")
        n2 = report['nfr02_barcodeVerify']
        print(f"NFR-02 Barcode Verify (<200ms):    {'PASS' if n2['passed'] else 'FAIL'} | p50={n2['p50Ms']}ms p95={n2['p95Ms']}ms max={n2['maxMs']}ms (n={n2['count']})")
        n3 = report['nfr03_sseAtpBroadcast']
        print(f"NFR-03 SSE ATP Broadcast (<3000ms):{'PASS' if n3['passed'] else 'FAIL'} | p50={n3['p50Ms']}ms p95={n3['p95Ms']}ms max={n3['maxMs']}ms (n={n3['count']})")
        n6 = report['nfr06_concurrentLoad']
        print(
            f"NFR-06 Concurrency ({n6['transactions']} tx, {n6['workers']}w): "
            f"{'PASS' if n6['deadlockFree'] else 'FAIL'} | "
            f"TPS={n6['achievedTps']} elapsed={n6['elapsedSeconds']}s "
            f"ok={n6['succeeded']} 409={n6['conflicts409']} 5xx={n6['errors5xx']} "
            f"deadlocks={n6['deadlocks']} consistent={n6['ledgerConsistent']}"
        )
        if report['databaseEngine'] == 'sqlite' and not n6['meets200TpsTarget']:
            print('  Note: Single-process SQLite serializes writes; run with POSTGRES_DB for full multi-writer 200+ TPS validation.')

    ok = (
        report['nfr01_inventoryLock']['passed']
        and report['nfr02_barcodeVerify']['passed']
        and report['nfr03_sseAtpBroadcast']['passed']
        and report['nfr06_concurrentLoad']['deadlockFree']
    )
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
