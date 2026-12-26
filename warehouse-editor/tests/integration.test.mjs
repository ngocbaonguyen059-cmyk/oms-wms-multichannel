import test from 'node:test';
import assert from 'node:assert/strict';
import { STORAGE_KEY, createProject } from '../model.js';
import { layoutKey, loadWarehouseLayout, saveWarehouseLayout } from '../repository.js';
import { renderFloorScene } from '../render.js';
import { assertFloorShapeChange, createGridDraft, boundaryEdges, shapeArea } from '../floor-grid.js';
import { loadBinRegister, saveBin } from '../../src/bin-store.js';

const storage=()=>{const data=new Map();return {getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};};
test('saving a measured floor preserves stock, dimensions and rack coordinates in the linked warehouse',()=>{
  const s=storage(),loaded=loadWarehouseLayout(s,'hcm'),floor=loaded.project.floors[0];
  const entry=loadBinRegister(s,'hcm',loaded.project).data.positions[0];
  saveBin(s,'hcm',loaded.project,entry.id,{status:'partial',sku:'TEST-PART',quantity:5,receivedAt:'2026-11-07',notes:''},0);
  const positions=loadBinRegister(s,'hcm',loaded.project).data.positions,items=structuredClone(floor.items);
  const shape=createGridDraft(floor,8,12);shape.cells.push([12,7]);
  shape.dimensions=boundaryEdges(shape.cells).map((edge,i)=>({edgeId:edge.id,value:edge.lengthCells*shape.cellSize,visible:i!==0}));
  floor.shape=assertFloorShapeChange(floor,shape);
  saveWarehouseLayout(s,'hcm',loaded.project,loaded.raw);
  const restored=loadWarehouseLayout(s,'hcm').project;
  assert.equal(shapeArea(restored.floors[0].shape),2425);
  assert.deepEqual(restored.floors[0].items,items);
  assert.deepEqual(loadBinRegister(s,'hcm',restored).data.positions,positions);
  const svg=renderFloorScene(restored.floors[0],{dashboard:true});
  assert.ok(!svg.includes(`data-dimension="${shape.dimensions[0].edgeId}"`));
  assert.ok(svg.includes(`data-dimension="${shape.dimensions[1].edgeId}"`));
});
test('migrates existing standalone work into HCM only and keeps the original backup',()=>{
  const s=storage(),old=createProject('l-shape','Existing custom building');s.setItem(STORAGE_KEY,JSON.stringify(old));
  const hcm=loadWarehouseLayout(s,'hcm'),han=loadWarehouseLayout(s,'han');
  assert.equal(hcm.project.id,old.id);assert.deepEqual(hcm.project.floors,old.floors);assert.notEqual(han.project.id,old.id);
  assert.equal(s.getItem(STORAGE_KEY),JSON.stringify(old));
});
test('editing one warehouse updates that shared layout without changing another',()=>{
  const s=storage(),hcm=loadWarehouseLayout(s,'hcm'),han=loadWarehouseLayout(s,'han');
  hcm.project.floors[0].items[0].name='Cold storage';
  const saved=saveWarehouseLayout(s,'hcm',hcm.project,hcm.raw);
  const dashboard=loadWarehouseLayout(s,'hcm');assert.equal(dashboard.raw,saved.raw);
  assert.equal(dashboard.project.floors[0].items[0].name,'Cold storage');assert.equal(s.getItem(layoutKey('han')),han.raw);
});
test('repeated reads keep floor and element IDs stable',()=>{
  const s=storage(),a=loadWarehouseLayout(s,'dan'),b=loadWarehouseLayout(s,'dan');
  assert.equal(a.raw,b.raw);assert.deepEqual(a.project.floors,b.project.floors);
});
test('a stale editor cannot overwrite a newer saved layout',()=>{
  const s=storage(),a=loadWarehouseLayout(s,'hcm'),b=loadWarehouseLayout(s,'hcm');
  a.project.name='New saved layout';const saved=saveWarehouseLayout(s,'hcm',a.project,a.raw);
  b.project.name='Stale layout';assert.throws(()=>saveWarehouseLayout(s,'hcm',b.project,b.raw),/another tab/);
  assert.equal(s.getItem(layoutKey('hcm')),saved.raw);
});
test('corrupt layout and storage failures do not silently replace saved data',()=>{
  const s=storage();s.setItem(layoutKey('hcm'),'broken');assert.throws(()=>loadWarehouseLayout(s,'hcm'));assert.equal(s.getItem(layoutKey('hcm')),'broken');
  assert.throws(()=>loadWarehouseLayout({getItem:()=>null,setItem:()=>{throw new Error('quota');}},'han'),/quota/);
  assert.throws(()=>layoutKey('unknown'),/Unknown/);
});
test('dashboard and editor use the same geometry and escape imported labels',()=>{
  const f=createProject('l-shape').floors[0];const item=createProject().floors[0].items[0];item.name='<img src=x onerror=alert(1)>';f.items.push(item);
  const dashboard=renderFloorScene(f,{dashboard:true}),editor=renderFloorScene(f);
  const outline=svg=>svg.match(/<polygon points="([^"]+)"/)[1];assert.equal(outline(dashboard),outline(editor));
  assert.ok(dashboard.includes(`data-layout-item="${item.id}"`));assert.ok(editor.includes(`data-node="${item.id}"`));
  assert.ok(!dashboard.includes('<img'));assert.ok(dashboard.includes('&lt;img'));assert.ok(!dashboard.includes('data-resize'));
});
