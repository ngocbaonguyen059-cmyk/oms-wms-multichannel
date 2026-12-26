import test from 'node:test';
import assert from 'node:assert/strict';
import { boundaryEdges,calibrateShape,validateShape,shapeArea,shapeBounds,shapePath,containsRect,createGridDraft,assertFloorShapeChange,FT_TO_M } from '../floor-grid.js';

const rectangle=(w,h)=>Array.from({length:h},(_,y)=>Array.from({length:w},(_,x)=>[x,y])).flat();
const makeShape=(cells,s=2,unit='m')=>({cells,cellSize:s,origin:{x:0,y:0},dimensions:boundaryEdges(cells).map(e=>({edgeId:e.id,value:e.lengthCells*s/(unit==='ft'?FT_TO_M:1),visible:true})),displayUnit:unit});
const lCells=[[0,0],[0,1],[0,2],[1,2],[2,2]];
const uCells=[[0,0],[2,0],[0,1],[2,1],[0,2],[1,2],[2,2]];

test('merged boundary edges describe rectangular, L and U floors',()=>{
  assert.equal(boundaryEdges(rectangle(4,3)).length,4);
  assert.equal(boundaryEdges(lCells).length,6);
  assert.equal(boundaryEdges(uCells).length,8);
  const edges=boundaryEdges(lCells);assert.equal(edges.reduce((n,e)=>n+e.lengthCells,0),12);
  assert.deepEqual(boundaryEdges([...lCells].reverse()),edges);
});
test('two adjacent perpendicular dimensions calibrate a rectangle; parallel edges do not',()=>{
  const cells=rectangle(4,3),edges=boundaryEdges(cells);
  const horizontal=edges.find(e=>e.y1===e.y2),vertical=edges.find(e=>e.x1===e.x2);
  assert.equal(calibrateShape(cells,[{edgeId:horizontal.id,value:8},{edgeId:vertical.id,value:6}],'m'),2);
  assert.throws(()=>calibrateShape(cells,edges.filter(e=>e.y1===e.y2).map(e=>({edgeId:e.id,value:8})),'m'),/horizontal and one vertical/);
});
test('irregular floors require every boundary edge and reject inconsistent scale',()=>{
  const shape=makeShape(lCells,3);
  assert.equal(calibrateShape(shape.cells,shape.dimensions,'m'),3);
  assert.throws(()=>calibrateShape(shape.cells,shape.dimensions.slice(0,-1),'m'),/all 6/);
  const wrong=structuredClone(shape.dimensions);wrong[0].value*=1.3;
  assert.throws(()=>calibrateShape(shape.cells,wrong,'m'),/square cells/);
});
test('feet convert exactly to metres and hiding dimensions cannot change calibration or area',()=>{
  const shape=makeShape(uCells,FT_TO_M*10,'ft'),hidden=structuredClone(shape);
  hidden.dimensions.forEach(d=>d.visible=false);
  assert.ok(Math.abs(calibrateShape(shape.cells,shape.dimensions,'ft')-3.048)<1e-10);
  assert.equal(shapeArea(validateShape(shape)),shapeArea(validateShape(hidden)));
  assert.equal(shapeArea(hidden),7*3.048**2);
});
test('area and bounds count square cells instead of the bounding rectangle',()=>{
  const l=makeShape(lCells,5),u=makeShape(uCells,2);l.origin={x:10,y:20};
  assert.equal(shapeArea(l),125);assert.equal(shapeArea(u),28);
  assert.deepEqual(shapeBounds(l),{x:10,y:20,width:15,height:15});
});
test('holes have measurable inner boundaries and separate even-odd path loops',()=>{
  const cells=rectangle(3,3).filter(([x,y])=>x!==1||y!==1),shape=makeShape(cells,2);
  assert.equal(boundaryEdges(cells).length,8);assert.equal(shapeArea(shape),32);
  assert.equal(shapePath(shape).match(/M/g).length,2);
  const edges=boundaryEdges(cells),outer=edges.filter(e=>e.x1===0||e.x1===3||e.y1===0||e.y1===3);
  assert.throws(()=>calibrateShape(cells,outer.map(e=>({edgeId:e.id,value:e.lengthCells*2})),'m'),/all 8/);
  assert.equal(containsRect({shape},{x:0,y:0,width:6,height:6}),false);
  assert.equal(containsRect({shape},{x:0,y:0,width:2,height:6}),true);
});
test('diagonally touching cell islands trace separate loops without losing boundary edges',()=>{
  const shape=makeShape([[0,0],[1,1]],2);
  assert.equal(shapePath(shape).match(/M/g).length,2);
  assert.equal(containsRect({shape},{x:0,y:0,width:4,height:4}),false);
});
test('full rectangle containment handles concave floor gaps, boundaries and origins',()=>{
  const shape=makeShape(uCells,2);shape.origin={x:10,y:20};
  assert.equal(containsRect({shape},{x:10,y:20,width:2,height:6}),true);
  assert.equal(containsRect({shape},{x:10,y:20,width:6,height:1}),false);
  assert.equal(containsRect({shape},{x:10,y:24,width:6,height:2}),true);
  assert.equal(containsRect({shape},{x:9.99,y:20,width:2,height:2}),false);
  assert.equal(containsRect({shape},{x:10,y:20,width:0,height:2}),false);
});
test('legacy containment detects a narrow concave notch even when all corners are inside',()=>{
  const floor={width:4,height:4,outline:[[0,0],[1,0],[1,3],[1.5,3],[1.5,0],[4,0],[4,4],[0,4]]};
  assert.equal(containsRect(floor,{x:.2,y:.2,width:3.6,height:3.6}),false);
  assert.equal(containsRect(floor,{x:1.5,y:0,width:2.5,height:4}),true);
  assert.equal(containsRect({width:4,height:4,outline:null},{x:0,y:0,width:4,height:4}),true);
});
test('removing occupied cells is rejected without mutating shape, racks or inventory identifiers',()=>{
  const shape=makeShape(rectangle(3,3),2),floor={shape,items:[{id:'stable-rack-id',code:'RACK-01',type:'rack',x:2,y:2,width:2,height:2,binId:'stable-bin-id'}]};
  const before=structuredClone(floor),cut=makeShape(rectangle(3,3).filter(([x,y])=>x!==1||y!==1),2);
  assert.throws(()=>assertFloorShapeChange(floor,cut),/RACK-01/);assert.deepEqual(floor,before);
  const added=makeShape(rectangle(4,3),2);assert.doesNotThrow(()=>assertFloorShapeChange(floor,added));assert.deepEqual(floor,before);
});
test('shape calibration changes also reject displaced objects and partial invalid racks',()=>{
  const shape=makeShape(rectangle(3,3),2),floor={shape,items:[{id:'dock',code:'IN-01',type:'receiving',x:4,y:4,width:2,height:2}]};
  assert.throws(()=>assertFloorShapeChange(floor,makeShape(rectangle(3,3),1)),/IN-01/);
  const partial={shape,items:[{id:'rack',code:'RACK-X',type:'rack',x:5,y:4,width:2,height:2}]};
  // A saved legacy rack already crosses this boundary. Applying a calibrated
  // floor must require moving it inside or expanding the measured footprint.
  assert.throws(()=>assertFloorShapeChange(partial,shape),/RACK-X/);
  assert.doesNotThrow(()=>assertFloorShapeChange(partial,makeShape(rectangle(4,3),2)));
  assert.throws(()=>assertFloorShapeChange(partial,makeShape(rectangle(2,3),2)),/RACK-X/);
});
test('legacy draft covers original geometry approximately and leaves existing shapes untouched',()=>{
  const floor={width:60,height:40,outline:null,items:[]},draft=createGridDraft(floor,12,8);
  assert.equal(containsRect({shape:draft},{x:0,y:0,width:60,height:40}),true);
  assert.doesNotThrow(()=>validateShape(draft));
  const existing={...floor,shape:makeShape(lCells,2)},copy=createGridDraft(existing,3,3);
  assert.deepEqual(copy,existing.shape);assert.notEqual(copy,existing.shape);assert.equal('shape' in floor,false);
});
test('shape validation rejects duplicate cells, stale edges, bad units, scale mismatch and invalid visibility',()=>{
  const shape=makeShape(rectangle(3,2));
  for(const change of [s=>s.cells.push([0,0]),s=>s.cells.push([100,0]),s=>s.cellSize=3,s=>s.displayUnit='cm',s=>s.dimensions[0].edgeId='stale',s=>s.dimensions[0].visible='false',s=>s.origin.x=Infinity]) {
    const invalid=structuredClone(shape);change(invalid);assert.throws(()=>validateShape(invalid));
  }
  assert.doesNotThrow(()=>validateShape(shape));
});
