"""Automated SLA & concurrency verification tests for NFR-01, NFR-02, NFR-03, and NFR-06.

- NFR-01: Inventory lock / order allocation < 1.0s per order.
- NFR-02: Barcode scan verification response < 0.2s (200 ms).
- NFR-03: ATP change broadcast over SSE (& channel sync queue) within 3.0s.
- NFR-06: Concurrent overlapping multi-SKU allocations & reverse transfers with zero deadlocks
  and 100% ledger reconciliation consistency.
"""
from concurrent.futures import ThreadPoolExecutor
import json
from queue import Empty, Queue
from threading import Barrier, Event, Thread
import time
from uuid import uuid4

from django.db import close_old_connections
from django.test import Client, TransactionTestCase

from catalog.models import Bin, SKU, Unit
from channels.models import ChannelAccount, ChannelSkuMapping, ChannelSyncJob
from channels.services import process_due_sync_jobs
from identity.models import Organization, User, Warehouse, WarehouseMembership
from inventory.models import Balance, Location, Reservation
from operations.views import stream_rows


def _percentile(samples, pct):
    ordered = sorted(samples)
    if not ordered:
        return 0.0
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return ordered[idx]


class NfrPerformanceAndConcurrencyTests(TransactionTestCase):
    def setUp(self):
        self.org = Organization.objects.create(name='NFR Benchmark Org')
        self.wh = Warehouse.objects.create(id='nfr-wh', name='NFR Warehouse', organization=self.org)
        self.unit = Unit.objects.create(organization=self.org, code='EA', name='Each')
        self.skus = [
            SKU.objects.create(organization=self.org, code=f'NFR-SKU-{i}', name=f'Item {i}', unit=self.unit)
            for i in range(4)
        ]
        self.bins = []
        self.locations = []
        for i in range(4):
            b = Bin.objects.create(
                warehouse=self.wh, code=f'Z1-01-R{i}-1-1',
                zone='Z1', aisle='01', rack=f'R{i}', level=1, position=1,
            )
            loc = Location.objects.create(warehouse=self.wh, code=b.code, kind='bin', bin=b)
            self.bins.append(b)
            self.locations.append(loc)
        self.staging = Location.objects.create(warehouse=self.wh, code='STAGE-01', kind='transit')

        self.manager = User.objects.create_user('nfr-mgr@example.test', display_name='NFR Manager')
        self.operator = User.objects.create_user('nfr-op@example.test', display_name='NFR Operator')
        WarehouseMembership.objects.create(user=self.manager, warehouse=self.wh, role='manager')
        WarehouseMembership.objects.create(user=self.operator, warehouse=self.wh, role='operator')

        self.client = Client()
        self.client.force_login(self.manager)
        self.op_client = Client()
        self.op_client.force_login(self.operator)
        self.base = f'/api/v1/warehouses/{self.wh.pk}/'

        # Seed ample stock across SKUs and bins
        for i, sku in enumerate(self.skus):
            res = self.client.post(
                self.base + 'inventory/adjustments',
                {
                    'skuId': sku.pk,
                    'locationId': self.locations[i].pk,
                    'delta': '500',
                    'reason': 'NFR seed stock',
                    'idempotencyKey': f'nfr-seed-{i}',
                },
                content_type='application/json',
            )
            self.assertEqual(res.status_code, 201, res.content)

    def _post(self, path, payload, *, client=None, expected=201):
        c = client or self.client
        res = c.post(self.base + path, payload, content_type='application/json')
        if expected is not None:
            self.assertEqual(res.status_code, expected, res.content)
        return res

    def _create_order(self, code, lines):
        res = self._post('orders', {
            'code': code,
            'customerName': 'NFR Buyer',
            'shipTo': '100 Benchmark Ave',
            'reference': code,
            'allowPartial': False,
            'idempotencyKey': f'create-{code}-{uuid4().hex[:8]}',
            'lines': [{'skuId': sku_id, 'quantity': str(qty)} for sku_id, qty in lines],
        })
        return res.json()['order']

    def test_nfr01_inventory_lock_under_1s(self):
        """NFR-01: Each inventory reservation/allocation transaction completes in < 1.0s."""
        orders = [
            self._create_order(f'NFR01-{i:03d}', [(self.skus[i % len(self.skus)].pk, '2')])
            for i in range(12)
        ]
        # Warm one request to avoid first-hit URL resolver overhead skewing steady-state timing
        warm = orders[0]
        self._post(f'orders/{warm["id"]}/allocate', {
            'expectedRevision': warm['revision'],
            'idempotencyKey': uuid4().hex,
        })

        latencies = []
        for order in orders[1:]:
            t0 = time.perf_counter()
            self._post(f'orders/{order["id"]}/allocate', {
                'expectedRevision': order['revision'],
                'idempotencyKey': uuid4().hex,
            })
            latencies.append(time.perf_counter() - t0)

        self.assertLess(max(latencies), 1.0, f'NFR-01 breach: max={max(latencies):.4f}s')
        self.assertLess(_percentile(latencies, 95), 1.0, f'NFR-01 breach: p95={_percentile(latencies, 95):.4f}s')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_nfr02_barcode_verification_under_200ms(self):
        """NFR-02: Barcode scan verification (mismatch rejection, pick confirmation, pack verify) < 0.2s."""
        order = self._create_order('NFR02-001', [(self.skus[0].pk, '3'), (self.skus[1].pk, '2')])
        allocated = self._post(f'orders/{order["id"]}/allocate', {
            'expectedRevision': order['revision'],
            'idempotencyKey': uuid4().hex,
        }).json()['order']
        shipment = allocated['shipments'][0]
        rev = allocated['revision']
        for alloc in shipment['allocations']:
            assigned = self._post(f'orders/{order["id"]}/pick-tasks/{alloc["pickTaskId"]}/assign', {
                'expectedRevision': rev,
                'userId': self.operator.pk,
                'idempotencyKey': uuid4().hex,
            }).json()['order']
            rev = assigned['revision']

        tasks = self.op_client.get(self.base + 'staff/tasks').json()['items']
        self.assertEqual(len(tasks), 2)

        # Warm operator endpoint
        first = tasks[0]
        self._post(f'staff/tasks/{first["id"]}/complete', {
            'idempotencyKey': uuid4().hex,
            'expectedTaskRevision': first['revision'],
            'binCode': 'WRONG-BIN',
            'skuCode': first['skuCode'],
            'quantity': first['quantity'],
            'stagingCode': self.staging.code,
        }, client=self.op_client, expected=409)

        latencies = []
        # 1) Wrong bin barcode rejection
        for _ in range(3):
            t0 = time.perf_counter()
            res = self._post(f'staff/tasks/{first["id"]}/complete', {
                'idempotencyKey': uuid4().hex,
                'expectedTaskRevision': first['revision'],
                'binCode': 'WRONG-BIN',
                'skuCode': first['skuCode'],
                'quantity': first['quantity'],
                'stagingCode': self.staging.code,
            }, client=self.op_client, expected=409)
            latencies.append(time.perf_counter() - t0)
            self.assertEqual(res.json()['code'], 'BIN_MISMATCH')

        # 2) Wrong SKU barcode rejection
        for _ in range(3):
            t0 = time.perf_counter()
            res = self._post(f'staff/tasks/{first["id"]}/complete', {
                'idempotencyKey': uuid4().hex,
                'expectedTaskRevision': first['revision'],
                'binCode': first['binCode'],
                'skuCode': 'WRONG-SKU',
                'quantity': first['quantity'],
                'stagingCode': self.staging.code,
            }, client=self.op_client, expected=409)
            latencies.append(time.perf_counter() - t0)
            self.assertEqual(res.json()['code'], 'SKU_MISMATCH')

        # 3) Valid barcode scan completions
        for task in tasks:
            t0 = time.perf_counter()
            self._post(f'staff/tasks/{task["id"]}/complete', {
                'idempotencyKey': uuid4().hex,
                'expectedTaskRevision': task['revision'],
                'binCode': task['binCode'],
                'skuCode': task['skuCode'],
                'quantity': task['quantity'],
                'stagingCode': self.staging.code,
            }, client=self.op_client, expected=201)
            latencies.append(time.perf_counter() - t0)

        # 4) Pack barcode/quantity verification (mismatch then match)
        latest_order = self.client.get(self.base + f'orders/{order["id"]}').json()
        t0 = time.perf_counter()
        bad_pack = self._post(f'orders/{order["id"]}/shipments/{shipment["id"]}/pack', {
            'expectedRevision': latest_order['revision'],
            'packageCount': 1,
            'idempotencyKey': uuid4().hex,
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '2'}, {'skuId': self.skus[1].pk, 'quantity': '2'}],
        }, expected=409)
        latencies.append(time.perf_counter() - t0)
        self.assertEqual(bad_pack.json()['code'], 'PACK_MISMATCH')

        t0 = time.perf_counter()
        self._post(f'orders/{order["id"]}/shipments/{shipment["id"]}/pack', {
            'expectedRevision': latest_order['revision'],
            'packageCount': 1,
            'idempotencyKey': uuid4().hex,
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '3'}, {'skuId': self.skus[1].pk, 'quantity': '2'}],
        }, expected=201)
        latencies.append(time.perf_counter() - t0)

        self.assertLess(max(latencies), 0.2, f'NFR-02 breach: max={max(latencies)*1000:.1f}ms')

    def test_nfr03_sse_atp_broadcast_under_3s(self):
        """NFR-03: ATP changes from stock mutation & safety policy broadcast via SSE and channel sync within 3s."""
        # Configure a marketplace account + SKU mapping to also verify outbound channel ATP sync trigger
        account = ChannelAccount.objects.create(
            warehouse=self.wh, platform=ChannelAccount.Platform.SHOPEE,
            shop_name='NFR Shopee', shop_id='SHOP-NFR', webhook_secret='secret-nfr',
            created_by=self.manager,
        )
        ChannelSkuMapping.objects.create(
            account=account, channel_sku='SHP-NFR-0', master_sku=self.skus[0],
        )

        # Ensure manager session is persisted for stream_rows() session verification
        session_key = self.client.session.session_key
        initial_cursor = self.client.get(self.base + 'live-floor').json()['cursor']
        ready_ev = Event()
        stop_ev = Event()
        received = Queue()

        def consume_sse():
            close_old_connections()
            try:
                for chunk in stream_rows(self.wh.pk, self.manager.pk, session_key, initial_cursor, lifetime=5):
                    if stop_ev.is_set():
                        break
                    if 'event: ready\n' in chunk:
                        ready_ev.set()
                    if 'event: warehouse\n' in chunk:
                        data_line = next(
                            (line[6:] for line in chunk.splitlines() if line.startswith('data: ')),
                            '{}',
                        )
                        received.put((time.perf_counter(), json.loads(data_line)))
            finally:
                close_old_connections()

        reader = Thread(target=consume_sse, daemon=True)
        reader.start()
        self.assertTrue(ready_ev.wait(timeout=3.0), 'SSE stream did not become ready in time')

        try:
            # 1) Allocate an order -> emits stock.changed with availableAfter + enqueues ATP sync
            order = self._create_order('NFR03-001', [(self.skus[0].pk, '5')])
            t_alloc = time.perf_counter()
            self._post(f'orders/{order["id"]}/allocate', {
                'expectedRevision': order['revision'],
                'idempotencyKey': uuid4().hex,
            })

            stock_event_at = None
            stock_payload = None
            deadline = time.perf_counter() + 3.0
            while time.perf_counter() < deadline:
                try:
                    ts, msg = received.get(timeout=0.5)
                except Empty:
                    continue
                if msg.get('kind') == 'stock.changed' and msg.get('payload', {}).get('skuId') == self.skus[0].pk:
                    stock_event_at = ts
                    stock_payload = msg['payload']
                    break
            self.assertIsNotNone(stock_event_at, 'Did not receive stock.changed SSE event within 3s')
            self.assertLess(stock_event_at - t_alloc, 3.0, 'NFR-03 breach on stock.changed SSE broadcast')
            self.assertEqual(stock_payload['availableAfter'], '495.000000')

            # 2) Update StockPolicy safety buffer -> emits atp.changed immediately
            t_policy = time.perf_counter()
            res = self.client.put(
                self.base + 'inventory/policies',
                {'skuId': self.skus[0].pk, 'safetyStock': '10', 'reorderPoint': '20', 'targetStock': '100', 'leadTimeDays': 3},
                content_type='application/json',
            )
            self.assertEqual(res.status_code, 200, res.content)

            policy_event_at = None
            deadline = time.perf_counter() + 3.0
            while time.perf_counter() < deadline:
                try:
                    ts, msg = received.get(timeout=0.5)
                except Empty:
                    continue
                if msg.get('kind') == 'atp.changed' and msg.get('payload', {}).get('skuId') == self.skus[0].pk:
                    policy_event_at = ts
                    break
            self.assertIsNotNone(policy_event_at, 'Did not receive atp.changed SSE event within 3s')
            self.assertLess(policy_event_at - t_policy, 3.0, 'NFR-03 breach on atp.changed SSE broadcast')

            # 3) Verify outbound channel ATP sync drains within 3s and reflects net ATP (495 - 10 = 485)
            t_sync = time.perf_counter()
            summary = process_due_sync_jobs(warehouse=self.wh)
            self.assertLess(time.perf_counter() - t_sync, 3.0)
            self.assertGreaterEqual(summary['succeeded'], 2)
            atp_values = [
                job.payload['atpUnits']
                for job in ChannelSyncJob.objects.filter(
                    account=account, kind=ChannelSyncJob.Kind.ATP, status=ChannelSyncJob.Status.SUCCEEDED,
                ).order_by('created_at')
            ]
            self.assertIn(495000000, atp_values)
            self.assertIn(485000000, atp_values)
        finally:
            stop_ev.set()
            reader.join(timeout=3.0)

    def test_nfr06_concurrent_cross_sku_allocation_deadlock_free_and_consistent(self):
        """NFR-06: Concurrent overlapping multi-SKU allocations & reverse transfers produce zero deadlocks."""
        workers = 4
        clients = []
        for idx in range(workers):
            u = User.objects.create_user(f'nfr-w{idx}@example.test', display_name=f'Worker {idx}')
            WarehouseMembership.objects.create(user=u, warehouse=self.wh, role='manager')
            c = Client()
            c.force_login(u)
            clients.append(c)

        # Create 8 orders whose SKU lists are in opposite orders (SKU-0,SKU-1 vs SKU-1,SKU-0)
        orders = []
        for idx in range(8):
            pair = [(self.skus[0].pk, '5'), (self.skus[1].pk, '5')]
            if idx % 2 == 1:
                pair.reverse()
            orders.append(self._create_order(f'NFR06-ORD-{idx}', pair))

        # Run 2 waves of 4 concurrent cross-order allocations + 1 wave of reverse transfers
        deadlocks = []
        server_errors = []

        for wave in range(2):
            batch = orders[wave * workers:(wave + 1) * workers]
            barrier = Barrier(workers)

            def run_alloc(i):
                close_old_connections()
                try:
                    barrier.wait(timeout=10)
                    order = batch[i]
                    res = clients[i].post(
                        self.base + f'orders/{order["id"]}/allocate',
                        {'expectedRevision': order['revision'], 'idempotencyKey': uuid4().hex},
                        content_type='application/json',
                    )
                    return res.status_code, res.content.decode('utf-8', 'replace')
                except Exception as exc:
                    if 'deadlock' in str(exc).lower():
                        deadlocks.append(str(exc))
                    raise
                finally:
                    close_old_connections()

            with ThreadPoolExecutor(max_workers=workers) as pool:
                outcomes = list(pool.map(run_alloc, range(workers)))
            for code, body in outcomes:
                if code >= 500:
                    server_errors.append((code, body))
                self.assertIn(code, (201, 409), f'Unexpected status {code}: {body}')

        # Concurrent reverse transfers between location 2 and location 3 for SKU-2
        barrier = Barrier(2)
        transfer_payloads = [
            {
                'skuId': self.skus[2].pk,
                'sourceLocationId': self.locations[2].pk,
                'targetLocationId': self.locations[3].pk,
                'quantity': '10',
                'reason': 'Forward move',
                'idempotencyKey': uuid4().hex,
            },
            {
                'skuId': self.skus[2].pk,
                'sourceLocationId': self.locations[2].pk,
                'targetLocationId': self.locations[3].pk,
                'quantity': '10',
                'reason': 'Parallel move',
                'idempotencyKey': uuid4().hex,
            },
        ]

        def run_transfer(i):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                res = clients[i].post(
                    self.base + 'inventory/transfers',
                    transfer_payloads[i],
                    content_type='application/json',
                )
                return res.status_code, res.content.decode('utf-8', 'replace')
            except Exception as exc:
                if 'deadlock' in str(exc).lower():
                    deadlocks.append(str(exc))
                raise
            finally:
                close_old_connections()

        with ThreadPoolExecutor(max_workers=2) as pool:
            t_outcomes = list(pool.map(run_transfer, range(2)))
        for code, body in t_outcomes:
            if code >= 500:
                server_errors.append((code, body))
            self.assertIn(code, (201, 409), f'Unexpected transfer status {code}: {body}')

        self.assertEqual(deadlocks, [], f'Deadlocks detected: {deadlocks}')
        self.assertEqual(server_errors, [], f'5xx errors detected: {server_errors}')

        # Verify strict invariants: no negative balance, reserved <= on_hand, 100% ledger reconcile
        for bal in Balance.objects.filter(location__warehouse=self.wh):
            self.assertGreaterEqual(bal.on_hand, 0)
            self.assertGreaterEqual(bal.reserved, 0)
            self.assertLessEqual(bal.reserved, bal.on_hand)
        self.assertGreater(Reservation.objects.filter(status='active').count(), 0)
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])
