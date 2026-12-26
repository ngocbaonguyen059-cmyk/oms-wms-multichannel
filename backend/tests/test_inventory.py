from copy import deepcopy
from decimal import Decimal

from django.db import IntegrityError, transaction
from django.db.models.deletion import ProtectedError
from django.test import Client, TestCase

from catalog.models import Bin, Layout, SKU, Unit
from identity.models import Organization, User, Warehouse, WarehouseMembership
from inventory.models import Balance, LedgerEntry, Location, PickTask, Receipt, Reservation, StockTransaction


class InventoryTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.org=Organization.objects.create(name='Logistics')
        cls.other_org=Organization.objects.create(name='Other company')
        cls.warehouse=Warehouse.objects.create(id='stock',name='Stock test',organization=cls.org)
        cls.foreign=Warehouse.objects.create(id='foreign',name='Foreign',organization=cls.other_org)
        cls.unit=Unit.objects.create(organization=cls.org,code='EA',name='Each')
        cls.sku=SKU.objects.create(organization=cls.org,code='SKU-1',name='Product',unit=cls.unit)
        cls.sku2=SKU.objects.create(organization=cls.org,code='SKU-2',name='Second product',unit=cls.unit)
        cls.foreign_unit=Unit.objects.create(organization=cls.other_org,code='EA',name='Each')
        cls.foreign_sku=SKU.objects.create(organization=cls.other_org,code='OTHER',name='Other',unit=cls.foreign_unit)
        cls.manager=User.objects.create_user('stock-manager@example.test',display_name='Manager')
        cls.operator=User.objects.create_user('stock-operator@example.test',display_name='Operator')
        cls.viewer=User.objects.create_user('stock-viewer@example.test',display_name='Viewer')
        for user,role in [(cls.manager,'manager'),(cls.operator,'operator'),(cls.viewer,'viewer')]:
            WarehouseMembership.objects.create(user=user,warehouse=cls.warehouse,role=role)
        cls.bin=Bin.objects.create(warehouse=cls.warehouse,code='A-01-1-1',zone='A',aisle='01',rack='rack',level=1,position=1)
        cls.bin2=Bin.objects.create(warehouse=cls.warehouse,code='A-01-1-2',zone='A',aisle='01',rack='rack',level=1,position=2)
        cls.receiving=Location.objects.create(warehouse=cls.warehouse,code='RECEIVING',kind='receiving')
        cls.transit=Location.objects.create(warehouse=cls.warehouse,code='TRANSIT',kind='transit')
        cls.location=Location.objects.create(warehouse=cls.warehouse,code='BIN-1',kind='bin',bin=cls.bin)
        cls.location2=Location.objects.create(warehouse=cls.warehouse,code='BIN-2',kind='bin',bin=cls.bin2)
        cls.foreign_location=Location.objects.create(warehouse=cls.foreign,code='RECEIVING',kind='receiving')
        cls.project={'version':1,'id':'project','name':'Stock layout','unit':'m','floors':[{'id':'floor','name':'Floor','width':20,'height':20,'outline':None,'items':[{'id':'rack','type':'rack','code':'R01','name':'Rack','x':1,'y':1,'width':4,'height':2,'rotation':0,'levels':2,'bays':3,'bins':2,'capacity':1}]}]}
        Layout.objects.create(warehouse=cls.warehouse,draft=cls.project,published=cls.project)

    def setUp(self):
        self.client.force_login(self.manager)
        self.base='/api/v1/warehouses/stock/inventory/'
        self.sequence=0

    def post(self,path,data,status=201):
        result=self.client.post(self.base+path,data,content_type='application/json')
        self.assertEqual(result.status_code,status,result.content)
        return result.json()

    def key(self):
        self.sequence+=1
        return f'test-key-{self.sequence:04}'

    def receipt(self,quantity='10',sku=None,code='GRN-001'):
        return self.post('receipts',{'code':code,'supplierReference':'SUP-01','lines':[{'skuId':(sku or self.sku).pk,'quantity':quantity}]})

    def receive(self,quantity='10'):
        receipt=self.receipt(quantity)
        entry=self.post(f'receipts/{receipt["id"]}/post',{'locationId':self.receiving.pk,'idempotencyKey':self.key()})
        return receipt,entry

    def move(self,quantity,source=None,target=None,status=201,key=None):
        return self.post('transfers',{'skuId':self.sku.pk,'sourceLocationId':(source or self.receiving).pk,
            'targetLocationId':(target or self.location).pk,'quantity':quantity,'reason':'Put away / move stock','idempotencyKey':key or self.key()},status)

    def hold(self,quantity='3',status=201):
        return self.post('reservations',{'skuId':self.sku.pk,'locationId':self.location.pk,'quantity':quantity,
            'orderReference':'ORDER-100','idempotencyKey':self.key()},status)

    def totals(self):
        result=self.client.get(self.base+'summary').json()['items']
        return next(r for r in result if r['skuId']==self.sku.pk)

    def test_receiving_putaway_transfer_and_exact_reconciliation(self):
        receipt,_=self.receive('10.125001')
        self.assertEqual(self.client.get(self.base+f'receipts/{receipt["id"]}').json()['status'],'posted')
        self.assertEqual(self.totals()['availableToIssue'],'0.000000')
        self.move('6.125001');self.move('2',self.location,self.transit)
        total=self.totals()
        self.assertEqual(total['onHand'],'10.125001')
        self.assertEqual(total['byKind'],{'bin':'4.125001','receiving':'4.000000','transit':'2.000000'})
        self.assertEqual(total['availableToIssue'],'4.125001')
        rows=self.client.get(self.base+f'ledger?binId={self.bin.pk}').json()['items']
        self.assertEqual(sum(Decimal(r['onHandDelta']) for r in rows),Decimal('4.125001'))
        self.assertEqual(rows[-1]['onHandAfter'],'4.125001')
        self.assertTrue(all(r['reason'] and r['actor']=='Manager' for r in rows))
        self.assertTrue(self.client.get(self.base+'reconcile').json()['consistent'])

    def test_receipt_retries_and_request_key_conflicts(self):
        receipt=self.receipt()
        data={'locationId':self.receiving.pk,'idempotencyKey':'receipt-request-001'}
        first=self.post(f'receipts/{receipt["id"]}/post',data)
        again=self.post(f'receipts/{receipt["id"]}/post',data,200)
        self.assertEqual(first['id'],again['id']);self.assertTrue(again['replayed'])
        self.post(f'receipts/{receipt["id"]}/post',{**data,'idempotencyKey':'receipt-request-002'},409)
        self.post(f'receipts/{receipt["id"]}/post',{**data,'locationId':self.transit.pk},409)
        self.assertEqual(StockTransaction.objects.count(),1)
        self.assertEqual(self.totals()['onHand'],'10.000000')

    def test_holds_available_stock_and_release_are_audited(self):
        self.receive();self.move('10');hold=self.hold('4')
        total=self.totals();self.assertEqual((total['onHand'],total['reserved'],total['availableToIssue']),('10.000000','4.000000','6.000000'))
        self.move('7',self.location,self.location2,409)
        self.hold('7',409)
        self.assertEqual(PickTask.objects.get().status,'pending')
        data={'reason':'Order cancelled','idempotencyKey':'release-request-001'}
        result=self.post(f'reservations/{hold["reservationId"]}/release',data)
        replay=self.post(f'reservations/{hold["reservationId"]}/release',data,200)
        self.assertEqual(result['id'],replay['id'])
        self.assertEqual(PickTask.objects.get().status,'cancelled')
        self.assertEqual(self.totals()['availableToIssue'],'10.000000')
        self.assertTrue(self.client.get(self.base+'reconcile').json()['consistent'])

    def test_counts_require_fresh_revision_reason_and_cannot_consume_holds(self):
        self.receive();self.move('10')
        snapshot=self.client.get(self.base+f'balances?binId={self.bin.pk}').json()['items'][0]
        hold=self.hold('4')
        data={'skuId':self.sku.pk,'locationId':self.location.pk,'countedQuantity':'8','expectedRevision':snapshot['revision'],
            'reason':'Cycle count CC-01','idempotencyKey':'count-request-001'}
        self.post('counts',data,409)
        data['expectedRevision']+=1
        entry=self.post('counts',data)
        self.assertEqual(entry['entries'][0]['onHandDelta'],'-2.000000')
        self.post('counts',data,200)
        self.assertEqual(self.totals()['availableToIssue'],'4.000000')
        self.post('counts',{**data,'idempotencyKey':'count-request-002','expectedRevision':data['expectedRevision']+1,'countedQuantity':'3'},409)
        self.post('adjustments',{'skuId':self.sku.pk,'locationId':self.location.pk,'delta':'1','reason':' ','idempotencyKey':self.key()},400)
        self.assertTrue(self.client.get(self.base+'reconcile').json()['consistent'])

    def test_adjustment_and_zero_difference_count_are_recorded(self):
        data={'skuId':self.sku.pk,'locationId':self.location.pk,'delta':'0.000001','reason':'Opening count','idempotencyKey':self.key()}
        self.post('adjustments',data)
        self.post('adjustments',{**data,'delta':'0','idempotencyKey':self.key()},400)
        self.post('counts',{'skuId':self.sku.pk,'locationId':self.location.pk,'countedQuantity':'0.000001','expectedRevision':1,
            'reason':'Count verified, no variance','idempotencyKey':self.key()})
        self.assertEqual(LedgerEntry.objects.count(),2)
        self.assertEqual(Balance.objects.get().revision,2)
        self.assertEqual(self.totals()['onHand'],'0.000001')

    def test_blocked_bin_transit_and_reserved_bin_are_not_available(self):
        self.receive();self.move('10')
        result=self.client.patch(self.base+f'bins/{self.bin.pk}/status',{'status':'blocked','reason':'Rack damaged'},content_type='application/json')
        self.assertEqual(result.status_code,200)
        self.assertEqual(self.totals()['availableToIssue'],'0.000000')
        self.hold('1',409)
        self.move('2',self.location,self.transit)
        self.move('1',self.transit,self.location,409)
        self.post('reservations',{'skuId':self.sku.pk,'locationId':self.transit.pk,'quantity':'1','orderReference':'ORDER','idempotencyKey':self.key()},409)
        self.bin.status='reserved';self.bin.save()
        self.assertEqual(self.totals()['availableToIssue'],'0.000000')

    def test_archive_protection_and_layout_publish_after_empty_archive(self):
        self.receive();self.move('10');hold=self.hold()
        self.post(f'bins/{self.bin.pk}/archive',{'reason':'Remove shelf'},409)
        self.post(f'reservations/{hold["reservationId"]}/release',{'reason':'Cancel pick','idempotencyKey':self.key()})
        self.post(f'bins/{self.bin.pk}/archive',{'reason':'Remove shelf'},409)
        self.move('10',self.location,self.transit)
        self.post(f'bins/{self.bin.pk}/archive',{'reason':'Empty shelf retired'},200)
        self.bin.refresh_from_db();self.assertFalse(self.bin.is_active)
        with self.assertRaises(ProtectedError):self.bin.delete()
        self.assertEqual(self.client.get(self.base+f'ledger?binId={self.bin.pk}').status_code,200)
        # The second active bin still protects the rack, even though it is empty.
        layout=Layout.objects.get(pk=self.warehouse.pk);layout.draft=deepcopy(self.project);layout.draft['floors'][0]['items']=[];layout.save()
        self.assertEqual(self.client.post('/api/v1/warehouses/stock/layout',{'expectedRevision':0},content_type='application/json').status_code,400)
        self.post(f'bins/{self.bin2.pk}/archive',{'reason':'Empty shelf retired'},200)
        self.assertEqual(self.client.post('/api/v1/warehouses/stock/layout',{'expectedRevision':0},content_type='application/json').status_code,200)

    def test_task_guard_is_independent_from_balance_guard(self):
        self.receive();self.move('10');hold=self.hold()
        # Simulate an inconsistent external task integration: task remains pending.
        Reservation.objects.filter(pk=hold['reservationId']).update(status='released')
        Balance.objects.filter(location=self.location).update(on_hand=0,reserved=0)
        self.post(f'bins/{self.bin.pk}/archive',{'reason':'Remove shelf'},409)
        self.assertFalse(self.client.get(self.base+'reconcile').json()['consistent'])

    def test_tenant_boundary_and_revocation(self):
        self.receive()
        self.move('1',self.receiving,self.foreign_location,404)
        self.post('adjustments',{'skuId':self.foreign_sku.pk,'locationId':self.location.pk,'delta':'1','reason':'Wrong company','idempotencyKey':self.key()},404)
        self.assertEqual(self.client.get('/api/v1/warehouses/foreign/inventory/summary').status_code,404)
        WarehouseMembership.objects.filter(user=self.manager).update(is_active=False)
        self.assertEqual(self.client.get(self.base+'ledger').status_code,404)
        self.post('transfers',{},404)

    def test_role_permissions_and_csrf(self):
        self.client.force_login(self.viewer)
        self.assertEqual(self.client.get(self.base+'summary').status_code,200)
        self.post('receipts',{},403)
        self.client.force_login(self.operator)
        self.receive();self.move('10')
        self.post('adjustments',{},403);self.post('counts',{},403)
        self.post('locations',{},403);self.post(f'bins/{self.bin.pk}/archive',{'reason':'x'},403)
        self.hold()
        client=Client(enforce_csrf_checks=True);client.force_login(self.manager)
        self.assertEqual(client.post(self.base+'transfers',{},content_type='application/json').status_code,403)

    def test_invalid_quantities_and_bad_receipt_are_atomic(self):
        for quantity in ['0','-1','NaN','Infinity','0.0000001','1000000000']:
            self.post('receipts',{'code':'BAD','lines':[{'skuId':self.sku.pk,'quantity':quantity}]},400)
        self.post('receipts',{'code':'BAD','lines':[{'skuId':self.sku.pk,'quantity':'1'},{'skuId':self.foreign_sku.pk,'quantity':'1'}]},404)
        self.assertEqual(Receipt.objects.count(),0)
        self.post('receipts',{'code':'BAD','lines':[{'skuId':self.sku.pk,'quantity':'1'},{'skuId':self.sku.pk,'quantity':'2'}]},400)
        self.assertEqual(Receipt.objects.count(),0)

    def test_failed_destination_rolls_back_transfer_and_history(self):
        self.receive('999999999.999999');self.move('999999999.999999')
        self.post('adjustments',{'skuId':self.sku.pk,'locationId':self.location2.pk,'delta':'1','reason':'Opening','idempotencyKey':self.key()})
        before=StockTransaction.objects.count()
        self.move('1',self.location2,self.location,400)
        self.assertEqual(StockTransaction.objects.count(),before)
        self.assertEqual(Balance.objects.get(location=self.location2).on_hand,1000000)
        self.assertTrue(self.client.get(self.base+'reconcile').json()['consistent'])

    def test_history_is_append_only_and_balances_have_database_guards(self):
        self.receive()
        entry=LedgerEntry.objects.get()
        with self.assertRaises(ValueError):entry.delete()
        with self.assertRaises(ValueError):LedgerEntry.objects.all().update(on_hand_delta=0)
        with self.assertRaises(ValueError):StockTransaction.objects.all().delete()
        with self.assertRaises(IntegrityError),transaction.atomic():
            Balance.objects.filter(pk=entry.balance_id).update(reserved=999999999)

    def test_location_creation_rejects_foreign_bin_and_duplicate(self):
        self.post('locations',{'kind':'transit','code':'PACKING'})
        self.post('locations',{'kind':'transit','code':'packing'},409)
        self.post('locations',{'kind':'receiving','code':'BAD','binId':self.bin.pk},400)
        self.post('locations',{'kind':'bin','code':'BAD','binId':self.bin.pk},409)
        other=Bin.objects.create(warehouse=self.foreign,code='BIN',zone='A',aisle='01',rack='r',level=1,position=1)
        self.post('locations',{'kind':'bin','code':'OTHER','binId':other.pk},404)

    def test_pagination_and_stale_session(self):
        self.receive();self.move('1')
        page=self.client.get(self.base+'ledger?limit=1&offset=1').json()
        self.assertEqual(len(page['items']),1)
        self.assertEqual(self.client.get(self.base+'balances?limit=999').status_code,400)
        self.assertEqual(self.client.get(self.base+'summary',HTTP_X_OMS_USER='invalid').status_code,409)

    def test_multiline_receipt_is_all_or_nothing(self):
        self.post('adjustments',{'skuId':self.sku2.pk,'locationId':self.receiving.pk,'delta':'999999999.999999','reason':'Opening stock','idempotencyKey':self.key()})
        receipt=self.post('receipts',{'code':'MULTI','lines':[{'skuId':self.sku.pk,'quantity':'2'},{'skuId':self.sku2.pk,'quantity':'1'}]})
        before=StockTransaction.objects.count()
        self.post(f'receipts/{receipt["id"]}/post',{'locationId':self.receiving.pk,'idempotencyKey':self.key()},400)
        self.assertFalse(Balance.objects.filter(sku=self.sku).exists())
        self.assertEqual(Receipt.objects.get(pk=receipt['id']).status,'draft')
        self.assertEqual(StockTransaction.objects.count(),before)

    def test_transaction_drilldown_and_bin_status_history(self):
        receipt,entry=self.receive()
        details=self.client.get(self.base+f'transactions/{entry["id"]}').json()
        self.assertEqual(details['receiptId'],receipt['id'])
        self.assertEqual(details['actorId'],self.manager.pk)
        result=self.client.patch(self.base+f'bins/{self.bin.pk}/status',{'status':'blocked','reason':'Safety inspection'},content_type='application/json')
        self.assertEqual(result.status_code,200)
        self.assertEqual(self.client.get(self.base+f'bins/{self.bin.pk}/events').json()['items'][0]['reason'],'Safety inspection')
