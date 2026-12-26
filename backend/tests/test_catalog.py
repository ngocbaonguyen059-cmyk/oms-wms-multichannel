from copy import deepcopy
from django.test import TestCase
from identity.models import User, Organization, Warehouse, WarehouseMembership
from catalog.models import LayoutVersion, Unit, Bin


class CatalogTests(TestCase):
    def setUp(self):
        self.org = Organization.objects.create(name='Company')
        self.wh = Warehouse.objects.create(id='test', name='Test', organization=self.org)
        self.user = User.objects.create_user('manager@example.test', 'test-password', display_name='Manager')
        self.membership = WarehouseMembership.objects.create(user=self.user, warehouse=self.wh, role='manager')
        self.client.force_login(self.user)
        self.base = '/api/v1/warehouses/test/'
        self.project = {'version':1,'id':'project','name':'Test','unit':'m','floors':[{'id':'floor','name':'Ground','width':40,'height':30,'items':[{'id':'rack','code':'R01','name':'Rack','type':'rack','x':1,'y':1,'width':5,'height':2,'rotation':0,'levels':2,'bays':3,'bins':2,'capacity':1}]}]}

    def save(self, revision=0, project=None):
        return self.client.put(self.base+'layout', {'expectedRevision':revision,'project':project or self.project}, content_type='application/json')

    def publish(self, revision):
        return self.client.post(self.base+'layout', {'expectedRevision':revision}, content_type='application/json')

    def test_draft_publish_and_conflicting_managers(self):
        self.assertEqual(self.save().status_code,200)
        self.assertIsNone(self.client.get(self.base+'layout').json()['published'])
        second=User.objects.create_user('second@example.test',display_name='Second')
        WarehouseMembership.objects.create(user=second,warehouse=self.wh,role='manager')
        self.client.force_login(second)
        self.assertEqual(self.save().status_code,409)
        self.assertEqual(self.publish(0).status_code,409)
        self.assertEqual(self.publish(1).status_code,200)
        updated=deepcopy(self.project);updated['name']='New draft'
        self.assertEqual(self.save(2,updated).status_code,200)
        data=self.client.get(self.base+'layout').json()
        self.assertEqual(data['published']['name'],'Test')
        self.assertEqual(data['draft']['name'],'New draft')
        self.assertEqual(LayoutVersion.objects.count(),3)
        self.assertEqual(self.client.get(self.base+'versions?revision=1').json()['project']['name'],'Test')

    def test_permissions_and_isolation(self):
        self.save();self.publish(1)
        self.membership.role='viewer';self.membership.save()
        self.assertEqual(self.save(2).status_code,403)
        self.assertIsNone(self.client.get(self.base+'layout').json()['draft'])
        self.assertEqual(self.client.get(self.base+'versions').status_code,403)
        other=Warehouse.objects.create(id='other',name='Other',organization=self.org)
        self.assertEqual(self.client.get('/api/v1/warehouses/other/units').status_code,404)
        self.membership.is_active=False;self.membership.save()
        self.assertEqual(self.client.get(self.base+'layout').status_code,404)

    def test_catalog_validation_and_bin_preservation(self):
        unit=self.client.post(self.base+'units',{'code':'ea','name':'Each'},content_type='application/json')
        self.assertEqual(unit.status_code,201)
        self.assertEqual(self.client.post(self.base+'units',{'code':'EA','name':'Each'},content_type='application/json').status_code,409)
        self.assertEqual(self.client.post(self.base+'skus',{'code':'SKU-1','name':'Product','unit':unit.json()['id']},content_type='application/json').status_code,201)
        org=Organization.objects.create(name='Other');foreign=Unit.objects.create(organization=org,code='BOX',name='Box')
        self.assertEqual(self.client.post(self.base+'skus',{'code':'SKU-2','name':'Product','unit':foreign.pk},content_type='application/json').status_code,400)
        self.save();self.publish(1)
        data={'code':'A-1','zone':'A','aisle':'01','rack':'rack','level':1,'position':1,'status':'partial'}
        self.assertEqual(self.client.post(self.base+'bins',data,content_type='application/json').status_code,201)
        changed=deepcopy(self.project);changed['floors'][0]['items']=[]
        self.assertEqual(self.save(2,changed).status_code,200)
        self.assertEqual(self.publish(3).status_code,400)
        self.assertEqual(Bin.objects.count(),1)

    def test_malformed_layout_and_admin_warehouse_creation(self):
        bad=deepcopy(self.project);bad['floors'][0]['items'][0]['width']=-2
        self.assertEqual(self.save(project=bad).status_code,400)
        self.assertEqual(self.client.post('/api/v1/warehouse-setup',{},content_type='application/json').status_code,403)
        self.user.is_superuser=True;self.user.save()
        data={'id':'new','name':'New','organization':self.org.pk}
        self.assertEqual(self.client.post('/api/v1/warehouse-setup',data,content_type='application/json').status_code,201)
        self.assertEqual(self.client.post('/api/v1/warehouse-setup',data,content_type='application/json').status_code,409)

    def test_invalid_payloads_and_geometry_do_not_create_versions(self):
        for change in ['missing-id','unsafe-id','missing-name','outside','collision','bad-shape','crossed-outline']:
            bad=deepcopy(self.project)
            floor=bad['floors'][0]
            if change=='missing-id':del bad['id']
            if change=='unsafe-id':floor['items'][0]['id']='"><script>'
            if change=='missing-name':del floor['name']
            if change=='outside':floor['items'][0]['x']=40
            if change=='collision':
                second=deepcopy(floor['items'][0]);second.update(id='rack2',code='R02');floor['items'].append(second)
            if change=='bad-shape':floor['shape']={'cells':[[0,0]],'cellSize':40,'origin':{'x':0,'y':0},'displayUnit':'m','dimensions':[]}
            if change=='crossed-outline':floor['outline']=[[0,0],[40,30],[0,30],[40,0]]
            self.assertEqual(self.save(project=bad).status_code,400,change)
        self.assertEqual(self.client.put(self.base+'layout',[],content_type='application/json').status_code,400)
        self.assertEqual(self.client.get(self.base+'versions?revision=bad').status_code,400)
        self.assertEqual(LayoutVersion.objects.count(),0)

    def test_square_cell_dimensions_and_hidden_labels(self):
        project=deepcopy(self.project)
        project['floors'][0]['shape']={'cells':[[0,0]],'cellSize':20,'origin':{'x':0,'y':0},'displayUnit':'m','dimensions':[{'edgeId':'e_0_0_1_0','value':20,'visible':False},{'edgeId':'e_1_0_1_1','value':20}]}
        self.assertEqual(self.save(project=project).status_code,200)
        project['floors'][0]['shape']['dimensions'][1]['value']=25
        self.assertEqual(self.save(1,project).status_code,400)

    def test_csrf_and_bin_identity_survive_rack_move(self):
        from django.test import Client
        browser=Client(enforce_csrf_checks=True);browser.force_login(self.user)
        self.assertEqual(browser.put(self.base+'layout',{'project':self.project,'expectedRevision':0},content_type='application/json').status_code,403)
        self.save();self.publish(1)
        data={'code':'A-1','zone':'A','aisle':'01','rack':'rack','level':1,'position':1,'status':'reserved'}
        row=self.client.post(self.base+'bins',data,content_type='application/json').json()
        data['code']='A-2'
        self.assertEqual(self.client.post(self.base+'bins',data,content_type='application/json').status_code,409)
        self.project['floors'][0]['items'][0]['x']=10
        self.assertEqual(self.save(2).status_code,200)
        self.assertEqual(self.publish(3).status_code,200)
        self.assertEqual(Bin.objects.get(pk=row['id']).status,'reserved')

    def test_restore_creates_new_revision_without_republishing(self):
        self.save();self.publish(1)
        self.project['name']='Edited'
        self.save(2)
        result=self.client.put(self.base+'layout',{'expectedRevision':3,'restoreRevision':1},content_type='application/json')
        self.assertEqual(result.status_code,200)
        self.assertEqual(result.json()['revision'],4)
        self.assertEqual(result.json()['draft']['name'],'Test')
        self.assertEqual(LayoutVersion.objects.get(revision=4).action,'restore')
        self.assertEqual(self.client.put(self.base+'layout',{'expectedRevision':3,'restoreRevision':1},content_type='application/json').status_code,409)
        self.assertEqual(self.client.get(self.base+'layout').json()['published']['name'],'Test')

    def test_read_does_not_create_layout_and_stale_session_cannot_write(self):
        from catalog.models import Layout
        self.assertEqual(self.client.get(self.base+'layout').status_code,200)
        self.assertEqual(Layout.objects.count(),0)
        response=self.client.put(self.base+'layout',{'project':self.project,'expectedRevision':0},content_type='application/json',HTTP_X_OMS_USER='9999')
        self.assertEqual(response.status_code,409)
        self.assertEqual(Layout.objects.count(),0)

    def test_accepts_editor_exports_including_l_u_and_feet(self):
        import json
        from pathlib import Path
        projects=json.loads((Path(__file__).parent/'fixtures'/'editor-layouts.json').read_text())
        for index,project in enumerate(projects):
            result=self.save(index,project)
            self.assertEqual(result.status_code,200,result.content)
