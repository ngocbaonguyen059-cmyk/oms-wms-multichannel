import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject, createItem, makeFloor, rotateItem, validateProject } from '../warehouse-editor/model.js';
import { BIN_STATES, binKey, loadBinRegister, saveBin, assignRack, locationRows, filterBins, occupancy, binRectangle, checkBinValues } from '../src/bin-store.js';
import { renderFloorScene } from '../warehouse-editor/render.js';
const storage=()=>{const data=new Map();return {getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};};
const setup=()=>{const s=storage(),project=createProject();return {s,project,data:loadBinRegister(s,'hcm',project).data};};
const filled={status:'partial',sku:'SKU-001',quantity:24,receivedAt:'2026-11-06',notes:'Manual receipt'};

test('creates a normalized zone > aisle > rack > level > position hierarchy without changing the drawing',()=>{
  const s=storage(),project=createProject(),before=structuredClone(project),data=loadBinRegister(s,'hcm',project).data;
  assert.deepEqual(project,before);assert.equal(data.positions.length,320);assert.equal(new Set(data.positions.map(p=>p.id)).size,320);
  const row=locationRows(data)[0];assert.equal(row.zoneCode,'ZONE-A');assert.equal(row.aisleCode,'01');assert.equal(row.rackCode,'RACK-01');
  assert.equal(row.levelNumber,1);assert.equal(row.address,'ZONE-A/A01/RACK-01/L01-B01-P01');
  assert.equal(row.status,'empty');assert.equal(row.sku,'');assert.equal(row.updatedAt,null);
  for(const p of data.positions)for(const property of ['x','y','width','height'])assert.equal(property in p,false);
});
test('stock and permanent IDs survive movement, rotation, renaming, and an imported layout round trip',()=>{
  const {s,project,data}=setup(),id=data.positions[0].id,rack=project.floors[0].items.find(i=>i.type==='rack');
  saveBin(s,'hcm',project,id,filled,0);rack.x=34;rack.y=8;rack.code='RACK-RENAMED';rotateItem(rack,project.floors[0]);
  const next=loadBinRegister(s,'hcm',validateProject(JSON.parse(JSON.stringify(project)))).data,p=locationRows(next).find(p=>p.id===id);
  assert.equal(p.sku,filled.sku);assert.equal(p.quantity,24);assert.equal(p.zoneCode,'ZONE-A');assert.equal(p.rackCode,'RACK-RENAMED');
});
test('shrinking, removing and restoring a rack archives bins without losing their records',()=>{
  const {s,project,data}=setup(),floor=project.floors[0],rack=floor.items.find(i=>i.type==='rack'),original=structuredClone(rack);
  const row=locationRows(data).find(p=>p.drawingId===rack.id&&p.bay===5&&p.slot===2&&p.levelNumber===4);
  saveBin(s,'hcm',project,row.id,filled,0);rack.bays=2;rack.levels=2;rack.bins=1;
  let next=loadBinRegister(s,'hcm',project).data;assert.equal(next.positions.find(p=>p.id===row.id).active,false);assert.equal(next.positions.find(p=>p.id===row.id).quantity,24);
  Object.assign(rack,original);next=loadBinRegister(s,'hcm',project).data;assert.equal(next.positions.find(p=>p.id===row.id).active,true);
  floor.items=floor.items.filter(i=>i.id!==rack.id);next=loadBinRegister(s,'hcm',project).data;assert.equal(next.positions.filter(p=>p.active).length,280);
  floor.items.push(rack);next=loadBinRegister(s,'hcm',project).data;assert.equal(next.positions.find(p=>p.id===row.id).sku,'SKU-001');
});
test('duplicated and new racks get new empty positions; warehouses stay isolated',()=>{
  const {s,project,data}=setup(),floor=project.floors[0];saveBin(s,'hcm',project,data.positions[0].id,filled,0);
  const copy=structuredClone(floor.items.find(i=>i.type==='rack'));copy.id=crypto.randomUUID();copy.code='COPY';floor.items.push(copy);
  const next=loadBinRegister(s,'hcm',project).data,copyBins=locationRows(next).filter(p=>p.drawingId===copy.id);
  assert.equal(copyBins.length,40);assert.ok(copyBins.every(p=>p.status==='empty'&&p.quantity===0));
  const other=loadBinRegister(s,'han',project).data;assert.ok(other.positions.every(p=>!p.sku));assert.notEqual(other.positions[0].id,data.positions[0].id);
});
test('manual assignment changes the address and zone counts, never the position ID or stock',()=>{
  const {s,project,data}=setup(),first=locationRows(data)[0],zoneB=data.zones.find(z=>z.code==='ZONE-B');
  saveBin(s,'hcm',project,first.id,filled,0);assignRack(s,'hcm',project,first.rackId,zoneB.id,'03',0);
  const next=loadBinRegister(s,'hcm',project).data,row=locationRows(next).find(p=>p.id===first.id);
  assert.equal(row.zoneId,zoneB.id);assert.equal(row.aisleCode,'03');assert.equal(row.quantity,24);
  assert.equal(filterBins(locationRows(next),{zoneId:zoneB.id}).length,200);
  assert.throws(()=>assignRack(s,'hcm',project,first.rackId,zoneB.id,'04',0),/changed elsewhere/);
});
test('five statuses have explicit counts and empty-rack percentages across all levels',()=>{
  const {s,project,data}=setup(),rows=locationRows(data),sameRack=rows.filter(p=>p.rackId===rows[0].rackId);
  const update=(id,status)=>saveBin(s,'hcm',project,id,status==='partial'||status==='full'?{...filled,status}:{status,sku:'',quantity:0,receivedAt:'',notes:''},0);
  update(sameRack[0].id,'partial');update(sameRack[1].id,'full');update(sameRack[2].id,'reserved');update(sameRack.at(-1).id,'blocked');
  const all=locationRows(loadBinRegister(s,'hcm',project).data),stats=occupancy(filterBins(all,{zoneId:rows[0].zoneId}));
  assert.deepEqual(Object.keys(BIN_STATES),['empty','partial','full','reserved','blocked']);
  assert.equal(stats.total,160);assert.equal(stats.empty,156);assert.equal(stats.emptyPercent,97.5);
  assert.equal(stats.partial,1);assert.equal(stats.full,1);assert.equal(stats.reserved,1);assert.equal(stats.blocked,1);
  assert.equal(stats.emptyRacks,3);assert.equal(stats.emptyRackPercent,75);
  assert.equal(occupancy([]).emptyPercent,null);
});
test('filters scope to active bins, floor, zone, level, status, address and SKU',()=>{
  const {s,project,data}=setup(),first=locationRows(data)[0];saveBin(s,'hcm',project,first.id,filled,0);
  const floor=makeFloor('Mezzanine');floor.items.push(createItem('rack',floor));project.floors.push(floor);
  const rows=locationRows(loadBinRegister(s,'hcm',project).data);
  assert.equal(filterBins(rows,{floorId:first.floorId,zoneId:first.zoneId,level:1,status:'partial',query:'sku-001'})[0].id,first.id);
  assert.equal(filterBins(rows,{floorId:floor.id,query:'SKU-001'}).length,0);
  assert.equal(filterBins(rows,{floorId:first.floorId,level:2,query:'SKU-001'}).length,0);
  assert.equal(filterBins(rows,{query:'RACK-01/L01-B01-P01'}).length,2);
});
test('invalid stock and date entries cannot change saved bin data',()=>{
  const {s,project,data}=setup(),id=data.positions[0].id;
  // Stabilize reconciliation before comparing the persisted payload.
  loadBinRegister(s,'hcm',project);const before=s.getItem(binKey('hcm'));
  for(const values of [{...filled,status:'unknown'},{...filled,quantity:-1},{...filled,quantity:1.5},{...filled,sku:''},{...filled,status:'empty'},{...filled,quantity:0},{...filled,receivedAt:'2026-02-30'}])assert.throws(()=>saveBin(s,'hcm',project,id,values,0));
  assert.equal(s.getItem(binKey('hcm')),before);
  assert.doesNotThrow(()=>checkBinValues({...filled,status:'reserved',quantity:0}));
  assert.doesNotThrow(()=>checkBinValues({...filled,status:'blocked'}));
});
test('stale bin forms cannot overwrite stock; unrelated concurrent edits are merged',()=>{
  const {s,project,data}=setup(),a=data.positions[0],b=data.positions[1];
  saveBin(s,'hcm',project,a.id,filled,0);assert.throws(()=>saveBin(s,'hcm',project,a.id,{...filled,quantity:8},0),/updated elsewhere/);
  saveBin(s,'hcm',project,b.id,{...filled,quantity:9},0);
  const next=loadBinRegister(s,'hcm',project).data;assert.equal(next.positions[0].quantity,24);assert.equal(next.positions[1].quantity,9);
});
test('corrupt registers, dangling references, duplicate slots and storage failures are not overwritten',()=>{
  const {s,project,data}=setup();s.setItem(binKey('hcm'),'broken');assert.throws(()=>loadBinRegister(s,'hcm',project));assert.equal(s.getItem(binKey('hcm')),'broken');
  for(const mutate of [d=>d.positions[0].levelId='missing',d=>d.positions.push({...d.positions[0],id:'different-id'}),d=>d.positions[0].status='mystery']){
    const copy=structuredClone(data);mutate(copy);const raw=JSON.stringify(copy);s.setItem(binKey('hcm'),raw);assert.throws(()=>loadBinRegister(s,'hcm',project));assert.equal(s.getItem(binKey('hcm')),raw);
  }
  assert.throws(()=>loadBinRegister({getItem:()=>null,setItem:()=>{throw new Error('quota');}},'hcm',project),/quota/);
});
test('bin display geometry follows all four rack orientations without changing IDs',()=>{
  const bin={bay:1,slot:1},rack={width:10,height:4,bays:5,bins:2,rotation:0};
  assert.deepEqual(binRectangle(rack,bin),{x:0,y:0,width:2,height:2});
  assert.deepEqual(binRectangle({...rack,width:4,height:10,rotation:90},bin),{x:2,y:0,width:2,height:2});
  assert.deepEqual(binRectangle({...rack,rotation:180},bin),{x:8,y:2,width:2,height:2});
  assert.deepEqual(binRectangle({...rack,width:4,height:10,rotation:270},bin),{x:0,y:8,width:2,height:2});
});
test('bin overlays do not change standalone editor geometry or rack handles',()=>{
  const floor=createProject().floors[0],rack=floor.items.find(i=>i.type==='rack');
  const editor=renderFloorScene(floor,{selectedId:rack.id}),map=renderFloorScene(floor,{dashboard:true,rackContent:()=>'<g class="test-bin" />'});
  assert.ok(editor.includes('data-resize'));assert.ok(!editor.includes('test-bin'));
  assert.ok(map.includes('test-bin'));assert.ok(!map.includes('data-resize'));
});
