"""Real HTTP/CSRF smoke test in a disposable SQLite DB. Never touches live stock.

Run from backend with the existing virtualenv Python:
    python tests/smoke_inventory_http.py
"""
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT=Path(__file__).resolve().parents[1]


def main(extra_flow=None):
    with tempfile.TemporaryDirectory(prefix='stock-smoke-', dir=ROOT) as folder:
        env=os.environ.copy()
        for key in list(env):
            if key.startswith('POSTGRES_'):env.pop(key)
        env.update(OMS_ENV='development', OMS_SQLITE_PATH=str(Path(folder)/'smoke.sqlite3'), OMS_SMOKE_PASSWORD=secrets.token_urlsafe(24))
        flags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0
        def manage(*args):
            result=subprocess.run([sys.executable,'manage.py',*args],cwd=ROOT,env=env,creationflags=flags,capture_output=True,text=True)
            if result.returncode:raise RuntimeError(result.stderr)
        manage('migrate','--noinput')
        manage('shell','-c',"import os; from identity.models import User, Organization, Warehouse; org=Organization.objects.create(name='HTTP smoke'); Warehouse.objects.create(id='stock-smoke',name='Smoke',organization=org); User.objects.create_superuser('smoke@example.test',os.environ['OMS_SMOKE_PASSWORD'],display_name='Smoke manager')")
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
        with (Path(folder)/'server.log').open('w') as log:
            server=subprocess.Popen([sys.executable,'manage.py','runserver',f'127.0.0.1:{port}','--noreload'],cwd=ROOT,env=env,creationflags=flags,stdout=log,stderr=log)
            try:
                root=f'http://127.0.0.1:{port}/api/v1/'
                client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
                csrf=''
                def api(path,method='GET',data=None,status=200):
                    headers={'Content-Type':'application/json','X-CSRFToken':csrf}
                    req=urllib.request.Request(root+path,method=method,headers=headers,data=json.dumps(data).encode() if data is not None else None)
                    try:
                        with client.open(req,timeout=5) as res:
                            code=res.status;body=json.load(res)
                    except urllib.error.HTTPError as error:
                        code=error.code;body=json.load(error)
                    assert code==status,(path,code,body)
                    return body
                for _ in range(100):
                    try:
                        session=api('auth/session');break
                    except (urllib.error.URLError,ConnectionError):time.sleep(.1)
                else:raise RuntimeError('Smoke server did not start.')
                csrf=session['csrfToken']
                session=api('auth/login','POST',{'email':'smoke@example.test','password':env['OMS_SMOKE_PASSWORD']})
                csrf=session['csrfToken']
                wh='warehouses/stock-smoke/'
                unit=api(wh+'units','POST',{'code':'EA','name':'Each'},201)
                sku=api(wh+'skus','POST',{'code':'SMOKE','name':'Product','unit':unit['id']},201)
                project=json.loads((ROOT/'tests/fixtures/editor-layouts.json').read_text())[0]
                api(wh+'layout','PUT',{'expectedRevision':0,'project':project})
                api(wh+'layout','POST',{'expectedRevision':1})
                rack=next(i for i in project['floors'][0]['items'] if i['type']=='rack')
                bin=api(wh+'bins','POST',{'code':'A-01-1-1','zone':'A','aisle':'01','rack':rack['id'],'level':1,'position':1,'status':'available'},201)
                inv=wh+'inventory/'
                receiving=api(inv+'locations','POST',{'kind':'receiving','code':'RECEIVING'},201)
                location=api(inv+'locations','POST',{'kind':'bin','code':'A-01-1-1','binId':bin['id']},201)
                receipt=api(inv+'receipts','POST',{'code':'GRN-001','lines':[{'skuId':sku['id'],'quantity':'10'}]},201)
                post={'locationId':receiving['id'],'idempotencyKey':'http-receive-001'}
                first=api(inv+f'receipts/{receipt["id"]}/post','POST',post,201)
                repeated=api(inv+f'receipts/{receipt["id"]}/post','POST',post)
                assert repeated['id']==first['id'] and repeated['replayed']
                api(inv+'transfers','POST',{'skuId':sku['id'],'sourceLocationId':receiving['id'],'targetLocationId':location['id'],'quantity':'6','reason':'Put away','idempotencyKey':'http-transfer-001'},201)
                api(inv+'reservations','POST',{'skuId':sku['id'],'locationId':location['id'],'quantity':'2','orderReference':'ORDER-01','idempotencyKey':'http-reserve-001'},201)
                api(inv+'counts','POST',{'skuId':sku['id'],'locationId':location['id'],'countedQuantity':'5','expectedRevision':2,'reason':'Cycle count variance','idempotencyKey':'http-count-001'},201)
                api(inv+f'bins/{bin["id"]}/archive','POST',{'reason':'Cannot remove stocked bin'},409)
                total=api(inv+'summary')['items'][0]
                assert (total['onHand'],total['reserved'],total['availableToIssue'])==('9.000000','2.000000','3.000000'),total
                assert total['byKind']=={'bin':'5.000000','receiving':'4.000000','transit':'0.000000'},total
                ledger=api(inv+f'ledger?binId={bin["id"]}')['items']
                assert ledger[-1]['onHandAfter']=='5.000000'
                assert api(inv+'reconcile')['consistent']
                print('PASS: HTTP login/CSRF, published rack/bin, receive/retry, putaway, reserve, count, bin protection, ledger and warehouse reconciliation.')
                if extra_flow:
                    extra_flow(api, wh, sku, location)
            finally:
                # Windows venv python.exe can be a launcher with a child Python.
                # Stop only this newly-created test process tree, not every Python.
                if os.name == 'nt' and server.poll() is None:
                    subprocess.run(['taskkill', '/PID', str(server.pid), '/T', '/F'],
                                   creationflags=flags, capture_output=True, check=True)
                elif server.poll() is None:
                    server.terminate()
                try:server.wait(timeout=10)
                except subprocess.TimeoutExpired:server.kill();server.wait(timeout=5)


if __name__=='__main__':main()
