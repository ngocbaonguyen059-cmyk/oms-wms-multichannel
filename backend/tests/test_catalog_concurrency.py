from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from django.db import close_old_connections
from django.test import Client, TransactionTestCase

from catalog.models import Layout, LayoutVersion
from identity.models import Organization, User, Warehouse, WarehouseMembership


class LayoutConcurrencyTests(TransactionTestCase):
    def test_simultaneous_managers_never_overwrite_each_other(self):
        org = Organization.objects.create(name='Concurrent test')
        warehouse = Warehouse.objects.create(id='concurrent', name='Concurrent', organization=org)
        Layout.objects.create(warehouse=warehouse)
        browsers=[]
        for n in range(2):
            user = User.objects.create_user(f'writer{n}@example.test', display_name=f'Writer {n}')
            WarehouseMembership.objects.create(user=user, warehouse=warehouse, role='manager')
            client = Client();client.force_login(user);browsers.append(client)
        project = {'version':1,'id':'project','unit':'m','name':'Original','floors':[{'id':'floor','name':'Ground','width':40,'height':30,'outline':None,'items':[]}]}
        barrier=Barrier(2)

        def write(index):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                response = browsers[index].put('/api/v1/warehouses/concurrent/layout', {'expectedRevision':0,'project':{**project,'name':f'Writer {index}'}}, content_type='application/json')
                return response.status_code
            finally:
                close_old_connections()

        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(write,range(2)))
        self.assertTrue(all(status in (200,409) for status in results), results)
        self.assertLessEqual(results.count(200),1)
        # SQLite can reject both lock upgrades; a deliberate retry must succeed.
        if 200 not in results:
            self.assertEqual(browsers[0].put('/api/v1/warehouses/concurrent/layout',{'expectedRevision':0,'project':project},content_type='application/json').status_code,200)
        self.assertEqual(Layout.objects.get(pk=warehouse.pk).revision,1)
        self.assertEqual(LayoutVersion.objects.count(),1)
        self.assertEqual(browsers[1].put('/api/v1/warehouses/concurrent/layout',{'expectedRevision':0,'project':project},content_type='application/json').status_code,409)
