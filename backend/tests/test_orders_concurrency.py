from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from django.db import close_old_connections
from django.test import Client, TransactionTestCase

from inventory.models import Balance, Reservation, StockTransaction
from orders.models import DispatchDocument
from . import test_orders


class OrderConcurrencyTests(TransactionTestCase):
    post = test_orders.OrderTests.post
    stock = test_orders.OrderTests.stock
    create = test_orders.OrderTests.create
    command = test_orders.OrderTests.command
    prepare = test_orders.OrderTests.prepare
    reconcile = test_orders.OrderTests.reconcile

    def setUp(self):
        test_orders.fixtures(self)
        self.stock()
        second = Client(); second.force_login(self.manager)
        self.clients = [self.client, second]

    def concurrent(self, paths, payloads):
        barrier = Barrier(2)
        def run(index):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                result = self.clients[index].post(self.base + paths[index], payloads[index], content_type='application/json')
                return result.status_code, result.json()
            finally:
                close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(run, range(2)))

    def test_two_orders_cannot_reserve_the_same_last_stock(self):
        orders = [self.create(('7',)), self.create(('7',))]
        paths = [f'orders/{order["id"]}/allocate' for order in orders]
        commands = [{'expectedRevision': order['revision'], 'idempotencyKey': uuid4().hex} for order in orders]
        results = self.concurrent(paths, commands)
        self.assertTrue(all(code in (201, 409) for code, body in results), results)
        self.assertLessEqual(sum(code == 201 for code, body in results), 1)
        if not any(code == 201 for code, body in results):
            self.post(paths[0], commands[0])
        self.assertEqual(Balance.objects.get().reserved, 7000000)
        self.assertEqual(Reservation.objects.filter(status='active').count(), 1)
        self.reconcile()

    def dispatch_twice(self, same_key):
        order, shipment = self.prepare(self.create())
        path = f'orders/{order["id"]}/shipments/{shipment}/dispatch'
        commands = [{'expectedRevision': order['revision'], 'idempotencyKey': uuid4().hex,
                     'carrier': 'Carrier', 'trackingReference': 'TRACK'} for _ in range(2)]
        if same_key:
            commands[1] = commands[0].copy()
        results = self.concurrent([path, path], commands)
        self.assertTrue(all(code in (200, 201, 409) for code, body in results), results)
        self.assertLessEqual(sum(code == 201 for code, body in results), 1)
        if not any(code in (200, 201) for code, body in results):
            self.post(path, commands[0])
        self.assertEqual(DispatchDocument.objects.count(), 1)
        self.assertEqual(StockTransaction.objects.filter(kind='order_dispatch').count(), 1)
        self.assertEqual(sum(Balance.objects.values_list('on_hand', flat=True)), 0)
        self.assertEqual(sum(Balance.objects.values_list('reserved', flat=True)), 0)
        self.reconcile()

    def test_double_dispatch_same_request_creates_one_document(self):
        self.dispatch_twice(True)

    def test_double_dispatch_different_requests_still_creates_one_document(self):
        self.dispatch_twice(False)
