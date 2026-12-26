import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthStore } from '../auth-store.js';
import { createAuthService } from '../auth-service.js';

function fixture(options) {
  const records = new Map();
  const service = createAuthService({
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key)
  });
  const users = [], changes = [];
  let notify;
  const store = createAuthStore({
    warehouseId: 'hcm',
    onLayoutChanged: () => changes.push('hcm'),
    onError: assert.fail,
    ...options
  }, {...service, watchChanges: listener => { notify = listener; }});
  store.subscribe(user => users.push(user?.id ?? null));
  return {store, service, users, changes, notify: event => notify(event)};
}

const credentials = {displayName:'Tester', email:'tester@example.test', password:'mock-test-only'};

test('store observes a completed transfer once and publishes no change on Cancel', async () => {
  const {store, service, users} = fixture();
  await store.initialize();
  const saved = await service.loadLayout('hcm');
  await service.saveLayout({id:'hcm', project:{...saved.project, name:'Guest plan'}});
  assert.equal(await store.signUp(credentials, () => 'cancel'), null);
  assert.deepEqual(users, [null]);
  const user = await store.signUp(credentials, () => 'move');
  assert.deepEqual(users, [null, user.id]);
  assert.equal((await service.loadLayout('hcm', user.id)).project.name, 'Guest plan');
  await store.logOut();
  assert.deepEqual(users, [null, user.id, null]);
  assert.equal(store.currentUser, null);
});

test('store filters external layout changes by account and warehouse and reopens on external logout', async () => {
  const {store, service, changes, notify} = fixture();
  await store.initialize();
  const user = await store.signUp(credentials, () => assert.fail('unexpected transfer'));
  for (const [id, userId] of [['hcm',null],['dan',user.id],['hcm',user.id]]) {
    notify({type:'layout', id, userId});
  }
  assert.deepEqual(changes, ['hcm']);
  const switched = new Promise(resolve => store.subscribe(resolve));
  await service.logOut(user.id);
  notify({type:'session'});
  assert.equal(await switched, null);
  assert.equal(store.currentUser, null);
});

test('dashboard sign-in preserves every guest layout when no warehouse is selected', async () => {
  let selected = 'all';
  const {store, service} = fixture({warehouseId: () => selected});
  await store.initialize();
  const ids = ['hcm', 'han', 'dan'];
  const guestLayouts = [];
  for (const id of ids) {
    const {project} = await service.loadLayout(id);
    const {raw} = await service.saveLayout({id, project:{...project, name:'Guest '+id}});
    guestLayouts.push(raw);
  }
  const noTransfer = () => assert.fail('Expected no guest transfer without a warehouse');
  await store.signUp(credentials, noTransfer);
  assert.deepEqual(await service.loadLayouts(), []);
  await store.logOut();
  selected = null;
  await store.logIn(credentials, noTransfer);
  await store.logOut();
  for (const [index,id] of ids.entries()) {
    assert.equal((await service.loadLayout(id, null)).raw, guestLayouts[index]);
  }
});

test('dashboard uses the warehouse selected at sign-in and tracks later selection changes', async () => {
  let selected = 'hcm';
  const refreshed = [];
  const {store,service,notify} = fixture({
    warehouseId: () => selected,
    onLayoutChanged: () => refreshed.push(selected)
  });
  await store.initialize();
  for (const id of ['dan','hcm']) {
    const {project} = await service.loadLayout(id);
    await service.saveLayout({id, project:{...project,name:'Guest '+id}});
  }
  selected = 'dan';
  const user = await store.signUp(credentials, () => 'move');
  assert.equal((await service.loadLayout('dan',user.id)).project.name, 'Guest dan');
  assert.deepEqual((await service.loadLayouts()).map(record=>record.id), ['dan']);
  const change = id => notify({type:'layout',id,userId:user.id});
  change('hcm');
  change('dan');
  selected = 'hcm';
  change('dan');
  change('hcm');
  assert.deepEqual(refreshed, ['dan','hcm']);
  await store.logOut();
  assert.equal((await service.loadLayout('hcm',null)).project.name, 'Guest hcm');
});
