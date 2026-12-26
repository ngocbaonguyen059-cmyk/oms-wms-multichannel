import test from 'node:test';
import assert from 'node:assert/strict';
import { placementError, resolvePlacement } from '../placement.js';
import { createProject } from '../model.js';

const rack=(id,x,y,width=2,height=2,type='rack')=>({id,code:id,type,x,y,width,height});
const floor=(items=[],width=30,height=30)=>({width,height,outline:null,items});

test('all components must fit within the floor, while zone containers may overlap racks',()=>{
  const r=rack('R1',1,1),f=floor([r,rack('Z',0,0,10,10,'zone')]);
  assert.equal(placementError(r,f),'');
  for(const type of ['rack','zone','aisle','staging','receiving','dispatch','office','obstacle'])assert.match(placementError(rack(type,29,29,2,2,type),f),/completely inside/);
  assert.equal(placementError({...r,x:28,y:28},f),'');
});
test('rack collisions are enforced symmetrically against solids and protected service areas',()=>{
  for(const type of ['rack','office','obstacle','aisle','staging','receiving','dispatch']){
    const r=rack('R1',2,2),other=rack('OTHER',3,3,2,2,type),f=floor([r,other]);
    assert.match(placementError(r,f),/cannot overlap/);assert.match(placementError(other,f),/cannot overlap/);
  }
  const r=rack('R1',0,0),touch=rack('R2',2,0);assert.equal(placementError(r,floor([r,touch])),'');
  assert.equal(placementError(rack('AISLE',0,0,5,5,'aisle'),floor([rack('STAGE',0,0,5,5,'staging')])),'');
});
test('the existing standard template satisfies the stricter collision matrix',()=>{
  const f=createProject().floors[0];for(const item of f.items)assert.equal(placementError(item,f),'',item.code);
});
test('free movement changes only returned coordinates and still rejects collisions',()=>{
  const r=rack('R1',1,1),f=floor([r,rack('R2',9,9)]),before=structuredClone(r);
  const result=resolvePlacement(r,f,5.123,6.789,{snap:false,smartGuides:false});
  assert.deepEqual(result,{valid:true,x:5.123,y:6.789,guides:[],reason:''});assert.deepEqual(r,before);
  const invalid=resolvePlacement(r,f,9,9,{snap:false,smartGuides:false});assert.equal(invalid.valid,false);assert.equal(invalid.x,1);assert.equal(invalid.y,1);
});
test('grid snapping yields to a valid raw position when rounding crosses the floor',()=>{
  const r=rack('R1',0,0,1.2,1.2),f=floor([r],10,10);
  const result=resolvePlacement(r,f,8.79,8.79,{snap:true,step:1,smartGuides:false});
  assert.equal(result.valid,true);assert.equal(result.x,8.79);assert.equal(result.y,8.79);
});
test('grid snapping yields to collision-free raw coordinates',()=>{
  const r=rack('R1',0,0,.8,1),f=floor([r,rack('R2',2,0,1,1)]);
  const result=resolvePlacement(r,f,1.1,.2,{snap:true,step:2,smartGuides:false});
  assert.equal(result.valid,true);assert.equal(result.x,1.1);assert.equal(result.y,0);
});
test('smart edge and centre alignment outrank grid snapping',()=>{
  const r=rack('R1',0,0,2,2),peer=rack('R2',5.25,5,4,2),f=floor([r,peer]);
  const edge=resolvePlacement(r,f,5.1,10,{step:1,tolerance:.3});assert.equal(edge.x,5.25);assert.ok(edge.guides.some(g=>g.axis==='x'&&g.kind==='edge'));
  const centre=resolvePlacement(r,f,6.2,10,{step:1,tolerance:.3});assert.equal(centre.x,6.25);assert.ok(centre.guides.some(g=>g.axis==='x'&&g.kind==='center'));
});
test('unsafe smart guides do not pull an object across a concave floor boundary',()=>{
  const r=rack('R1',0,0,2,2),peer=rack('R2',8.1,1,2,2);
  const f={...floor([r,peer],10.1,10),outline:[[0,0],[10.1,0],[10.1,4],[8,4],[8,10],[0,10]]};
  const result=resolvePlacement(r,f,5.95,6,{snap:false,tolerance:.3});
  assert.equal(result.valid,true);assert.equal(result.x,5.95);assert.equal(result.guides.length,0);
});
test('equal spacing extends a row or inserts a rack with equal clearances',()=>{
  const r=rack('R1',0,10),f=floor([r,rack('R2',2,2),rack('R3',6,2)]);
  const after=resolvePlacement(r,f,10.12,2.1,{snap:false,tolerance:.3});assert.equal(after.x,10);assert.equal(after.y,2);assert.ok(after.guides.some(g=>g.kind==='spacing'));
  const gapFloor=floor([r,rack('R2',2,2),rack('R3',10,2)]);
  const middle=resolvePlacement(r,gapFloor,6.12,2.1,{snap:false,tolerance:.3});assert.equal(middle.x,6);assert.ok(middle.guides.some(g=>g.kind==='spacing'));
});
test('grid snapping respects the floor origin and invalid inputs never mutate positions',()=>{
  const r=rack('R1',1,1),f={...floor([r]),shape:{cells:[[0,0],[1,0],[0,1],[1,1]],cellSize:10,origin:{x:.25,y:.5}}};
  const next=resolvePlacement(r,f,4.1,4.4,{smartGuides:false,step:1});assert.equal(next.x,4.25);assert.equal(next.y,4.5);
  assert.equal(resolvePlacement(r,f,Infinity,0).valid,false);assert.equal(resolvePlacement(r,f,NaN,0).x,1);
});
