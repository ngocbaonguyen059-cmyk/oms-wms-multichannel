import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWarehouseLayout, saveWarehouseLayout } from '../warehouse-editor/repository.js';
import { warehouses } from '../src/data.js';
import { loadBinRegister } from '../src/bin-store.js';

test('switching account drops bin drafts and blocks stale map writes even for identical layout IDs', async t => {
  const data = new Map();
  const browserStorage = {
    get length() { return data.size; },
    key: index => [...data.keys()][index] ?? null,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key)
  };
  for (const [name,value] of Object.entries({localStorage:browserStorage, document:{querySelector:()=>null}})) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => prior ? Object.defineProperty(globalThis,name,prior) : delete globalThis[name]);
  }
  const service = await import('../warehouse-editor/auth-service.js');
  const { warehouseLayoutSection, layoutClick, layoutInput, submitLayoutForm } = await import('../src/warehouse-layout.js');
  const warehouse = warehouses.find(w => w.id === 'hcm');
  await service.signUp({displayName:'Test manager',email:'manager@example.com',password:'demo-test-password'});
  const mine = service.getWarehouseStorage();
  const {project} = loadWarehouseLayout(mine, warehouse.id);
  const position = loadBinRegister(mine, warehouse.id, project).data.positions[0];
  const select = () => layoutClick({closest:selector => selector === '[data-bin-id]' ? {dataset:{binId:position.id}} : null});
  warehouseLayoutSection(warehouse);
  select();
  warehouseLayoutSection(warehouse);
  const form = {id:'bin-form',dataset:{positionId:position.id}};
  layoutInput({name:'sku',value:'ACCOUNT-A-DRAFT',form});
  assert.match(warehouseLayoutSection(warehouse), /ACCOUNT-A-DRAFT/);
  await service.logOut();

  const guest = service.getWarehouseStorage();
  const sample = loadWarehouseLayout(guest, warehouse.id);
  saveWarehouseLayout(guest, warehouse.id, project, sample.raw);
  assert.throws(() => submitLayoutForm(form, {sku:'STALE',status:'full',quantity:1}));
  const newMap = warehouseLayoutSection(warehouse);
  assert.doesNotMatch(newMap, /ACCOUNT-A-DRAFT|POSITION DETAILS/);
  select();
  const newBin = warehouseLayoutSection(warehouse);
  assert.match(newBin, /POSITION DETAILS/);
  assert.doesNotMatch(newBin, /ACCOUNT-A-DRAFT|STALE/);
});
