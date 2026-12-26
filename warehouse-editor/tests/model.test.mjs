import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject, createItem, validateProject, moveItem, rotateItem, issues, area, locations, History, clone, outlineIsSimple } from '../model.js';

test('starter layout has unique IDs, clean geometry, and valid capacity',()=>{
  const p=validateProject(createProject());assert.equal(p.floors[0].items.length,14);assert.equal(area(p.floors[0]),2400);
  assert.equal(p.floors[0].items.reduce((sum,i)=>sum+locations(i),0),320);assert.deepEqual(issues(p),[]);
});
test('movement snaps and clamps; rotation preserves identity and rack configuration',()=>{
  const p=createProject(),f=p.floors[0],r=f.items.find(i=>i.type==='rack'),id=r.id,bins=locations(r);
  moveItem(r,f,-4,99);assert.equal(r.x,0);assert.equal(r.y,37.5);moveItem(r,f,3.23,6.36);assert.equal(r.x,3);assert.equal(r.y,6.5);
  rotateItem(r,f);assert.equal(r.width,2.5);assert.equal(r.height,19);assert.equal(r.id,id);assert.equal(locations(r),bins);
});
test('location codes are allocated per floor without duplication',()=>{
  const p=createProject('blank'),f=p.floors[0];const a=createItem('rack',f);f.items.push(a);const b=createItem('rack',f);
  assert.equal(a.code,'RACK-01');assert.equal(b.code,'RACK-02');assert.notEqual(a.id,b.id);
});
test('L-shaped outlines have correct area and flag exterior elements',()=>{
  const p=createProject('l-shape'),f=p.floors[0];assert.equal(area(f),1968);
  const r=createItem('rack',f,45,30);f.items.push(r);assert.equal(issues(p).length,1);
  moveItem(r,f,3,3);assert.equal(issues(p).length,0);
});
test('overlap checks exclude containing zones but catch solid collisions',()=>{
  const p=createProject(),f=p.floors[0],rack=clone(f.items.find(i=>i.type==='rack'));rack.id=crypto.randomUUID();rack.code='RACK-99';f.items.push(rack);
  assert.equal(issues(p).length,1);assert.match(issues(p)[0].text,/overlaps/);
});
test('import round-trip preserves IDs, codes and custom shapes',()=>{
  const p=createProject('l-shape');p.floors[0].items.push(createItem('rack',p.floors[0]));
  const loaded=validateProject(JSON.parse(JSON.stringify(p)));assert.equal(loaded.id,p.id);assert.deepEqual(loaded.floors,p.floors);
});
test('invalid import data, duplicate IDs/codes and crossing outlines are rejected',()=>{
  const p=createProject();for(const mutate of [p=>p.version=2,p=>p.floors[0].width=-1,p=>p.floors[0].items[0].levels=2.3,p=>p.floors[0].items[0].width=NaN,p=>p.floors[0].items[0].id=p.id,p=>p.floors[0].items[1].code=p.floors[0].items[0].code.toLowerCase(),p=>p.floors[0].outline=[[0,0],[20,20],[0,20],[20,0]]]){const invalid=clone(p);mutate(invalid);assert.throws(()=>validateProject(invalid));}
  assert.equal(outlineIsSimple([[0,0],[10,0],[10,10],[0,10]]),true);
});
test('undo and redo restore independent snapshots; a new edit clears redo',()=>{
  const h=new History();let p=createProject();const original=clone(p);h.push(p);p.name='Changed';p=h.undo(p);assert.deepEqual(p,original);p=h.redo(p);assert.equal(p.name,'Changed');p=h.undo(p);h.push(p);p.name='Another';assert.equal(h.redoStack.length,0);
});
test('import rejects attribute injection, inherited types and invalid rotations',()=>{
  for(const mutate of [p=>p.id='bad" onclick="alert(1)',p=>p.floors[0].items[0].type='toString',p=>p.floors[0].items[0].rotation=45]) {
    const p=createProject();mutate(p);assert.throws(()=>validateProject(p));
  }
});
