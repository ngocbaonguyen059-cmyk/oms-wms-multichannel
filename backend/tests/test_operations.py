from datetime import timedelta
from uuid import uuid4

from django.test import Client, TestCase
from django.utils import timezone

from catalog.models import Bin
from inventory.models import Location
from operations.metrics import ErrorRateTracker, tracker
from tests.test_orders import fixtures


class OperationsTests(TestCase):
    def setUp(self):
        fixtures(self)
        tracker.reset()
        self.receiving = Location.objects.create(warehouse=self.wh, code='RCV-01', kind='receiving')
        self.op_client = Client()
        self.op_client.force_login(self.operator)
        self.viewer_client = Client()
        self.viewer_client.force_login(self.viewer)

    def post(self, path, data, status=201, client=None):
        res = (client or self.client).post(self.base + path, data, content_type='application/json')
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def seed_stock(self, amount='20', sku=0, location=0):
        return self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex,
            'skuId': self.skus[sku].pk,
            'locationId': self.locations[location].pk,
            'delta': amount,
            'reason': 'Seed stock',
        })

    def create_and_allocate(self, code, qty='5', priority='standard', sla=None, assign_to_op=True):
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex,
            'code': code,
            'customerName': 'Customer',
            'shipTo': '100 Main St, HCMC',
            'priority': priority,
            **({'slaDeadline': sla.isoformat()} if sla else {}),
            'lines': [{'skuId': self.skus[0].pk, 'quantity': qty}],
        })['order']
        alloc = self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex,
            'expectedRevision': order['revision'],
        })['order']
        task_id = alloc['shipments'][0]['allocations'][0]['pickTaskId']
        if assign_to_op:
            alloc = self.post(f'orders/{order["id"]}/pick-tasks/{task_id}/assign', {
                'idempotencyKey': uuid4().hex,
                'expectedRevision': alloc['revision'],
                'userId': self.operator.pk,
            })['order']
        return alloc, task_id

    def test_staff_task_completion_validation_replay_and_live_floor(self):
        self.seed_stock('10', sku=0, location=0)
        order, task_id = self.create_and_allocate('SO-STAFF-1', '4')

        op_tasks = self.op_client.get(self.base + 'staff/tasks').json()
        self.assertEqual(op_tasks['total'], 1)
        task = op_tasks['items'][0]
        self.assertEqual(task['id'], task_id)

        # Wrong bin rejected with 409
        bad = self.post(f'staff/tasks/{task_id}/complete', {
            'idempotencyKey': uuid4().hex,
            'expectedTaskRevision': task['revision'],
            'binCode': 'WRONG-BIN',
            'skuCode': task['skuCode'],
            'quantity': '4',
            'stagingCode': self.staging.code,
        }, status=409, client=self.op_client)
        self.assertEqual(bad['code'], 'BIN_MISMATCH')

        # Valid completion & idempotent replay
        idem = uuid4().hex
        payload = {
            'idempotencyKey': idem,
            'expectedTaskRevision': task['revision'],
            'binCode': task['binCode'],
            'skuCode': task['skuCode'],
            'quantity': '4',
            'stagingCode': self.staging.code,
        }
        first = self.post(f'staff/tasks/{task_id}/complete', payload, status=201, client=self.op_client)
        self.assertFalse(first['replayed'])
        again = self.post(f'staff/tasks/{task_id}/complete', payload, status=200, client=self.op_client)
        self.assertTrue(again['replayed'])

        floor = self.client.get(self.base + 'live-floor').json()
        bin0 = next(b for b in floor['bins'] if b['code'] == 'A-0')
        self.assertEqual(bin0['state'], 'occupied')
        self.assertEqual(bin0['stock'][0]['onHand'], '6.000000')

        reconcile = self.client.get(self.base + 'inventory/reconcile').json()
        self.assertTrue(reconcile['consistent'])

    def test_priority_sla_and_serpentine_route_ordering(self):
        # Add aisle 2 bins to verify serpentine walk order
        b2_1 = Bin.objects.create(warehouse=self.wh, code='A2-1', zone='A', aisle='2', rack='R1', level=1, position=1)
        b2_2 = Bin.objects.create(warehouse=self.wh, code='A2-2', zone='A', aisle='2', rack='R1', level=1, position=2)
        loc2_1 = Location.objects.create(warehouse=self.wh, code='A2-1', kind='bin', bin=b2_1)
        loc2_2 = Location.objects.create(warehouse=self.wh, code='A2-2', kind='bin', bin=b2_2)
        self.post('inventory/adjustments', {'idempotencyKey': uuid4().hex, 'skuId': self.skus[0].pk, 'locationId': loc2_1.pk, 'delta': '5', 'reason': 'Seed'})
        self.post('inventory/adjustments', {'idempotencyKey': uuid4().hex, 'skuId': self.skus[0].pk, 'locationId': loc2_2.pk, 'delta': '5', 'reason': 'Seed'})

        self.create_and_allocate('SO-STD-1', '5', priority='standard')
        self.create_and_allocate('SO-EXP-1', '5', priority='express', sla=timezone.now() + timedelta(hours=1))

        tasks = self.op_client.get(self.base + 'staff/tasks').json()['items']
        self.assertEqual(tasks[0]['orderCode'], 'SO-EXP-1')
        self.assertEqual(tasks[0]['priority'], 'express')
        self.assertEqual(tasks[1]['orderCode'], 'SO-STD-1')

    def test_batch_picking_groups_and_completes_multiple_orders(self):
        self.seed_stock('15', sku=0, location=0)
        _, t1 = self.create_and_allocate('SO-BATCH-1', '3')
        _, t2 = self.create_and_allocate('SO-BATCH-2', '4')

        waves = self.op_client.get(self.base + 'staff/batch-picks').json()
        self.assertEqual(waves['total'], 1)
        wave = waves['items'][0]
        self.assertEqual(wave['taskCount'], 2)
        self.assertEqual(wave['totalQuantity'], '7.000000')

        payload = {
            'idempotencyKey': uuid4().hex,
            'binCode': wave['binCode'],
            'skuCode': wave['skuCode'],
            'quantity': '7',
            'stagingCode': self.staging.code,
            'taskIds': [t1, t2],
        }
        res = self.post('staff/batch-picks/complete', payload, status=201, client=self.op_client)
        self.assertEqual(res['completedCount'], 2)
        self.assertFalse(res['replayed'])
        replay = self.post('staff/batch-picks/complete', payload, status=200, client=self.op_client)
        self.assertTrue(replay['replayed'])
        self.assertEqual(self.op_client.get(self.base + 'staff/tasks').json()['total'], 0)

    def test_staff_putaway_scan_moves_receiving_to_bin(self):
        receipt = self.post('inventory/receipts', {
            'code': 'GRN-PUT-1',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '8'}],
        })
        self.post(f'inventory/receipts/{receipt["id"]}/post', {
            'idempotencyKey': uuid4().hex,
            'locationId': self.receiving.pk,
        })
        pending = self.op_client.get(self.base + 'staff/putaway').json()
        self.assertEqual(len(pending['items']), 1)
        self.assertEqual(pending['items'][0]['quantity'], '8.000000')

        put = self.post('staff/putaway', {
            'idempotencyKey': uuid4().hex,
            'receivingCode': 'RCV-01',
            'skuCode': self.skus[0].code,
            'binCode': 'A-0',
            'quantity': '8',
        }, status=201, client=self.op_client)
        self.assertEqual(put['binCode'], 'A-0')
        self.assertEqual(len(self.op_client.get(self.base + 'staff/putaway').json()['items']), 0)

    def test_observability_error_rate_tracker_and_metrics_endpoint(self):
        local = ErrorRateTracker(window_seconds=300, threshold_percent=1.0, min_requests=10, alert_cooldown_seconds=60)
        for i in range(9):
            snap = local.record(200, now=1000 + i)
            self.assertFalse(snap['alerting'])
        snap = local.record(500, now=1010)
        self.assertEqual(snap['totalRequests'], 10)
        self.assertEqual(snap['serverErrors'], 1)
        self.assertEqual(snap['errorRatePercent'], 10.0)
        self.assertTrue(snap['alerting'])

        # After 5 minutes (300s), old events expire
        later = local.snapshot(now=1350)
        self.assertEqual(later['totalRequests'], 0)
        self.assertFalse(later['alerting'])

        # Endpoint requires manager/admin access
        self.assertEqual(self.viewer_client.get('/api/v1/operations/metrics').status_code, 403)
        self.assertEqual(self.op_client.get('/api/v1/operations/metrics').status_code, 403)
        ok = self.client.get('/api/v1/operations/metrics')
        self.assertEqual(ok.status_code, 200)
        self.assertIn('errorRatePercent', ok.json())

    def test_staff_single_employee_4_step_flow_and_isolation(self):
        from identity.models import User, WarehouseMembership
        self.seed_stock('20')
        op2 = User.objects.create_user(email='op2@test.local', password='Password123!', display_name='Operator 2')
        WarehouseMembership.objects.create(user=op2, warehouse=self.wh, role='operator', is_active=True)
        op2_client = Client()
        op2_client.force_login(op2)

        # Allocate 2 orders -> auto-assigned round-robin to op1 and op2 (whole order per employee)
        o1, t1 = self.create_and_allocate('ORD-FLOW-1', qty='3', assign_to_op=False)
        o2, t2 = self.create_and_allocate('ORD-FLOW-2', qty='2', assign_to_op=False)

        op1_orders = self.op_client.get(self.base + 'staff/orders').json()['items']
        op2_orders = op2_client.get(self.base + 'staff/orders').json()['items']
        self.assertEqual(len(op1_orders), 1)
        self.assertEqual(len(op2_orders), 1)
        self.assertNotEqual(op1_orders[0]['id'], op2_orders[0]['id'])

        mine = op1_orders[0]
        theirs = op2_orders[0]
        my_task = mine['tasks'][0]

        # Operator 2 cannot pack/label/dispatch Operator 1's order
        self.post(f'staff/orders/{mine["id"]}/pack', {'packageCount': 1}, status=403, client=op2_client)

        # Step 1: Pick (Operator 1)
        self.post(f'staff/tasks/{my_task["id"]}/complete', {
            'idempotencyKey': uuid4().hex,
            'expectedTaskRevision': my_task['revision'],
            'binCode': my_task['binCode'],
            'skuCode': my_task['skuCode'],
            'stagingCode': self.staging.code,
            'quantity': my_task['quantity'],
        }, status=201, client=self.op_client)

        # Label cannot print before pack
        self.post(f'staff/orders/{mine["id"]}/label', {}, status=409, client=self.op_client)

        # Step 2: Pack
        packed = self.post(f'staff/orders/{mine["id"]}/pack', {'packageCount': 2}, status=201, client=self.op_client)
        self.assertEqual(packed['status'], 'packed')
        self.assertEqual(packed['packageCount'], 2)

        # Dispatch blocked before label printed
        self.post(f'staff/orders/{mine["id"]}/dispatch', {}, status=409, client=self.op_client)

        # Step 3: Print Label (first call creates tracking; second call reprints)
        lbl = self.post(f'staff/orders/{mine["id"]}/label', {}, status=201, client=self.op_client)
        self.assertTrue(lbl['trackingReference'])
        self.assertFalse(lbl['reprint'])
        reprint = self.post(f'staff/orders/{mine["id"]}/label', {}, status=200, client=self.op_client)
        self.assertTrue(reprint['reprint'])
        self.assertEqual(reprint['trackingReference'], lbl['trackingReference'])

        # Operator 2 still blocked from printing/dispatching Operator 1's order
        self.post(f'staff/orders/{mine["id"]}/label', {}, status=403, client=op2_client)
        self.post(f'staff/orders/{mine["id"]}/dispatch', {}, status=403, client=op2_client)

        # Wrong scanned tracking rejected
        self.post(f'staff/orders/{mine["id"]}/dispatch', {'scannedTracking': 'WRONG-999'}, status=409, client=self.op_client)

        # Step 4: Dispatch (succeeds & creates immutable DispatchDocument)
        disp = self.post(f'staff/orders/{mine["id"]}/dispatch', {'scannedTracking': lbl['trackingReference']}, status=201, client=self.op_client)
        self.assertEqual(disp['status'], 'dispatched')
        self.assertTrue(disp['documentId'])
        # Confirm Operator 2 still only sees their own order
        self.assertEqual([o['id'] for o in op2_client.get(self.base + 'staff/orders').json()['items']], [theirs['id']])

    def test_demo_reset_endpoint_permissions_and_clean_zero_state(self):
        from inventory.models import Balance, LedgerEntry
        from orders.models import Order

        self.seed_stock('15', sku=0, location=0)
        self.create_and_allocate('SO-RESET-1', '5')
        self.assertGreater(Order.objects.count(), 0)
        self.assertGreater(Balance.objects.count(), 0)
        self.assertGreater(LedgerEntry.objects.count(), 0)

        # Operator and viewer cannot call demo-reset
        self.assertEqual(
            self.op_client.post('/api/v1/operations/demo-reset', {'resetMockChannels': False}, content_type='application/json').status_code,
            403,
        )
        self.assertEqual(
            self.viewer_client.post('/api/v1/operations/demo-reset', {'resetMockChannels': False}, content_type='application/json').status_code,
            403,
        )

        # Manager resets cleanly to 0 while keeping master SKUs and locations
        res = self.client.post(
            '/api/v1/operations/demo-reset',
            {'seedOpeningStock': False, 'resetMockChannels': False},
            content_type='application/json',
        )
        self.assertEqual(res.status_code, 200, res.content)
        payload = res.json()
        self.assertTrue(payload['ok'])
        self.assertFalse(payload['seedOpeningStock'])
        self.assertEqual(Order.objects.count(), 0)
        self.assertEqual(Balance.objects.count(), 0)
        self.assertEqual(LedgerEntry.objects.count(), 0)
        self.assertGreater(payload['activeSkus'], 0)
