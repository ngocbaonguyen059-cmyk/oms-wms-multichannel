from decimal import Decimal
from uuid import uuid4

from django.test import Client, TestCase

from catalog.models import Bin, SKU, Unit
from identity.models import Organization, User, Warehouse, WarehouseMembership
from inventory.models import Balance, LedgerEntry, Location, PickTask, Reservation, StockTransaction
from orders.models import DispatchDocument, Order, OrderEvent, Shipment


def fixtures(test):
    org = Organization.objects.create(name='Orders test')
    test.wh = Warehouse.objects.create(id='oms-test', name='OMS', organization=org)
    test.other = Warehouse.objects.create(id='other', name='Other warehouse', organization=org)
    unit = Unit.objects.create(organization=org, code='EA', name='Each')
    test.skus = [SKU.objects.create(organization=org, code=f'SKU-{n}', name=f'Product {n}', unit=unit) for n in range(2)]
    test.locations = []
    for n in range(2):
        bin = Bin.objects.create(warehouse=test.wh, code=f'A-{n}', zone='A', aisle='1', rack='rack', level=1, position=n + 1)
        test.locations.append(Location.objects.create(warehouse=test.wh, code=bin.code, kind='bin', bin=bin))
    test.staging = Location.objects.create(warehouse=test.wh, code='STAGING', kind='transit')
    test.foreign_staging = Location.objects.create(warehouse=test.other, code='STAGING', kind='transit')
    test.manager = User.objects.create_user('oms-manager@example.test', display_name='Manager')
    test.operator = User.objects.create_user('oms-picker@example.test', display_name='Picker')
    test.viewer = User.objects.create_user('oms-viewer@example.test', display_name='Viewer')
    for user, role in [(test.manager, 'manager'), (test.operator, 'operator'), (test.viewer, 'viewer')]:
        WarehouseMembership.objects.create(user=user, warehouse=test.wh, role=role)
    test.client.force_login(test.manager)
    test.base = '/api/v1/warehouses/oms-test/'


class OrderTests(TestCase):
    def setUp(self):
        fixtures(self)

    def post(self, path, data, status=201, client=None):
        result = (client or self.client).post(self.base + path, data, content_type='application/json')
        self.assertEqual(result.status_code, status, result.content)
        return result.json()

    def stock(self, amount='10', sku=0, location=0):
        return self.post('inventory/adjustments', {'idempotencyKey': uuid4().hex,
            'skuId': self.skus[sku].pk, 'locationId': self.locations[location].pk, 'delta': amount, 'reason': 'Opening stock'})

    def create(self, quantities=('10',), partial=False, status=201, **changes):
        data = {'idempotencyKey': uuid4().hex, 'code': uuid4().hex, 'customerName': 'Customer',
                'shipTo': 'Delivery address', 'allowPartial': partial,
                'lines': [{'skuId': self.skus[n].pk, 'quantity': q} for n, q in enumerate(quantities)], **changes}
        result = self.post('orders', data, status)
        return result.get('order', result)

    def command(self, order, path, fields=None, status=201, client=None):
        return self.post(f'orders/{order["id"]}/{path}', {'idempotencyKey': uuid4().hex,
            'expectedRevision': order['revision'], **(fields or {})}, status, client)

    def current(self, order):
        result = self.client.get(self.base + 'orders/' + order['id'])
        self.assertEqual(result.status_code, 200)
        return result.json()

    def prepare(self, order, quantities=None):
        result = self.command(order, 'allocate', {'lines': quantities} if quantities else {})
        order = result['order']; shipment = order['shipments'][-1]
        for allocation in shipment['allocations']:
            task = allocation['pickTaskId']
            order = self.command(order, f'pick-tasks/{task}/assign', {'userId': self.operator.pk})['order']
            order = self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk})['order']
        packed = {}
        for allocation in shipment['allocations']:
            sku = allocation['skuId']
            packed[sku] = packed.get(sku, Decimal(0)) + Decimal(allocation['quantity'])
        result = self.command(order, f'shipments/{shipment["id"]}/pack', {'packageCount': 2,
            'lines': [{'skuId': sku, 'quantity': str(q)} for sku, q in packed.items()]})
        return result['order'], shipment['id']

    def dispatch(self, order, shipment, **extra):
        return self.command(order, f'shipments/{shipment}/dispatch',
                            {'carrier': 'Local transport', 'trackingReference': 'TRACK-001', **extra})

    def reconcile(self):
        result = self.client.get(self.base + 'inventory/reconcile')
        self.assertEqual(result.status_code, 200)
        self.assertTrue(result.json()['consistent'], result.content)

    def test_multiline_split_bins_pick_pack_dispatch_deliver_and_exact_ledger(self):
        self.stock('4.000001'); self.stock('5.999999', location=1); self.stock('3', sku=1)
        order, shipment = self.prepare(self.create(('10', '3')))
        self.assertEqual(PickTask.objects.filter(status='completed').count(), 3)
        self.assertEqual(sum(Balance.objects.values_list('on_hand', flat=True)), 13000000)
        self.assertEqual(sum(Balance.objects.values_list('reserved', flat=True)), 13000000)
        self.reconcile()
        result = self.dispatch(order, shipment)
        self.assertEqual(result['order']['status'], 'dispatched')
        self.assertEqual(sum(Balance.objects.values_list('on_hand', flat=True)), 0)
        self.assertEqual(sum(Balance.objects.values_list('reserved', flat=True)), 0)
        document = self.client.get(self.base + 'dispatch-documents/' + result['documentId']).json()
        self.assertEqual(sum(Decimal(row['quantity']) for row in document['snapshot']['lines']), Decimal('13'))
        self.assertEqual(Reservation.objects.filter(status='consumed').count(), 3)
        order = self.command(result['order'], f'shipments/{shipment}/delivery',
            {'outcome': 'delivered', 'deliveredTo': 'Receiver', 'deliveryReference': 'POD-001'})['order']
        self.assertEqual(order['status'], 'delivered')
        self.assertEqual(DispatchDocument.objects.count(), 1)
        self.reconcile()

    def test_insufficient_multiline_allocation_rolls_back_every_hold_and_event(self):
        self.stock('10'); self.stock('1', sku=1)
        order = self.create(('10', '2'))
        before = (OrderEvent.objects.count(), StockTransaction.objects.count(), LedgerEntry.objects.count())
        error = self.command(order, 'allocate', status=409)
        self.assertEqual(error['code'], 'INSUFFICIENT_STOCK')
        self.assertEqual((OrderEvent.objects.count(), StockTransaction.objects.count(), LedgerEntry.objects.count()), before)
        self.assertFalse(Shipment.objects.exists()); self.assertFalse(Reservation.objects.exists())
        self.assertEqual(sum(Balance.objects.values_list('reserved', flat=True)), 0)

    def test_partial_is_explicit_and_remaining_can_ship_in_second_batch(self):
        self.stock('6')
        order = self.create(partial=True)
        self.command(order, 'allocate', status=409)  # never silently short
        order, shipment = self.prepare(order, [{'skuId': self.skus[0].pk, 'quantity': '6'}])
        self.command(order, 'allocate', status=409)  # one open batch
        order = self.dispatch(order, shipment)['order']
        self.assertEqual(order['status'], 'partially_dispatched')
        self.assertEqual(order['lines'][0]['remaining'], '4.000000')
        self.stock('4')
        order, second = self.prepare(order)
        order = self.dispatch(order, second)['order']
        self.assertEqual(order['status'], 'dispatched')
        self.assertEqual(order['lines'][0]['dispatched'], '10.000000')
        self.assertEqual(DispatchDocument.objects.count(), 2)
        self.command(order, 'allocate', status=409)
        self.reconcile()

    def test_full_order_rejects_partial_and_over_order_quantities(self):
        self.stock('20'); order = self.create()
        for q in ['5', '11']:
            self.command(order, 'allocate', {'lines': [{'skuId': self.skus[0].pk, 'quantity': q}]}, 409)
        self.command(order, 'allocate', {'lines': [{'skuId': self.skus[1].pk, 'quantity': '1'}]}, 409)
        self.assertFalse(Reservation.objects.exists())

    def test_dispatch_retry_same_key_and_different_key_cannot_double_issue(self):
        self.stock(); order, shipment = self.prepare(self.create())
        fields = {'carrier': 'Transport', 'trackingReference': 'REF', 'idempotencyKey': 'dispatch-once-001'}
        first = self.command(order, f'shipments/{shipment}/dispatch', fields)
        replay = self.command(order, f'shipments/{shipment}/dispatch', fields, 200)
        self.assertEqual(replay['documentId'], first['documentId'])
        self.assertEqual(replay['order'], first['order'])
        self.assertTrue(replay['replayed'])
        self.command(first['order'], f'shipments/{shipment}/dispatch', {'carrier': 'Transport', 'trackingReference': 'REF'}, 409)
        self.assertEqual(DispatchDocument.objects.count(), 1)
        self.assertEqual(StockTransaction.objects.filter(kind='order_dispatch').count(), 1)
        self.reconcile()

    def test_stale_revision_key_mismatch_and_create_replay(self):
        self.stock()
        fields = {'idempotencyKey': 'order-create-once', 'code': 'ORDER-001'}
        order = self.create(**fields)
        repeated = self.create(status=200, **fields)
        self.assertEqual(order, repeated)
        self.create(status=409, **{**fields, 'customerName': 'Changed'})
        self.create(status=409, code='ORDER-001')
        self.command(order, 'allocate')
        self.assertEqual(self.command(order, 'cancel', {'reason': 'Cancel'}, 409)['code'], 'ORDER_CONFLICT')

    def test_cancel_picked_order_releases_holds_but_keeps_physical_goods_at_staging(self):
        self.stock(); order, shipment = self.prepare(self.create())
        order = self.command(order, 'cancel', {'reason': 'Customer cancelled'})['order']
        self.assertEqual(order['status'], 'cancelled')
        self.assertEqual(order['lines'][0]['cancelled'], '10.000000')
        balance = Balance.objects.get(location=self.staging)
        self.assertEqual((balance.on_hand, balance.reserved), (10000000, 0))
        self.command(order, f'shipments/{shipment}/dispatch', {'carrier': 'X', 'trackingReference': 'Y'}, 409)
        self.command(order, 'allocate', status=409)
        self.reconcile()

    def test_release_unpicked_shipment_restores_availability_and_can_reallocate(self):
        self.stock(); result = self.command(self.create(), 'allocate'); order = result['order']; shipment = result['shipmentId']
        hold = order['shipments'][0]['allocations'][0]['reservationId']
        self.post(f'inventory/reservations/{hold}/release', {'reason': 'Bypass', 'idempotencyKey': uuid4().hex}, 409)
        order = self.command(order, f'shipments/{shipment}/release', {'reason': 'Replan picks'})['order']
        self.assertEqual(order['status'], 'draft')
        self.assertEqual(PickTask.objects.get().status, 'cancelled')
        self.assertEqual(Balance.objects.get().reserved, 0)
        self.command(order, 'allocate')
        self.reconcile()

    def test_cancel_remainder_after_partial_dispatch_never_reverses_issue(self):
        self.stock('10'); order, shipment = self.prepare(self.create(partial=True), [{'skuId': self.skus[0].pk, 'quantity': '4'}])
        order = self.dispatch(order, shipment)['order']
        order = self.command(order, 'cancel', {'reason': 'Customer cancelled remaining goods'})['order']
        self.assertEqual(order['status'], 'partially_cancelled')
        self.assertEqual(order['lines'][0]['cancelled'], '6.000000')
        self.assertEqual(order['lines'][0]['dispatched'], '4.000000')
        self.assertEqual(sum(Balance.objects.values_list('on_hand', flat=True)), 6000000)
        self.command(order, f'shipments/{shipment}/delivery', {'outcome': 'delivered', 'deliveredTo': 'A', 'deliveryReference': 'POD'})
        self.reconcile()

    def test_assignment_picker_identity_revocation_and_blocked_source(self):
        self.stock(); order = self.command(self.create(), 'allocate')['order']
        task = order['shipments'][0]['allocations'][0]['pickTaskId']
        # Allocate auto-assigns to an active operator in the warehouse.
        self.assertEqual(order['shipments'][0]['allocations'][0]['assignedToId'], self.operator.pk)
        # Clearing assignment explicitly still blocks pick with ASSIGNMENT_REQUIRED (409).
        from inventory.models import PickTask
        PickTask.objects.filter(pk=task).update(assigned_to=None)
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk}, 409)
        self.command(order, f'pick-tasks/{task}/assign', {'userId': self.viewer.pk}, 409)
        order = self.command(order, f'pick-tasks/{task}/assign', {'userId': self.operator.pk})['order']
        picker = Client(); picker.force_login(self.operator)
        self.command(order, f'pick-tasks/{task}/assign', {'userId': self.manager.pk}, 403, picker)
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.foreign_staging.pk}, 404, picker)
        bin = self.locations[0].bin; bin.status = 'blocked'; bin.save()
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk}, 409, picker)
        bin.status = 'available'; bin.save()
        WarehouseMembership.objects.filter(user=self.operator).update(is_active=False)
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk}, 404, picker)
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk}, 409)
        order = self.command(order, f'pick-tasks/{task}/assign', {'userId': self.manager.pk})['order']
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk})

    def test_cross_warehouse_and_viewer_cannot_mutate_or_see_other_orders(self):
        order = self.create()
        viewer = Client(); viewer.force_login(self.viewer)
        self.command(order, 'allocate', status=403, client=viewer)
        self.assertEqual(self.client.get(f'/api/v1/warehouses/other/orders/{order["id"]}').status_code, 404)
        # Even a manager of both warehouses cannot use a foreign resource ID.
        WarehouseMembership.objects.create(user=self.manager, warehouse=self.other, role='manager')
        self.assertEqual(self.client.get(f'/api/v1/warehouses/other/orders/{order["id"]}').status_code, 404)
        self.assertEqual(Client().get(self.base + 'orders').status_code, 403)
        csrf_client = Client(enforce_csrf_checks=True); csrf_client.force_login(self.manager)
        self.command(order, 'allocate', status=403, client=csrf_client)
        WarehouseMembership.objects.filter(user=self.manager, warehouse=self.wh).update(is_active=False)
        self.assertEqual(self.client.get(self.base + 'orders/' + order['id']).status_code, 404)

    def test_pack_quantities_and_order_of_operations_are_enforced(self):
        self.stock(); order = self.command(self.create(), 'allocate')['order']; shipment = order['shipments'][0]
        self.command(order, f'shipments/{shipment["id"]}/pack', {'packageCount': 1, 'lines': [{'skuId': self.skus[0].pk, 'quantity': '10'}]}, 409)
        self.command(order, f'shipments/{shipment["id"]}/dispatch', {'carrier': 'X', 'trackingReference': 'Y'}, 409)
        task = shipment['allocations'][0]['pickTaskId']
        order = self.command(order, f'pick-tasks/{task}/assign', {'userId': self.manager.pk})['order']
        order = self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk})['order']
        self.command(order, f'shipments/{shipment["id"]}/pack', {'packageCount': 1, 'lines': [{'skuId': self.skus[0].pk, 'quantity': '9'}]}, 409)
        self.command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': self.staging.pk}, 409)
        self.reconcile()

    def test_delivery_failure_records_reason_without_returning_stock(self):
        self.stock(); order, shipment = self.prepare(self.create()); order = self.dispatch(order, shipment)['order']
        self.command(order, f'shipments/{shipment}/delivery', {'outcome': 'failed'}, 400)
        order = self.command(order, f'shipments/{shipment}/delivery', {'outcome': 'failed', 'reason': 'Recipient unavailable'})['order']
        self.assertEqual(order['shipments'][0]['status'], 'delivery_failed')
        self.assertEqual(sum(Balance.objects.values_list('on_hand', flat=True)), 0)
        self.command(order, f'shipments/{shipment}/release', {'reason': 'Cannot reverse shipped goods'}, 409)
        self.command(order, 'cancel', {'reason': 'Cannot reverse shipped goods'}, 409)
        order = self.command(order, f'shipments/{shipment}/delivery', {'outcome': 'delivered', 'deliveredTo': 'Receiver', 'deliveryReference': 'POD'})['order']
        self.assertEqual(order['status'], 'delivered')
        self.reconcile()

    def test_validation_foreign_sku_and_duplicate_lines_leave_no_order(self):
        for value in ['0', '-1', '1.0000001', 'NaN', '1000000000']:
            self.create((value,), status=400)
        self.create(status=409, lines=[{'skuId': self.skus[0].pk, 'quantity': '1'}] * 2)
        foreign_org = Organization.objects.create(name='Foreign')
        unit = Unit.objects.create(organization=foreign_org, code='EA', name='Each')
        sku = SKU.objects.create(organization=foreign_org, code='FOREIGN', name='Foreign SKU', unit=unit)
        self.create(status=404, lines=[{'skuId': sku.pk, 'quantity': '1'}])
        self.assertEqual(Order.objects.count(), 0)

    def test_documents_and_events_are_immutable_and_reads_are_scoped(self):
        self.stock(); order, shipment = self.prepare(self.create()); result = self.dispatch(order, shipment)
        document = DispatchDocument.objects.get()
        with self.assertRaises(ValueError): document.delete()
        with self.assertRaises(ValueError): DispatchDocument.objects.filter(pk=document.pk).update(number='changed')
        with self.assertRaises(ValueError): OrderEvent.objects.all().delete()
        history = self.client.get(self.base + f'orders/{order["id"]}/history').json()['items']
        self.assertEqual(history[-1]['result']['documentId'], result['documentId'])
        self.assertEqual(self.client.get('/api/v1/warehouses/other/dispatch-documents/' + result['documentId']).status_code, 404)
        self.assertEqual(self.client.get(self.base + 'pick-tasks').json()['items'][0]['status'], 'completed')
        self.assertEqual(len(self.client.get(self.base + 'pick-assignees').json()['items']), 2)
        self.assertEqual(self.client.get(self.base + 'orders?search=not-found').json()['items'], [])
        self.assertEqual(self.client.get(self.base + 'orders?limit=0').status_code, 400)

    def test_legacy_hold_and_blocked_bins_cannot_be_allocated_twice(self):
        self.stock()
        self.post('inventory/reservations', {'idempotencyKey': uuid4().hex, 'skuId': self.skus[0].pk,
            'locationId': self.locations[0].pk, 'quantity': '4', 'orderReference': 'Legacy'})
        self.command(self.create(('7',)), 'allocate', status=409)
        self.stock('10', location=1)
        bin = self.locations[1].bin; bin.status = 'reserved'; bin.save()
        self.command(self.create(('7',)), 'allocate', status=409)
        self.command(self.create(('6',)), 'allocate')
        self.reconcile()
