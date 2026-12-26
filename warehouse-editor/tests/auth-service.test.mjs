import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthError,createAuthService } from '../auth-service.js';
import { loadBinRegister,saveBin,binKey } from '../../src/bin-store.js';
import { layoutKey } from '../repository.js';
import { STORAGE_KEY } from '../model.js';

function fixture(){
  const records = new Map();
  const storage = {
    getItem:k=>records.get(k)??null,
    setItem:(k,v)=>records.set(k,String(v)),
    removeItem:k=>records.delete(k)
  };
  return {records,storage,auth:createAuthService(storage)};
}
const account = {displayName:' Alice ',email:'ALICE@example.com',password:'mock-only-one'};
const rejectsCode = code => e=>e instanceof AuthError && e.code===code;

test('credentials are normalized, salted, and excluded from every returned user',async()=>{
  const {records,storage,auth}=fixture();
  await assert.rejects(auth.signUp({...account,displayName:' '}),rejectsCode('INVALID_NAME'));
  await assert.rejects(auth.signUp({...account,email:'a'}),rejectsCode('INVALID_EMAIL'));
  await assert.rejects(auth.signUp({...account,password:'short'}),rejectsCode('INVALID_PASSWORD'));
  const first=await auth.signUp(account);
  assert.deepEqual(Object.keys(first).sort(),['displayName','email','id']);
  assert.equal(first.displayName,'Alice'); assert.equal(first.email,'alice@example.com');
  assert.deepEqual(await createAuthService(storage).getCurrentUser(),first);
  await auth.logOut(first.id);
  await assert.rejects(auth.signUp({...account,email:' ALICE@example.com '}), {message:'This email is already registered'});
  for (const input of [{...account,password:'bad password'},{email:'unknown@example.com',password:account.password}])
    await assert.rejects(auth.logIn(input), {name:'AuthError',message:'Incorrect email or password'});
  assert.deepEqual(await auth.logIn(account),first);
  await auth.logOut();
  await auth.signUp({...account,email:'another@example.com'});
  const table=[...records.values()].map(raw=>{try{return JSON.parse(raw);}catch{return null;}}).find(Array.isArray);
  assert.notEqual(table[0].salt,table[1].salt);
  assert.notEqual(table[0].hash,table[1].hash);
  assert.equal(JSON.stringify([...records.values()]).includes(account.password),false);
});

test('the untouched sample needs no transfer and edited account drawings are isolated',async()=>{
  const {auth,storage}=fixture();
  const sample=await auth.loadLayout('hcm');
  const first=await auth.signUp(account,{warehouseId:'hcm',chooseGuestAction:()=>assert.fail('unexpected transfer')});
  const a=await auth.loadLayout('hcm',first.id);
  assert.notEqual(a.project.id,sample.project.id);
  a.project.name='Alice cold store';
  const saved=await auth.saveLayout({id:'hcm',project:a.project,expectedUserId:first.id,expectedRaw:a.raw});
  await assert.rejects(auth.saveLayout({id:'hcm',project:a.project,expectedRaw:a.raw}),rejectsCode('CONFLICT'));
  const oldAdapter=auth.getWarehouseStorage(first.id);
  await auth.logOut();
  assert.equal((await auth.loadLayout('hcm',null)).project.id,sample.project.id);
  assert.throws(()=>oldAdapter.setItem(layoutKey('hcm'),'x'),rejectsCode('SESSION_CHANGED'));
  const second=await auth.signUp({...account,email:'bob@example.com'});
  assert.deepEqual(await auth.loadLayouts(),[]);
  await assert.rejects(auth.saveLayout({id:'hcm',project:a.project,expectedUserId:first.id}),rejectsCode('SESSION_CHANGED'));
  await auth.deleteLayout('hcm',second.id);
  await auth.logOut(); await auth.logIn(account);
  assert.equal((await createAuthService(storage).loadLayouts())[0].raw,saved.raw);
  await auth.deleteLayout('hcm');
  assert.deepEqual(await auth.loadLayouts(),[]);
});

test('cancel preserves a guest and move transfers the matching drawing and bin register',async()=>{
  const {auth,records}=fixture();
  const hcm=await auth.loadLayout('hcm');
  hcm.project.name='Guest receiving area';
  await auth.saveLayout({id:'hcm',project:hcm.project});
  const guestStore=auth.getWarehouseStorage(null);
  const bin=loadBinRegister(guestStore,'hcm',hcm.project).data.positions[0];
  saveBin(guestStore,'hcm',hcm.project,bin.id,{status:'partial',sku:'TEST-SKU',quantity:3},0);
  const beforeMove=new Map(records);
  const options={warehouseId:'hcm',chooseGuestAction:async()=>'cancel'};
  await assert.rejects(auth.signUp(account,options),rejectsCode('CANCELLED'));
  assert.deepEqual(records,beforeMove);
  const user=await auth.signUp(account,{...options,chooseGuestAction:async()=>'move'});
  const ownerProject=await auth.loadLayout('hcm',user.id);
  assert.equal(ownerProject.project.id,hcm.project.id);
  const ownerStore=auth.getWarehouseStorage(user.id);
  assert.equal(loadBinRegister(ownerStore,'hcm',ownerProject.project).data.positions.find(p=>p.id===bin.id).quantity,3);
  await auth.logOut();
  assert.equal(guestStore.getItem(binKey('hcm')),null);
  assert.notEqual((await auth.loadLayout('hcm')).project.id,hcm.project.id);
});

test('discard preserves the destination and a conflicting move does not overwrite it',async()=>{
  const {auth}=fixture();
  const user=await auth.signUp(account);
  const a=await auth.loadLayout('dan');
  a.project.name='Account plan';
  await auth.saveLayout({id:'dan',project:a.project});
  await auth.logOut();
  const b=await auth.loadLayout('dan');
  b.project.name='Guest plan';
  await auth.saveLayout({id:'dan',project:b.project});
  const move={warehouseId:'dan',chooseGuestAction:async()=>'move'};
  await assert.rejects(auth.logIn(account,move),rejectsCode('DESTINATION_OCCUPIED'));
  assert.equal(await auth.getCurrentUser(),null);
  assert.equal((await auth.loadLayout('dan')).project.name,'Guest plan');
  await auth.logIn(account,{...move,chooseGuestAction:async()=>'discard'});
  assert.equal((await auth.loadLayout('dan',user.id)).project.name,'Account plan');
  await auth.logOut();
  assert.notEqual((await auth.loadLayout('dan')).project.name,'Guest plan');
});

test('a storage failure during move rolls back a new account, guest reset and destination writes',async()=>{
  const {auth,storage,records}=fixture();
  const guest=await auth.loadLayout('hcm');
  const before=new Map(records),setItem=storage.setItem;
  storage.setItem=(key,value)=>{
    if(key.endsWith(':session'))throw new Error('quota exceeded');
    setItem(key,value);
  };
  const draft={...guest.project,name:'In-memory guest work'};
  await assert.rejects(auth.signUp(account,{warehouseId:'hcm',guestDraft:draft,chooseGuestAction:async()=>'move'}),rejectsCode('STORAGE'));
  assert.deepEqual(records,before);
  storage.setItem=setItem;
  assert.equal(await auth.getCurrentUser(),null);
  const u=await auth.signUp(account,{warehouseId:'hcm',guestDraft:draft,chooseGuestAction:async()=>'move'});
  assert.equal((await auth.loadLayout('hcm',u.id)).project.name,draft.name);
});

test('closing the form during credential verification or transfer cannot start a session',async()=>{
  const {auth,storage}=fixture();
  const controller=new AbortController();
  const pending=auth.signUp(account,{signal:controller.signal});
  controller.abort();
  await assert.rejects(pending,rejectsCode('CANCELLED'));
  const guest=await auth.loadLayout('hcm');
  const next=new AbortController();
  const before=storage.getItem(layoutKey('hcm'));
  await assert.rejects(auth.signUp(account,{warehouseId:'hcm', guestDraft:guest.project,signal:next.signal,
    chooseGuestAction:()=>{next.abort();return 'move';}
  }),rejectsCode('CANCELLED'));
  assert.equal(storage.getItem(layoutKey('hcm')),before);
  assert.equal(await auth.getCurrentUser(),null);
});

test('deleting a migrated guest drawing leaves the standalone backup intact without reopening it',async()=>{
  const {auth,storage}=fixture();
  const old={...(await auth.loadLayout('han')).project,name:'Standalone guest plan'};
  storage.setItem(STORAGE_KEY,JSON.stringify(old));
  assert.equal((await auth.loadLayout('hcm')).project.id,old.id);
  await auth.deleteLayout('hcm');
  assert.ok(!(await auth.loadLayouts()).some(record=>record.id==='hcm'));
  assert.equal(storage.getItem(STORAGE_KEY),JSON.stringify(old));
  assert.notEqual((await auth.loadLayout('hcm')).project.id,old.id);
});

test('a stale in-memory guest draft cannot overwrite a newer layout during Move',async()=>{
  const {auth,storage}=fixture();
  const before=await auth.loadLayout('hcm');
  const newer=await auth.saveLayout({id:'hcm',project:{...before.project,name:'Other tab saved this'},expectedRaw:before.raw});
  const options={warehouseId:'hcm',expectedGuestRaw:before.raw,guestDraft:{...before.project,name:'Stale in-memory draft'}};
  await assert.rejects(auth.signUp(account,{...options,chooseGuestAction:()=>'move'}),rejectsCode('CONFLICT'));
  assert.equal(storage.getItem(layoutKey('hcm')),newer.raw);
  assert.equal(await auth.getCurrentUser(),null);
  await auth.signUp(account,{...options,chooseGuestAction:()=>'discard'});
  assert.notEqual((await auth.loadLayout('hcm')).project.name,options.guestDraft.name);
  assert.equal(storage.getItem(layoutKey('hcm')),newer.raw);
});

test('returning login keeps unapplied guest fields in Guest, checks their revision, and validates credentials first',async()=>{
  const {auth}=fixture();
  const first=await auth.loadLayout('hcm');
  await auth.saveLayout({id:'hcm',project:{...first.project,name:'Account layout'}});
  const user=await auth.signUp(account,{warehouseId:'hcm',chooseGuestAction:()=>'move'});
  await auth.logOut();
  const guest=await auth.loadLayout('hcm');
  guest.project.floors[0].items.find(i=>i.type==='rack').name='Unapplied guest rack';
  let expectedGuestRaw='outdated',calls=0;
  const options={warehouseId:'hcm',getGuestDraft:()=>{calls++;return {guestDraft:guest.project,expectedGuestRaw};},
    chooseGuestAction:()=>assert.fail('returning user got another transfer prompt')};
  await assert.rejects(auth.logIn({...account,password:'wrong'},options),rejectsCode('INVALID_CREDENTIALS'));
  assert.equal(calls,0);
  await assert.rejects(auth.logIn(account,options),rejectsCode('CONFLICT'));
  assert.equal(await auth.getCurrentUser(),null);
  expectedGuestRaw=guest.raw;
  await auth.logIn(account,options);
  assert.equal((await auth.loadLayout('hcm',user.id)).project.name,'Account layout');
  await auth.logOut();
  const recovered=(await auth.loadLayout('hcm',null)).project;
  assert.equal(recovered.id,guest.project.id);
  assert.equal(recovered.floors[0].items.find(i=>i.type==='rack').name,'Unapplied guest rack');
});
