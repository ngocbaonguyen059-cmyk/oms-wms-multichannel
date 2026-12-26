from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from django.db import close_old_connections
from django.test import Client, TransactionTestCase

from catalog.models import Bin, SKU, Unit
from identity.models import Organization, User, Warehouse, WarehouseMembership
from inventory.models import Balance, Location, StockTransaction


class StockConcurrencyTests(TransactionTestCase):
    def setUp(self):
        org=Organization.objects.create(name='Concurrent stock')
        self.wh=Warehouse.objects.create(id='concurrent-stock',name='Concurrent stock',organization=org)
        unit=Unit.objects.create(organization=org,code='EA',name='Each')
        self.sku=SKU.objects.create(organization=org,code='SKU',name='Product',unit=unit)
        bin=Bin.objects.create(warehouse=self.wh,code='A-1',zone='A',aisle='01',rack='r',level=1,position=1)
        self.source=Location.objects.create(warehouse=self.wh,code='A-1',kind='bin',bin=bin)
        self.target=Location.objects.create(warehouse=self.wh,code='TRANSIT',kind='transit')
        self.clients=[]
        for n in range(2):
            user=User.objects.create_user(f'stock{n}@example.test',display_name=f'Manager {n}')
            WarehouseMembership.objects.create(user=user,warehouse=self.wh,role='manager')
            client=Client();client.force_login(user);self.clients.append(client)
        self.base='/api/v1/warehouses/concurrent-stock/inventory/'
        response=self.clients[0].post(self.base+'adjustments',{'skuId':self.sku.pk,'locationId':self.source.pk,'delta':'10','reason':'Initial count','idempotencyKey':'opening-balance-001'},content_type='application/json')
        self.assertEqual(response.status_code,201,response.content)

    def concurrent(self,path,payloads):
        barrier=Barrier(2)
        def execute(index):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                result=self.clients[index].post(self.base+path,payloads[index],content_type='application/json')
                return result.status_code
            finally:
                close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(execute,range(2)))

    def test_simultaneous_transfers_cannot_overdraw(self):
        payload={'skuId':self.sku.pk,'sourceLocationId':self.source.pk,'targetLocationId':self.target.pk,'quantity':'7','reason':'Move to staging'}
        commands=[{**payload,'idempotencyKey':f'concurrent-transfer-{n}'} for n in range(2)]
        results=self.concurrent('transfers',commands)
        self.assertTrue(all(code in (201,409) for code in results),results)
        self.assertLessEqual(results.count(201),1)
        if 201 not in results:
            self.assertEqual(self.clients[0].post(self.base+'transfers',commands[0],content_type='application/json').status_code,201)
        source=Balance.objects.get(location=self.source)
        self.assertEqual(source.on_hand,3000000)
        self.assertEqual(Balance.objects.get(location=self.target).on_hand,7000000)
        self.assertTrue(self.clients[0].get(self.base+'reconcile').json()['consistent'])

    def test_simultaneous_reservations_cannot_double_allocate(self):
        payload={'skuId':self.sku.pk,'locationId':self.source.pk,'quantity':'7','orderReference':'ORDER'}
        commands=[{**payload,'idempotencyKey':f'concurrent-hold-{n}'} for n in range(2)]
        results=self.concurrent('reservations',commands)
        self.assertTrue(all(code in (201,409) for code in results),results)
        self.assertLessEqual(results.count(201),1)
        if 201 not in results:
            self.assertEqual(self.clients[0].post(self.base+'reservations',commands[0],content_type='application/json').status_code,201)
        source=Balance.objects.get(location=self.source)
        self.assertEqual((source.on_hand,source.reserved),(10000000,7000000))
        self.assertTrue(self.clients[0].get(self.base+'reconcile').json()['consistent'])

    def test_simultaneous_same_request_applies_once(self):
        payload={'skuId':self.sku.pk,'sourceLocationId':self.source.pk,'targetLocationId':self.target.pk,'quantity':'2','reason':'Move','idempotencyKey':'same-request-001'}
        results=self.concurrent('transfers',[payload,payload])
        self.assertTrue(all(code in (200,201,409) for code in results),results)
        retry=self.clients[0].post(self.base+'transfers',payload,content_type='application/json')
        self.assertIn(retry.status_code,(200,201))
        self.assertEqual(Balance.objects.get(location=self.source).on_hand,8000000)
        self.assertEqual(StockTransaction.objects.filter(idempotency_key='same-request-001').count(),1)
