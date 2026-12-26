from datetime import timedelta
from uuid import uuid4

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from django.utils import timezone

from catalog.models import Bin, SKU
from inventory.models import Location
from orders.models import Order
from tests.test_orders import fixtures


class OmsEnhancementTests(TestCase):
    def setUp(self):
        fixtures(self)

    def post(self, path, data, status=201):
        res = self.client.post(self.base + path, data, content_type='application/json')
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def put(self, path, data, status=200):
        res = self.client.put(self.base + path, data, content_type='application/json')
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def seed_stock(self, amount='10', sku=0, location=0):
        return self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex,
            'skuId': self.skus[sku].pk,
            'locationId': self.locations[location].pk,
            'delta': amount,
            'reason': 'Seed stock',
        })

    def test_order_csv_import_grouping_replay_and_rollback(self):
        csv_text = (
            'order_code,customer_name,ship_to,sku_code,quantity,priority,allow_partial\n'
            f'SO-CSV-1,Alice,10 Nguyen Hue HCMC,{self.skus[0].code},2,express,true\n'
            f'SO-CSV-1,Alice,10 Nguyen Hue HCMC,{self.skus[1].code},3,express,true\n'
            f'SO-CSV-2,Bob,22 Kim Ma Hanoi,{self.skus[0].code},1,standard,false\n'
        ).encode('utf-8')
        first = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('orders.csv', csv_text, content_type='text/csv')},
        )
        self.assertEqual(first.status_code, 201, first.content)
        body = first.json()
        self.assertEqual(body['importedCount'], 2)
        self.assertEqual(body['replayedCount'], 0)
        so1 = next(o for o in body['orders'] if o['code'] == 'SO-CSV-1')
        self.assertEqual(so1['priority'], 'express')
        self.assertEqual(len(so1['lines']), 2)

        # Uploading the exact same CSV replays cleanly
        again = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('orders.csv', csv_text, content_type='text/csv')},
        )
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json()['replayedCount'], 2)

        # Bad row rolls back entire file
        bad_csv = (
            'order_code,customer_name,ship_to,sku_code,quantity\n'
            f'SO-CSV-3,Carol,Address,{self.skus[0].code},1\n'
            'SO-CSV-4,Dan,Address,UNKNOWN-SKU,1\n'
        ).encode('utf-8')
        bad = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('bad.csv', bad_csv, content_type='text/csv')},
        )
        self.assertEqual(bad.status_code, 400)
        self.assertFalse(Order.objects.filter(warehouse=self.wh, code='SO-CSV-3').exists())

    def test_safety_stock_buffer_atp_and_reorder_alerts(self):
        self.seed_stock('10', sku=0, location=0)
        self.put('inventory/policies', {
            'skuId': self.skus[0].pk,
            'safetyStock': '3',
            'reorderPoint': '8',
            'targetStock': '20',
            'leadTimeDays': 5,
        })

        # ATP = 10 - 3 = 7 <= reorderPoint (8) -> reorder alert with suggestedOrderQty = 20 - 7 = 13
        alerts = self.client.get(self.base + 'inventory/reorder-alerts').json()['items']
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]['availableToIssue'], '7.000000')
        self.assertEqual(alerts[0]['safetyStock'], '3.000000')
        self.assertEqual(alerts[0]['suggestedOrderQty'], '13.000000')

        # Order for 8 exceeds ATP (7) because 3 units are protected by safety buffer
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex,
            'code': 'SO-SAFE-1',
            'customerName': 'Buyer',
            'shipTo': 'Address',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '8'}],
        })['order']
        self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex,
            'expectedRevision': order['revision'],
        }, status=409)

        # Order for 7 succeeds cleanly
        ok_order = self.post('orders', {
            'idempotencyKey': uuid4().hex,
            'code': 'SO-SAFE-2',
            'customerName': 'Buyer',
            'shipTo': 'Address',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '7'}],
        })['order']
        self.post(f'orders/{ok_order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex,
            'expectedRevision': ok_order['revision'],
        }, status=201)

    def test_expired_hold_release_frees_stale_reservations(self):
        self.seed_stock('10', sku=0, location=0)
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex,
            'code': 'SO-EXP-HOLD',
            'customerName': 'Buyer',
            'shipTo': 'Address',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '6'}],
        })['order']
        alloc = self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex,
            'expectedRevision': order['revision'],
            'holdTtlMinutes': 30,
        })['order']
        self.assertIsNotNone(alloc['holdExpiresAt'])

        # Force expiry into the past and trigger release sweep
        Order.objects.filter(pk=order['id']).update(hold_expires_at=timezone.now() - timedelta(minutes=5))
        res = self.post('orders/release-expired', {}, status=200)
        self.assertEqual(res['releasedCount'], 1)

        summary = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(summary['reserved'], '0.000000')
        self.assertEqual(summary['availableToIssue'], '10.000000')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_3pl_return_and_qc_restock_vs_damaged(self):
        ret = self.post('returns', {
            'code': 'RMA-001',
            'carrier': 'GHN Express',
            'trackingReference': 'GHN-RET-1',
            'reason': 'Customer refused parcel',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '5'}],
        }, status=201)
        self.assertEqual(ret['status'], 'received')
        # Before QC, nothing is added to inventory
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'], [])

        # Mismatched restock + damaged fails
        self.post(f'returns/{ret["id"]}/qc', {
            'idempotencyKey': uuid4().hex,
            'lines': [{
                'skuId': self.skus[0].pk,
                'restockQty': '2',
                'damagedQty': '2',
                'destinationLocationId': self.locations[0].pk,
            }],
        }, status=400)

        # Valid Staff QC: 3 restocked into ATP bin, 2 damaged -> pending Manager approval (stock NOT mutated yet)
        self.client.force_login(self.operator)
        qc_key = uuid4().hex
        qc_payload = {
            'idempotencyKey': qc_key,
            'reason': 'Customer refused delivery',
            'lines': [{
                'skuId': self.skus[0].pk,
                'restockQty': '3',
                'damagedQty': '2',
                'destinationLocationId': self.locations[0].pk,
                'qcNote': '2 boxes crushed by carrier',
            }],
        }
        submitted = self.post(f'returns/{ret["id"]}/qc', qc_payload, status=200)
        self.assertEqual(submitted['status'], 'pending_approval')
        self.assertEqual(submitted['inspectedBy'], self.operator.display_name)
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'], [])

        # Operator CANNOT approve own QC (maker-checker -> 403)
        self.post(f'returns/{ret["id"]}/review', {'approve': True}, status=403)

        # Manager rejects once -> returned to Staff for re-QC without mutating stock
        self.client.force_login(self.manager)
        rejected = self.post(f'returns/{ret["id"]}/review', {'approve': False, 'note': 'Double check seal'}, status=200)
        self.assertEqual(rejected['status'], 'rejected')
        self.assertEqual(rejected['reviewNote'], 'Double check seal')

        # Staff re-submits QC, then Manager approves -> stock & immutable ledger updated atomically
        self.client.force_login(self.operator)
        resubmitted = self.post(f'returns/{ret["id"]}/qc', {**qc_payload, 'idempotencyKey': uuid4().hex}, status=200)
        self.assertEqual(resubmitted['status'], 'pending_approval')

        self.client.force_login(self.manager)
        review_key = uuid4().hex
        approved = self.post(
            f'returns/{ret["id"]}/review',
            {'approve': True, 'note': 'Verified photos', 'idempotencyKey': review_key},
            status=201,
        )
        self.assertEqual(approved['status'], 'inspected')
        self.assertEqual(approved['reviewedBy'], self.manager.display_name)
        self.assertEqual(approved['ledgerTransactionKind'], 'return_restock')
        self.assertIsNotNone(approved['restockTransactionId'])
        self.assertFalse(approved['replayed'])

        replay = self.post(
            f'returns/{ret["id"]}/review',
            {'approve': True, 'note': 'Verified photos', 'idempotencyKey': review_key},
            status=200,
        )
        self.assertTrue(replay['replayed'])

        summary = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(summary['onHand'], '3.000000')
        self.assertEqual(summary['availableToIssue'], '3.000000')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_lost_goods_report_and_resolution(self):
        # Lost goods go straight to Manager (pending_approval) and are hidden from Staff PDA returns list
        self.client.force_login(self.manager)
        lost = self.post('returns', {
            'code': 'LOST-001',
            'kind': 'lost',
            'carrier': 'GHTK',
            'trackingReference': 'GHTK-LOST-99',
            'reason': 'Parcel lost in transit',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '4'}],
        }, status=201)
        self.assertEqual(lost['kind'], 'lost')
        self.assertEqual(lost['status'], 'pending_approval')
        self.assertEqual(lost['lines'][0]['lostQty'], '4.000000')

        # Staff operator does NOT see lost goods on /staff/ returns list
        self.client.force_login(self.operator)
        staff_items = self.client.get(self.base + 'returns').json()['items']
        self.assertFalse(any(r['code'] == 'LOST-001' for r in staff_items))

        # Manager approves 100% lost case directly -> writes immutable lost_goods ledger entry & stays consistent!
        self.client.force_login(self.manager)
        resolved = self.post(f'returns/{lost["id"]}/review', {
            'approve': True,
            'note': 'Claim filed with GHTK',
            'idempotencyKey': uuid4().hex,
        }, status=201)
        self.assertEqual(resolved['status'], 'inspected')
        self.assertEqual(resolved['ledgerTransactionKind'], 'lost_goods')
        self.assertIsNotNone(resolved['restockTransactionId'])
        self.assertEqual(resolved['lines'][0]['lostQty'], '4.000000')
        self.assertEqual(resolved['lines'][0]['restockQty'], '0.000000')

        ledger_rows = self.client.get(self.base + 'inventory/ledger').json()['items']
        self.assertTrue(any(r['kind'] == 'lost_goods' and r['reference'] == 'LOST-001' for r in ledger_rows))
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_automated_policy_recommendations_and_manager_approval(self):
        self.seed_stock('100', sku=0, location=0)
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-REC-1', 'customerName': 'Buyer', 'shipTo': 'Addr',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '12'}],
        })['order']
        self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision'],
        })

        # Summary includes live system recommendation before manager approves
        summary_item = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        rec = summary_item['recommendation']
        self.assertEqual(rec['basis'], 'order_history')
        self.assertTrue(rec['policyDiffers'])
        self.assertGreater(float(rec['safetyStock']), 0)
        self.assertGreater(float(rec['reorderPoint']), float(rec['safetyStock']))
        self.assertGreater(float(rec['targetStock']), float(rec['reorderPoint']))
        self.assertLess(float(rec['projectedAtp']), float(summary_item['availableToIssue']))

        # Changing leadTimeDays & serviceLevel dynamically increases recommendation
        higher = self.client.get(
            self.base + f'inventory/policies/recommendations?skuId={self.skus[0].pk}&leadTimeDays=10&serviceLevel=99'
        ).json()['items'][0]['recommendation']
        self.assertGreater(float(higher['safetyStock']), float(rec['safetyStock']))
        self.assertGreater(float(higher['reorderPoint']), float(rec['reorderPoint']))

        # Manager approves recommended policy in 1 click
        applied = self.post('inventory/policies/apply-recommendations', {
            'skuIds': [self.skus[0].pk],
            'serviceLevel': 95,
        }, status=200)
        self.assertEqual(applied['appliedCount'], 1)

        after = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(after['safetyStock'], rec['safetyStock'])
        self.assertEqual(after['reorderPoint'], rec['reorderPoint'])
        self.assertEqual(after['targetStock'], rec['targetStock'])
        self.assertEqual(after['availableToIssue'], rec['projectedAtp'])
        self.assertTrue(after['recommendation']['policyApplied'])
        self.assertFalse(after['recommendation']['policyDiffers'])

        # ABC-tiered bulk recommendation applies SL 99% for Class A and SL 90% for Class C
        self.seed_stock('100', sku=1, location=0)
        abc_recs = self.client.get(
            self.base + 'inventory/policies/recommendations?serviceLevel=abc&leadTimeDays=7'
        ).json()['items']
        by_id = {row['skuId']: row['recommendation'] for row in abc_recs}
        self.assertEqual(by_id[self.skus[0].pk]['abcClass'], 'A')
        self.assertEqual(by_id[self.skus[0].pk]['serviceLevel'], 99)
        self.assertEqual(by_id[self.skus[1].pk]['abcClass'], 'C')
        self.assertEqual(by_id[self.skus[1].pk]['serviceLevel'], 90)
        bulk_abc = self.post('inventory/policies/apply-recommendations', {
            'serviceLevel': 'abc',
            'leadTimeDays': 7,
        }, status=200)
        self.assertEqual(bulk_abc['appliedCount'], 2)

    def test_abc_slotting_order_fallback_optimize_and_live_floor(self):
        from catalog.models import Layout
        Layout.objects.create(
            warehouse=self.wh,
            revision=1,
            published={
                'version': 1, 'id': 'proj', 'name': 'WH', 'unit': 'm',
                'floors': [{
                    'id': 'f1', 'name': 'Ground', 'width': 60, 'height': 40, 'outline': None,
                    'items': [
                        {'id': 'dock-out', 'type': 'dispatch', 'name': 'Out', 'code': 'OUT-01', 'x': 45, 'y': 32, 'width': 4, 'height': 4, 'rotation': 0, 'levels': 1, 'bays': 1, 'bins': 1, 'capacity': 1},
                        {'id': 'rack-golden', 'type': 'rack', 'name': 'Golden', 'code': 'R08', 'x': 38, 'y': 24, 'width': 6, 'height': 2, 'rotation': 0, 'levels': 2, 'bays': 3, 'bins': 2, 'capacity': 1},
                        {'id': 'rack-deep', 'type': 'rack', 'name': 'Deep', 'code': 'R01', 'x': 6, 'y': 6, 'width': 6, 'height': 2, 'rotation': 0, 'levels': 2, 'bays': 3, 'bins': 2, 'capacity': 1},
                    ],
                }],
            },
        )
        golden_bin = Bin.objects.create(warehouse=self.wh, code='GF-ZB-A01-R08-L01-P01', zone='B', aisle='01', rack='rack-golden', level=1, position=1)
        deep_bin = Bin.objects.create(warehouse=self.wh, code='GF-ZA-A01-R01-L01-P01', zone='A', aisle='01', rack='rack-deep', level=1, position=1)
        golden_loc = Location.objects.create(warehouse=self.wh, code=golden_bin.code, kind='bin', bin=golden_bin)
        deep_loc = Location.objects.create(warehouse=self.wh, code=deep_bin.code, kind='bin', bin=deep_bin)

        # Put fast-moving SKU-0 in the far deep bin; allocate order (no dispatch yet -> order fallback)
        self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex, 'skuId': self.skus[0].pk, 'locationId': deep_loc.pk,
            'delta': '50', 'reason': 'Seed fast mover in far rack',
        })
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-OPT-1', 'customerName': 'Buyer', 'shipTo': 'Addr',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '10'}],
        })['order']
        self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision'],
        })

        before = self.client.get(self.base + 'inventory/abc-slotting').json()
        self.assertEqual(before['metricSource'], 'orders')
        sku0 = next(row for row in before['items'] if row['skuId'] == self.skus[0].pk)
        self.assertEqual(sku0['abcClass'], 'A')
        self.assertEqual(sku0['currentBinCode'], deep_bin.code)
        self.assertEqual(sku0['recommendedBinCode'], golden_bin.code)
        self.assertTrue(sku0['needsRelocation'])

        # 1-click Optimize relocates unreserved 40 units to golden bin and updates live-floor ABC view
        opt = self.post('inventory/abc-slotting/optimize', {}, status=200)
        self.assertEqual(opt['optimizedSkuCount'], 1)
        self.assertEqual(opt['transferCount'], 1)
        self.assertEqual(opt['movedUnits'], '40.000000')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

        floor = self.client.get(self.base + 'live-floor').json()
        g_live = next(b for b in floor['bins'] if b['id'] == golden_bin.pk)
        d_live = next(b for b in floor['bins'] if b['id'] == deep_bin.pk)
        self.assertEqual(g_live['slottedAbc'], 'A')
        self.assertIsNone(d_live['slottedAbc'])  # reserved-only legacy bin NOT stamped ABC
        self.assertEqual(g_live['abcClass'], 'A')
        self.assertEqual(g_live['abcZone'], 'A')
        self.assertFalse(g_live['slottingMismatch'])
        self.assertEqual(g_live['stock'][0]['onHand'], '40.000000')
        self.assertTrue(g_live['stock'][0]['slottingAligned'])
        self.assertIn('schedule', floor['abcSummary'])

        # Passive weekly schedule configuration + due auto-execution
        from inventory.models import SlottingSchedule
        from inventory import slotting as slotting_mod
        updated = self.put('inventory/abc-slotting/schedule', {
            'enabled': True, 'dayOfWeek': 6, 'hour': 2,
        }, status=200)
        self.assertTrue(updated['enabled'])
        self.assertEqual(updated['dayOfWeek'], 6)
        self.assertEqual(updated['hour'], 2)
        self.assertIsNotNone(updated['nextRunAt'])

        # Simulate schedule overdue by 8 days -> passive runner triggers automatically
        sched_obj = SlottingSchedule.objects.get(warehouse=self.wh)
        SlottingSchedule.objects.filter(pk=sched_obj.pk).update(
            last_run_at=timezone.now() - timedelta(days=8),
        )
        auto_res = slotting_mod.run_due_weekly_slotting(self.wh, actor=self.manager)
        self.assertIsNotNone(auto_res)
        self.assertEqual(auto_res['mode'], 'scheduled')
        self.assertEqual(auto_res['schedule']['lastRunMode'], 'scheduled')

    def test_abc_slotting_and_optimal_putaway_suggestions(self):
        sku_c = SKU.objects.create(
            organization=self.wh.organization, code='SKU-2', name='Slow Mover', unit=self.skus[0].unit,
        )
        deep_bin = Bin.objects.create(
            warehouse=self.wh, code='Z-DEEP', zone='Z', aisle='5', rack='R9', level=3, position=10,
        )
        deep_loc = Location.objects.create(warehouse=self.wh, code='Z-DEEP', kind='bin', bin=deep_bin)
        blocked_bin = Bin.objects.create(
            warehouse=self.wh, code='A-BLOCKED', zone='A', aisle='1', rack='R1', level=1, position=9, status='blocked',
        )
        Location.objects.create(warehouse=self.wh, code='A-BLOCKED', kind='bin', bin=blocked_bin)

        # Seed stock and dispatch 85 (SKU-0 -> A), 12 (SKU-1 -> B), 3 (SKU-2 -> C)
        self.seed_stock('100', sku=0, location=0)
        self.seed_stock('20', sku=1, location=1)
        self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex, 'skuId': sku_c.pk, 'locationId': deep_loc.pk, 'delta': '10', 'reason': 'Seed',
        })
        order = self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-ABC-1', 'customerName': 'Client', 'shipTo': 'Addr',
            'lines': [
                {'skuId': self.skus[0].pk, 'quantity': '85'},
                {'skuId': self.skus[1].pk, 'quantity': '12'},
                {'skuId': sku_c.pk, 'quantity': '3'},
            ],
        })['order']
        alloc = self.post(f'orders/{order["id"]}/allocate', {
            'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision'],
        })['order']
        ship = alloc['shipments'][0]
        for a in ship['allocations']:
            alloc = self.post(f'orders/{order["id"]}/pick-tasks/{a["pickTaskId"]}/assign', {
                'idempotencyKey': uuid4().hex, 'expectedRevision': alloc['revision'], 'userId': self.manager.pk,
            })['order']
            alloc = self.post(f'orders/{order["id"]}/pick-tasks/{a["pickTaskId"]}/pick', {
                'idempotencyKey': uuid4().hex, 'expectedRevision': alloc['revision'], 'stagingLocationId': self.staging.pk,
            })['order']
        alloc = self.post(f'orders/{order["id"]}/shipments/{ship["id"]}/pack', {
            'idempotencyKey': uuid4().hex, 'expectedRevision': alloc['revision'], 'packageCount': 1,
            'lines': [
                {'skuId': self.skus[0].pk, 'quantity': '85'},
                {'skuId': self.skus[1].pk, 'quantity': '12'},
                {'skuId': sku_c.pk, 'quantity': '3'},
            ],
        })['order']
        self.post(f'orders/{order["id"]}/shipments/{ship["id"]}/dispatch', {
            'idempotencyKey': uuid4().hex, 'expectedRevision': alloc['revision'],
            'carrier': 'GHN', 'trackingReference': 'TRK-ABC',
        })

        abc = self.client.get(self.base + 'inventory/abc-slotting?days=90').json()
        self.assertEqual(abc['counts'], {'A': 1, 'B': 1, 'C': 1})
        by_code = {item['skuCode']: item['abcClass'] for item in abc['items']}
        self.assertEqual(by_code, {'SKU-0': 'A', 'SKU-1': 'B', 'SKU-2': 'C'})

        # Put-away suggestions: Class A -> near bin A-0 (consolidates existing stock + closest), Class C -> deep bin Z-DEEP
        sug_a = self.client.get(self.base + f'inventory/putaway-suggestions?skuId={self.skus[0].pk}&limit=5').json()
        self.assertEqual(sug_a['abcClass'], 'A')
        self.assertEqual(sug_a['items'][0]['binCode'], 'A-0')
        self.assertNotIn('A-BLOCKED', [item['binCode'] for item in sug_a['items']])

        sug_c = self.client.get(self.base + f'inventory/putaway-suggestions?skuId={sku_c.pk}&limit=5').json()
        self.assertEqual(sug_c['abcClass'], 'C')
        self.assertEqual(sug_c['items'][0]['binCode'], 'Z-DEEP')

        # Staff put-away endpoint enriches receiving items with abcClass + suggestedBin
        rcv = Location.objects.create(warehouse=self.wh, code='RCV-SUG', kind='receiving')
        receipt = self.post('inventory/receipts', {'code': 'GRN-SUG', 'lines': [{'skuId': self.skus[0].pk, 'quantity': '5'}]})
        self.post(f'inventory/receipts/{receipt["id"]}/post', {'idempotencyKey': uuid4().hex, 'locationId': rcv.pk})
        staff_put = self.client.get(self.base + 'staff/putaway').json()
        self.assertEqual(staff_put['items'][0]['abcClass'], 'A')
        self.assertEqual(staff_put['items'][0]['suggestedBin']['binCode'], 'A-0')

    def test_putaway_suggestions_use_published_layout_distances(self):
        from catalog.models import Layout
        Layout.objects.create(
            warehouse=self.wh,
            revision=1,
            published={
                'version': 1, 'id': 'proj', 'name': 'WH', 'unit': 'm',
                'floors': [{
                    'id': 'f1', 'name': 'Ground', 'width': 60, 'height': 40, 'outline': None,
                    'items': [
                        {'id': 'dock1', 'type': 'dispatch', 'name': 'Dock', 'code': 'D1', 'x': 0, 'y': 0, 'width': 4, 'height': 4, 'rotation': 0, 'levels': 1, 'bays': 1, 'bins': 1, 'capacity': 1},
                        {'id': 'rack-near', 'type': 'rack', 'name': 'Near', 'code': 'RN', 'x': 5, 'y': 2, 'width': 4, 'height': 2, 'rotation': 0, 'levels': 2, 'bays': 2, 'bins': 2, 'capacity': 1},
                        {'id': 'rack-far', 'type': 'rack', 'name': 'Far', 'code': 'RF', 'x': 50, 'y': 30, 'width': 4, 'height': 2, 'rotation': 0, 'levels': 2, 'bays': 2, 'bins': 2, 'capacity': 1},
                    ],
                }],
            },
        )
        near_bin = Bin.objects.create(warehouse=self.wh, code='NEAR-1', zone='Z', aisle='9', rack='rack-near', level=1, position=1)
        far_bin = Bin.objects.create(warehouse=self.wh, code='FAR-1', zone='A', aisle='1', rack='rack-far', level=1, position=1)
        Location.objects.create(warehouse=self.wh, code='NEAR-1', kind='bin', bin=near_bin)
        Location.objects.create(warehouse=self.wh, code='FAR-1', kind='bin', bin=far_bin)

        # Even with no outbound history (Class C), FAR-1 has larger physical distance than NEAR-1
        sug = self.client.get(self.base + f'inventory/putaway-suggestions?skuId={self.skus[0].pk}&limit=10').json()
        by_code = {item['binCode']: item['distanceScore'] for item in sug['items']}
        self.assertLess(by_code['NEAR-1'], by_code['FAR-1'])

    def test_order_csv_import_validation_edge_cases(self):
        # Missing file
        self.assertEqual(self.client.post(self.base + 'orders/import-csv', {}).status_code, 400)
        # Empty file
        self.assertEqual(self.client.post(self.base + 'orders/import-csv', {'file': SimpleUploadedFile('e.csv', b'')}).status_code, 400)
        # Non-UTF8 encoding
        self.assertEqual(self.client.post(self.base + 'orders/import-csv', {'file': SimpleUploadedFile('b.csv', b'\xff\xfe')}).status_code, 400)
        # Missing required headers
        self.assertEqual(self.client.post(self.base + 'orders/import-csv', {'file': SimpleUploadedFile('h.csv', b'a,b\n1,2\n')}).status_code, 400)
        # Invalid priority, bad sla_deadline, duplicate SKU, conflicting customer_name
        bad_cases = [
            f'order_code,customer_name,ship_to,sku_code,quantity,priority\nSO-1,A,Addr,{self.skus[0].code},1,urgent\n',
            f'order_code,customer_name,ship_to,sku_code,quantity,sla_deadline\nSO-1,A,Addr,{self.skus[0].code},1,not-a-date\n',
            f'order_code,customer_name,ship_to,sku_code,quantity\nSO-1,A,Addr,{self.skus[0].code},1\nSO-1,B,Addr,{self.skus[1].code},1\n',
            f'order_code,customer_name,ship_to,sku_code,quantity\nSO-1,A,Addr,{self.skus[0].code},1\nSO-1,A,Addr,{self.skus[0].code},2\n',
            f'order_code,customer_name,ship_to,sku_code,quantity\nSO-1,A,Addr,{self.skus[0].code},-5\n',
            f'order_code,customer_name,ship_to,sku_code,quantity\nSO-1,,Addr,{self.skus[0].code},1\n',
        ]
        for body in bad_cases:
            res = self.client.post(self.base + 'orders/import-csv', {'file': SimpleUploadedFile('bad.csv', body.encode())})
            self.assertEqual(res.status_code, 400, body)
        # Valid ISO sla_deadline succeeds
        good = f'order_code,customer_name,ship_to,sku_code,quantity,sla_deadline\nSO-SLA,Ann,Addr,{self.skus[0].code},1,2026-12-20T12:00:00Z\n'
        ok = self.client.post(self.base + 'orders/import-csv', {'file': SimpleUploadedFile('good.csv', good.encode())})
        self.assertEqual(ok.status_code, 201, ok.content)
        self.assertIsNotNone(ok.json()['orders'][0]['slaDeadline'])

    def test_order_xlsx_import_with_shared_strings_and_replay(self):
        import io
        import zipfile

        shared_strings = [
            'order_code', 'customer_name', 'ship_to', 'sku_code', 'quantity', 'priority',
            'SO-XLSX-1', 'Excel Buyer', '99 Dong Khoi, HCMC', self.skus[0].code, self.skus[1].code, 'express',
        ]
        ss_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + ''.join(f'<si><t>{s}</t></si>' for s in shared_strings)
            + '</sst>'
        )
        wb_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>'
        )
        rels_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
        )
        sheet_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c>'
            '<c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>'
            '<row r="2"><c r="A2" t="s"><v>6</v></c><c r="B2" t="s"><v>7</v></c><c r="C2" t="s"><v>8</v></c>'
            '<c r="D2" t="s"><v>9</v></c><c r="E2"><v>4</v></c><c r="F2" t="s"><v>11</v></c></row>'
            '<row r="3"><c r="A3" t="s"><v>6</v></c><c r="B3" t="s"><v>7</v></c><c r="C3" t="s"><v>8</v></c>'
            '<c r="D3" t="s"><v>10</v></c><c r="E3"><v>2.5</v></c><c r="F3" t="s"><v>11</v></c></row>'
            '</sheetData></worksheet>'
        )
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
            zf.writestr('xl/sharedStrings.xml', ss_xml)
            zf.writestr('xl/workbook.xml', wb_xml)
            zf.writestr('xl/_rels/workbook.xml.rels', rels_xml)
            zf.writestr('xl/worksheets/sheet1.xml', sheet_xml)
        xlsx_bytes = buf.getvalue()

        res = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('retail-orders.xlsx', xlsx_bytes)},
        )
        self.assertEqual(res.status_code, 201, res.content)
        body = res.json()
        self.assertEqual(body['importedCount'], 1)
        self.assertEqual(body['orders'][0]['code'], 'SO-XLSX-1')
        self.assertEqual(body['orders'][0]['priority'], 'express')
        self.assertEqual(len(body['orders'][0]['lines']), 2)

        # Replay returns 200 without duplicating orders
        replay = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('retail-orders.xlsx', xlsx_bytes)},
        )
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()['replayedCount'], 1)

        # Corrupt .xlsx rejected with 400
        bad = self.client.post(
            self.base + 'orders/import-csv',
            {'file': SimpleUploadedFile('corrupt.xlsx', b'not-a-zip')},
        )
        self.assertEqual(bad.status_code, 400)

    def test_inventory_position_distinct_from_atp(self):
        # On-hand eligible = 10, safety = 2 -> ATP = 8
        self.seed_stock('10', sku=0, location=0)
        self.put('inventory/policies', {
            'skuId': self.skus[0].pk, 'safetyStock': '2', 'reorderPoint': '12', 'targetStock': '25', 'leadTimeDays': 3,
        })
        # Draft inbound receipt of +6 units (confirmed inbound, NOT yet sellable in ATP)
        self.post('inventory/receipts', {
            'code': 'RCV-IP-1', 'supplierReference': 'PO-1',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '6'}],
        })
        # Draft backorder of 3 units
        self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-IP-BACK', 'customerName': 'Buyer', 'shipTo': 'HCM',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '3'}],
        })
        row = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        # ATP = 10 - 0 - 2 = 8 (inbound NOT counted)
        self.assertEqual(row['availableToIssue'], '8.000000')
        # IP = 10 (sellable) + 6 (inbound) - 0 (committed) - 3 (backorder) = 13 (> ROP 12 -> ipBelowReorder False)
        self.assertEqual(row['inboundConfirmed'], '6.000000')
        self.assertEqual(row['backorderQty'], '3.000000')
        self.assertEqual(row['inventoryPosition'], '13.000000')
        self.assertFalse(row['ipBelowReorder'])
        self.assertTrue(row['belowReorder'])

    def test_mega_sale_simulator_dry_run_no_oversell_no_mutation(self):
        self.seed_stock('12', sku=0, location=0)
        self.seed_stock('8', sku=1, location=0)
        before = self.client.get(self.base + 'inventory/summary').json()['items']

        res = self.post('operations/mega-sale-simulate', {
            'orderCount': 60, 'duplicatePercent': 25, 'maxQtyPerOrder': 3, 'workers': 4, 'seed': 42,
        }, status=200)
        self.assertTrue(res['dryRun'])
        self.assertEqual(res['uniqueOrders'], 60)
        self.assertEqual(res['duplicateWebhooksBlocked'], 15)
        self.assertEqual(res['oversellCount'], 0)
        self.assertEqual(res['deadlockCount'], 0)
        self.assertEqual(res['allocatedOrders'] + res['backorderOrders'], 60)
        self.assertGreater(res['backorderOrders'], 0)
        self.assertEqual(len(res['skuRisks']), 2)

        # Dry-run must NOT mutate live stock balances
        after = self.client.get(self.base + 'inventory/summary').json()['items']
        self.assertEqual(before, after)

    def test_simulate_webhook_order_duplicate_and_cancel(self):
        self.seed_stock('10', sku=0, location=0)
        acc = self.post('channels/accounts', {
            'platform': 'shopee', 'shopId': 'SHP-SIM-1', 'shopName': 'Shopee Sim', 'autoAllocate': True,
        })
        self.post('channels/sku-mappings', {
            'accountId': acc['id'], 'channelSku': 'SHP-SKU-01', 'masterSkuId': self.skus[0].pk,
        })

        # Duplicate webhook scenario fires the exact same signed event twice -> 2nd blocked by Idempotency
        dup = self.post('channels/simulate-webhook', {
            'accountId': acc['id'], 'scenario': 'duplicate_order',
            'externalOrderId': 'SHP-ORD-99', 'channelSku': 'SHP-SKU-01', 'quantity': '2',
        }, status=200)
        self.assertTrue(dup['duplicateBlocked'])
        self.assertFalse(dup['firstAttempt']['replayed'])
        self.assertTrue(dup['secondAttempt']['replayed'])

        # Stock was reserved only ONCE (2 units, not 4)
        after_order = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(after_order['reserved'], '2.000000')
        self.assertEqual(after_order['availableToIssue'], '8.000000')

        # Cancel from channel releases reservation and restores ATP immediately
        self.post('channels/simulate-webhook', {
            'accountId': acc['id'], 'scenario': 'order_cancelled', 'externalOrderId': 'SHP-ORD-99',
        }, status=201)
        after_cancel = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(after_cancel['reserved'], '0.000000')
        self.assertEqual(after_cancel['availableToIssue'], '10.000000')

    def test_held_unmapped_auto_release_and_pre_arrival_cancel_marker(self):
        self.seed_stock('10', sku=0, location=0)
        acc = self.post('channels/accounts', {
            'platform': 'tiktok', 'shopId': 'TT-AD-1', 'shopName': 'TikTok AD', 'autoAllocate': True,
        })

        # 1) Unmapped SKU order is held as HELD_UNMAPPED (AD-1a)
        held = self.post('channels/simulate-webhook', {
            'accountId': acc['id'], 'scenario': 'unmapped_order',
            'externalOrderId': 'TT-HELD-01', 'channelSku': 'TT-NEW-SKU', 'quantity': '3',
        }, status=201)
        self.assertEqual(held['status'], 'held_unmapped')
        held_list = self.client.get(self.base + 'channels/held-orders').json()
        self.assertEqual(len(held_list['items']), 1)
        self.assertEqual(held_list['items'][0]['status'], 'held')

        # Mapping TT-NEW-SKU automatically releases the held order & allocates 3 units (AD-7a)
        mapped = self.post('channels/sku-mappings', {
            'accountId': acc['id'], 'channelSku': 'TT-NEW-SKU', 'masterSkuId': self.skus[0].pk,
        }, status=201)
        self.assertEqual(mapped['releasedHeldCount'], 1)
        summ = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(summ['reserved'], '3.000000')
        self.assertEqual(summ['availableToIssue'], '7.000000')

        # 2) Pre-arrival Cancellation Marker rejects a late-arriving order with matching externalOrderId (AD-2a B03)
        mk = self.post('channels/simulate-webhook', {
            'accountId': acc['id'], 'scenario': 'cancel_marker', 'externalOrderId': 'TT-GHOST-777',
        }, status=201)
        self.assertEqual(mk['status'], 'cancellation_marker_recorded')

        late = self.post('channels/simulate-webhook', {
            'accountId': acc['id'], 'scenario': 'order_created',
            'externalOrderId': 'TT-GHOST-777', 'channelSku': 'TT-NEW-SKU', 'quantity': '2',
        }, status=201)
        self.assertEqual(late['status'], 'rejected_cancellation_marker')
        # Stock must remain untouched (still 3 reserved, 7 available)
        summ2 = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(summ2['reserved'], '3.000000')

        # 3) Channel snapshot drift (AD-3b) + simulated network failure & fast-forward retry (AD-3a)
        self.post('channels/snapshots', {'mappingId': mapped['id'], 'reportedChannelStock': '99'}, status=200)
        rec = self.client.get(self.base + 'channels/reconciliation').json()
        self.assertFalse(rec['consistent'])
        fail_sync = self.post('channels/sync/run', {'simulateFailure': True, 'fastForward': True}, status=200)
        self.assertGreaterEqual(fail_sync['retrying'], 1)
        ok_sync = self.post('channels/sync/run', {'simulateFailure': False, 'fastForward': True}, status=200)
        self.assertGreaterEqual(ok_sync['succeeded'], 1)

    def test_blind_cycle_count_shortage_maker_checker_and_cancel_after_pick(self):
        self.seed_stock('10', sku=0, location=0)

        # Operator submits a blind cycle count variance (-2) -> pending Manager approval (NFR-10 / AD-6)
        self.client.force_login(self.operator)
        prop_res = self.post('inventory/count-proposals', {
            'skuId': self.skus[0].pk, 'locationId': self.locations[0].pk,
            'countedQuantity': '8', 'source': 'cycle_count', 'reason': 'Blind shelf count',
        }, status=201)
        prop_id = prop_res['proposal']['id']
        self.assertEqual(prop_res['proposal']['varianceQty'], '-2.000000')
        # Operator CANNOT approve own proposal (NFR-10 -> 403)
        self.post(f'inventory/count-proposals/{prop_id}/review', {'approve': True}, status=403)
        # On-hand still 10 before manager approves
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'][0]['onHand'], '10.000000')

        # Manager approves -> stock drops to 8 atomically & ledger stays consistent
        self.client.force_login(self.manager)
        reviewed = self.post(f'inventory/count-proposals/{prop_id}/review', {'approve': True}, status=200)
        self.assertEqual(reviewed['status'], 'approved')
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'][0]['onHand'], '8.000000')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

        # Cancel After Pick: restock vs qc_hold (Slide 10)
        o1 = self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-CAP-RESTOCK', 'customerName': 'A', 'shipTo': 'HCM',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '2'}],
        })['order']
        o1 = self.post(f'orders/{o1["id"]}/allocate', {'idempotencyKey': uuid4().hex, 'expectedRevision': o1['revision']})['order']
        task1 = o1['shipments'][0]['allocations'][0]['pickTaskId']
        self.post(f'orders/{o1["id"]}/pick-tasks/{task1}/assign', {'idempotencyKey': uuid4().hex, 'expectedRevision': o1['revision'], 'userId': self.operator.pk})
        o1 = self.client.get(self.base + f'orders/{o1["id"]}').json()
        o1 = self.post(f'orders/{o1["id"]}/pick-tasks/{task1}/pick', {'idempotencyKey': uuid4().hex, 'expectedRevision': o1['revision'], 'stagingLocationId': self.staging.pk})['order']
        # Restock back to bin restores ATP to 8
        self.post(f'orders/{o1["id"]}/cancel', {'idempotencyKey': uuid4().hex, 'expectedRevision': o1['revision'], 'reason': 'Buyer cancel', 'disposal': 'restock'})
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'][0]['availableToIssue'], '8.000000')

        # Cancel After Pick -> QC Hold removes picked units from sellable stock (ATP drops from 8 to 6)
        o2 = self.post('orders', {
            'idempotencyKey': uuid4().hex, 'code': 'SO-CAP-QC', 'customerName': 'B', 'shipTo': 'HCM',
            'lines': [{'skuId': self.skus[0].pk, 'quantity': '2'}],
        })['order']
        o2 = self.post(f'orders/{o2["id"]}/allocate', {'idempotencyKey': uuid4().hex, 'expectedRevision': o2['revision']})['order']
        task2 = o2['shipments'][0]['allocations'][0]['pickTaskId']
        self.post(f'orders/{o2["id"]}/pick-tasks/{task2}/assign', {'idempotencyKey': uuid4().hex, 'expectedRevision': o2['revision'], 'userId': self.operator.pk})
        o2 = self.client.get(self.base + f'orders/{o2["id"]}').json()
        o2 = self.post(f'orders/{o2["id"]}/pick-tasks/{task2}/pick', {'idempotencyKey': uuid4().hex, 'expectedRevision': o2['revision'], 'stagingLocationId': self.staging.pk})['order']
        self.post(f'orders/{o2["id"]}/cancel', {'idempotencyKey': uuid4().hex, 'expectedRevision': o2['revision'], 'reason': 'Damaged box', 'disposal': 'qc_hold'})
        self.assertEqual(self.client.get(self.base + 'inventory/summary').json()['items'][0]['availableToIssue'], '6.000000')
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_abc_slotting_storage_segregation_and_conflict_blocking(self):
        # Classify SKU 0 as Electronics, SKU 1 as Food & Beverage
        r_sku0 = self.client.patch(
            self.base + f'skus/{self.skus[0].pk}/storage-group',
            {'storageGroup': 'electronics'},
            content_type='application/json',
        )
        self.assertEqual(r_sku0.status_code, 200, r_sku0.content)
        self.assertEqual(r_sku0.json()['storageGroup'], 'electronics')

        r_sku1 = self.client.patch(
            self.base + f'skus/{self.skus[1].pk}/storage-group',
            {'storageGroup': 'food_beverage'},
            content_type='application/json',
        )
        self.assertEqual(r_sku1.status_code, 200, r_sku1.content)
        self.assertEqual(r_sku1.json()['storageGroup'], 'food_beverage')

        # Designate bin 0 for Electronics, bin 1 for Food & Beverage
        b0 = self.locations[0].bin
        b1 = self.locations[1].bin
        self.assertEqual(self.client.patch(
            self.base + f'bins/{b0.pk}/storage-group',
            {'storageGroup': 'electronics'},
            content_type='application/json',
        ).status_code, 200)
        self.assertEqual(self.client.patch(
            self.base + f'bins/{b1.pk}/storage-group',
            {'storageGroup': 'food_beverage'},
            content_type='application/json',
        ).status_code, 200)

        # Put Electronics in bin 0 and Food & Beverage in bin 1 cleanly
        self.seed_stock('10', sku=0, location=0)
        self.seed_stock('10', sku=1, location=1)

        # Attempting to transfer Food & Beverage into the Electronics bin MUST be blocked with 409 STORAGE_CONFLICT
        blocked = self.post('inventory/transfers', {
            'idempotencyKey': uuid4().hex,
            'skuId': self.skus[1].pk,
            'sourceLocationId': self.locations[1].pk,
            'targetLocationId': self.locations[0].pk,
            'quantity': '2',
            'reason': 'Forbidden co-storage test',
            'reference': 'SEG-TEST-1',
        }, status=409)
        self.assertEqual(blocked['code'], 'STORAGE_CONFLICT')

        # Put-away suggestions for Food & Beverage MUST NEVER suggest the Electronics bin (bin 0)
        putaway_food = self.client.get(
            self.base + f'inventory/putaway-suggestions?skuId={self.skus[1].pk}'
        ).json()
        self.assertEqual(putaway_food['storageGroup'], 'food_beverage')
        suggested_bin_ids = [item['binId'] for item in putaway_food['items']]
        self.assertIn(b1.pk, suggested_bin_ids)
        self.assertNotIn(b0.pk, suggested_bin_ids)

        # Simulate a legacy zone mismatch: re-tag bin 0 as food_beverage & bin 1 as electronics
        # (so both SKUs are now sitting in the wrong zone and need a 2-way cyclic evacuation!)
        self.assertEqual(self.client.patch(
            self.base + f'bins/{b0.pk}/storage-group',
            {'storageGroup': 'food_beverage'},
            content_type='application/json',
        ).status_code, 200)
        self.assertEqual(self.client.patch(
            self.base + f'bins/{b1.pk}/storage-group',
            {'storageGroup': 'electronics'},
            content_type='application/json',
        ).status_code, 200)

        before = self.client.get(self.base + 'inventory/abc-slotting').json()
        self.assertEqual(before['segregationConflictCount'], 2)
        by_sku = {row['skuId']: row for row in before['items']}
        self.assertTrue(by_sku[self.skus[0].pk]['movableSegregationConflict'])
        self.assertEqual(by_sku[self.skus[0].pk]['recommendedBinId'], b1.pk)
        self.assertTrue(by_sku[self.skus[1].pk]['movableSegregationConflict'])
        self.assertEqual(by_sku[self.skus[1].pk]['recommendedBinId'], b0.pk)

        # 1-click optimize resolves even a 2-way swap cleanly via staging buffer with 0 conflicts left!
        opt = self.post('inventory/abc-slotting/optimize', {}, status=200)
        self.assertEqual(opt['optimizedSkuCount'], 2)
        self.assertEqual(opt['plan']['segregationConflictCount'], 0)
        self.assertTrue(self.client.get(self.base + 'inventory/reconcile').json()['consistent'])

    def test_open_rack_slots_single_and_batch_idempotent(self):
        # Publish a clean 1-rack layout (5 bays x 2 bins = 10 slots, 2 levels)
        project = {
            'version': 1, 'id': 'proj-slots', 'name': 'Slots WH', 'unit': 'm',
            'floors': [{
                'id': 'floor-gf', 'name': 'Ground floor', 'width': 40, 'height': 30, 'outline': None,
                'items': [
                    {'id': 'zone-a', 'type': 'zone', 'code': 'ZONE-A', 'name': 'Electronics', 'x': 2, 'y': 2, 'width': 20, 'height': 18, 'rotation': 0, 'levels': 1, 'bays': 1, 'bins': 1, 'capacity': 1, 'notes': ''},
                    {'id': 'rack-01', 'type': 'rack', 'code': 'RACK-01', 'name': 'Electronics', 'x': 4, 'y': 6, 'width': 15, 'height': 2.5, 'rotation': 0, 'levels': 2, 'bays': 5, 'bins': 2, 'capacity': 1, 'notes': ''},
                ],
            }],
        }
        # Archive existing fixture bins referencing dummy racks so publish succeeds
        for loc in self.locations:
            loc.bin.is_active = False
            loc.bin.save(update_fields=['is_active'])
            loc.is_active = False
            loc.save(update_fields=['is_active'])
        rev = self.client.get(self.base + 'layout').json()['revision']
        draft_res = self.put('layout', {'expectedRevision': rev, 'project': project})
        self.post('layout', {'expectedRevision': draft_res['revision']}, status=200)

        # Open single position P04 on L1
        single = self.post('bins/open-slots', {'floorId': 'floor-gf', 'rackId': 'rack-01', 'level': 1, 'positions': [4]}, status=201)
        self.assertEqual(single['createdCount'], 1)
        self.assertEqual(single['bins'][0]['code'], 'GF-ZA-A01-R01-L01-P04')
        self.assertEqual(single['bins'][0]['zone'], 'A')

        # Open all remaining positions on L1 -> creates the other 9 slots idempotently
        batch = self.post('bins/open-slots', {'floorId': 'floor-gf', 'rackId': 'rack-01', 'level': 1}, status=201)
        self.assertEqual(batch['createdCount'], 9)

        # Re-running open-slots is a safe 200 no-op
        noop = self.post('bins/open-slots', {'floorId': 'floor-gf', 'rackId': 'rack-01', 'level': 1}, status=200)
        self.assertEqual(noop['openedCount'], 0)

        # Newly opened empty bins must NOT be stamped with ABC yet
        floor = self.client.get(self.base + 'live-floor').json()
        self.assertTrue(all(b['slottedAbc'] is None for b in floor['bins']))

        # Seed stock in 1 bin; close-empty must close the other 9 empty bins and preserve the stocked bin
        first_bin_id = single['bins'][0]['id']
        first_loc = Location.objects.get(bin_id=first_bin_id)
        self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex, 'skuId': self.skus[0].pk, 'locationId': first_loc.pk,
            'delta': '5', 'reason': 'Keep 1 stocked bin open',
        })
        closed = self.post('bins/close-empty', {'floorId': 'floor-gf', 'rackId': 'rack-01', 'level': 1}, status=200)
        self.assertEqual(closed['closedCount'], 9)
        self.assertEqual(closed['skippedInUseCount'], 1)
