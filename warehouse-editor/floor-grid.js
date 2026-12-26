// Pure floor geometry. Metres are canonical; display pixels and rack/bin identities
// are deliberately absent. Editing is limited to a 100 × 100 cell floor, while
// the surrounding camera/grid may be panned without a finite canvas boundary.
export const MAX_GRID_SIDE = 100;
export const FT_TO_M = 0.3048;
const EPS = 1e-8;
const key = (x,y) => `${x},${y}`;
function cellsChecked(cells) {
  if(!Array.isArray(cells)||!cells.length||cells.length>10000)throw new Error('Select between 1 and 10,000 floor cells.');
  const seen=new Set();
  const result=cells.map(p=>{
    if(!Array.isArray(p)||p.length!==2||p.some(v=>!Number.isInteger(v)||v<0||v>=MAX_GRID_SIDE))throw new Error('Floor cells must use row and column indices from 0 to 99.');
    const token=key(...p);if(seen.has(token))throw new Error('A floor cell is listed more than once.');seen.add(token);return [...p];
  });
  return result.sort((a,b)=>a[1]-b[1]||a[0]-b[0]);
}
function unitEdges(cells) {
  const occupied=new Set(cells.map(p=>key(...p))),edges=[];
  for(const [x,y] of cells) {
    if(!occupied.has(key(x,y-1)))edges.push({x1:x,y1:y,x2:x+1,y2:y});
    if(!occupied.has(key(x+1,y)))edges.push({x1:x+1,y1:y,x2:x+1,y2:y+1});
    if(!occupied.has(key(x,y+1)))edges.push({x1:x+1,y1:y+1,x2:x,y2:y+1});
    if(!occupied.has(key(x-1,y)))edges.push({x1:x,y1:y+1,x2:x,y2:y});
  }
  return edges;
}
const direction=e=>e.y1===e.y2?(e.x2>e.x1?0:2):(e.y2>e.y1?1:3);
export function boundaryEdges(cells) {
  const groups=new Map();
  for(const e of unitEdges(cellsChecked(cells))) {
    const d=direction(e),h=e.y1===e.y2,token=`${d}:${h?e.y1:e.x1}`;
    if(!groups.has(token))groups.set(token,[]);groups.get(token).push(e);
  }
  const result=[];
  for(const group of groups.values()) {
    const d=direction(group[0]),forward=d===0||d===1,h=d%2===0;
    group.sort((a,b)=>(forward?1:-1)*((h?a.x1:a.y1)-(h?b.x1:b.y1)));
    let segment=null;
    for(const e of group) {
      if(segment&&segment.x2===e.x1&&segment.y2===e.y1){segment.x2=e.x2;segment.y2=e.y2;}
      else {segment={...e};result.push(segment);}
    }
  }
  return result.sort((a,b)=>Math.min(a.y1,a.y2)-Math.min(b.y1,b.y2)||Math.min(a.x1,a.x2)-Math.min(b.x1,b.x2)||direction(a)-direction(b))
    .map(e=>({...e,id:`e_${e.x1}_${e.y1}_${e.x2}_${e.y2}`,lengthCells:Math.abs(e.x2-e.x1)+Math.abs(e.y2-e.y1)}));
}
function isRectangle(cells,edges) {
  const xs=cells.map(p=>p[0]),ys=cells.map(p=>p[1]);
  return edges.length===4&&cells.length===(Math.max(...xs)-Math.min(...xs)+1)*(Math.max(...ys)-Math.min(...ys)+1);
}
export function calibrateShape(cells,measurements,unit='m') {
  const checked=cellsChecked(cells),edges=boundaryEdges(checked),edgeMap=new Map(edges.map(e=>[e.id,e]));
  if(!['m','ft'].includes(unit))throw new Error('Choose metres or feet for dimensions.');
  if(!Array.isArray(measurements))throw new Error('Enter the required floor-edge dimensions.');
  const measured=new Map(),ratios=[];let numerator=0,denominator=0;
  for(const m of measurements) {
    const edge=edgeMap.get(m?.edgeId);
    if(!edge||measured.has(m.edgeId))throw new Error('Each measured dimension must refer to one current floor edge.');
    if(typeof m.value!=='number'||!Number.isFinite(m.value)||m.value<=0||m.value>1000000)throw new Error('Enter a positive length for every required edge.');
    const length=m.value*(unit==='ft'?FT_TO_M:1);measured.set(m.edgeId,edge);ratios.push(length/edge.lengthCells);
    numerator+=length*edge.lengthCells;denominator+=edge.lengthCells**2;
  }
  if(isRectangle(checked,edges)) {
    const values=[...measured.values()];
    if(!values.some(e=>e.y1===e.y2)||!values.some(e=>e.x1===e.x2))throw new Error('A rectangular floor needs one horizontal and one vertical edge length.');
  } else if(measured.size!==edges.length)throw new Error(`Enter dimensions for all ${edges.length} boundary edges, including inner edges.`);
  if(!ratios.length)throw new Error('Enter the required floor-edge dimensions.');
  if(Math.max(...ratios)-Math.min(...ratios)>Math.max(...ratios)*0.001+EPS)throw new Error('These edge lengths do not match square cells. Adjust the cell shape or measurements so every edge gives the same cell size (within 0.1%).');
  return numerator/denominator;
}
export function validateShape(raw) {
  if(!raw||typeof raw!=='object')throw new Error('Invalid floor shape.');
  const cells=cellsChecked(raw.cells),cellSize=raw.cellSize;
  if(typeof cellSize!=='number'||!Number.isFinite(cellSize)||cellSize<0.01||cellSize>1000)throw new Error('Square cells must measure between 0.01 and 1,000 metres per side.');
  if(!raw.origin||['x','y'].some(k=>typeof raw.origin[k]!=='number'||!Number.isFinite(raw.origin[k])||Math.abs(raw.origin[k])>1000000))throw new Error('Invalid floor origin.');
  const displayUnit=raw.displayUnit;
  const calibrated=calibrateShape(cells,raw.dimensions,displayUnit);
  if(Math.abs(calibrated-cellSize)>Math.max(calibrated,cellSize)*0.001+EPS)throw new Error('Saved cell size does not match the floor dimensions.');
  const dimensions=raw.dimensions.map(d=>{
    if(d.visible!==undefined&&typeof d.visible!=='boolean')throw new Error('Dimension visibility must be true or false.');
    return {edgeId:d.edgeId,value:d.value,visible:d.visible!==false};
  });
  return {cells,cellSize,origin:{x:raw.origin.x,y:raw.origin.y},dimensions,displayUnit};
}
export function shapeArea(shape) { return shape.cells.length*shape.cellSize**2; }
export function shapeBounds(shape) {
  const xs=shape.cells.map(p=>p[0]),ys=shape.cells.map(p=>p[1]);
  const minX=Math.min(...xs),minY=Math.min(...ys),maxX=Math.max(...xs)+1,maxY=Math.max(...ys)+1;
  return {x:shape.origin.x+minX*shape.cellSize,y:shape.origin.y+minY*shape.cellSize,width:(maxX-minX)*shape.cellSize,height:(maxY-minY)*shape.cellSize};
}
export function shapePath(shape) {
  const edges=unitEdges(shape.cells),starts=new Map();
  edges.forEach((e,i)=>{const token=key(e.x1,e.y1);if(!starts.has(token))starts.set(token,[]);starts.get(token).push(i);});
  const used=new Set(),paths=[];
  const point=(x,y)=>`${shape.origin.x+x*shape.cellSize} ${shape.origin.y+y*shape.cellSize}`;
  for(let i=0;i<edges.length;i++) {
    if(used.has(i))continue;
    const first=edges[i];let current=i,path=`M${point(first.x1,first.y1)}`;
    while(!used.has(current)) {
      used.add(current);const edge=edges[current];path+=`L${point(edge.x2,edge.y2)}`;
      if(edge.x2===first.x1&&edge.y2===first.y1)break;
      const candidates=(starts.get(key(edge.x2,edge.y2))||[]).filter(n=>!used.has(n));
      if(!candidates.length)throw new Error('The floor boundary cannot be traced.');
      const turnRank=n=>{const turn=(direction(edges[n])-direction(edge)+4)%4;return [1,0,3,2][turn];};
      candidates.sort((a,b)=>turnRank(a)-turnRank(b));current=candidates[0];
    }
    paths.push(path+'Z');
  }
  return paths.join(' ');
}
function polygonArea(poly) {return Math.abs(poly.reduce((sum,p,i)=>{const q=poly[(i+1)%poly.length];return sum+p[0]*q[1]-q[0]*p[1];},0))/2;}
// Clipping computes coverage, including narrow concave notches missed by corner tests.
function clippedArea(polygon,rect) {
  let points=polygon.map(p=>[...p]);
  const boundaries=[{axis:0,limit:rect.x,sign:1},{axis:0,limit:rect.x+rect.width,sign:-1},{axis:1,limit:rect.y,sign:1},{axis:1,limit:rect.y+rect.height,sign:-1}];
  for(const {axis,limit,sign} of boundaries) {
    const result=[];
    for(let i=0;i<points.length;i++) {
      const a=points[i],b=points[(i+1)%points.length],aIn=(a[axis]-limit)*sign>=-EPS,bIn=(b[axis]-limit)*sign>=-EPS;
      if(aIn)result.push(a);
      if(aIn!==bIn){const t=(limit-a[axis])/(b[axis]-a[axis]);result.push([a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])]);}
    }
    points=result;if(!points.length)return 0;
  }
  return polygonArea(points);
}
// A saved footprint replaces its cell array on edit; dragging only changes the item.
const cellIndexes = new WeakMap();
function cellIndex(cells) {
  let occupied = cellIndexes.get(cells);
  if (!occupied) {occupied = new Set(cells.map(p=>key(...p)));cellIndexes.set(cells,occupied);}
  return occupied;
}
export function containsRect(floor,rect) {
  if(['x','y','width','height'].some(k=>typeof rect[k]!=='number'||!Number.isFinite(rect[k]))||rect.width<=0||rect.height<=0)return false;
  if(floor.shape) {
    const {cellSize:s,origin}=floor.shape,occupied=cellIndex(floor.shape.cells);
    const x0=Math.floor((rect.x-origin.x)/s+EPS),x1=Math.ceil((rect.x+rect.width-origin.x)/s-EPS)-1;
    const y0=Math.floor((rect.y-origin.y)/s+EPS),y1=Math.ceil((rect.y+rect.height-origin.y)/s-EPS)-1;
    if(x1-x0>=MAX_GRID_SIDE||y1-y0>=MAX_GRID_SIDE)return false;
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++)if(!occupied.has(key(x,y)))return false;
    return true;
  }
  if(!floor.outline)return rect.x>=-EPS&&rect.y>=-EPS&&rect.x+rect.width<=floor.width+EPS&&rect.y+rect.height<=floor.height+EPS;
  const expected=rect.width*rect.height;
  return Math.abs(clippedArea(floor.outline,rect)-expected)<=Math.max(1,expected)*1e-8;
}
export function createGridDraft(floor,rows=12,columns=8) {
  if(floor.shape)return structuredClone(floor.shape);
  if(!Number.isInteger(rows)||!Number.isInteger(columns)||rows<1||columns<1||rows>100||columns>100)throw new Error('Choose 1–100 grid rows and columns.');
  const cellSize=Math.max(floor.width/columns,floor.height/rows),cells=[];
  const polygon=floor.outline||[[0,0],[floor.width,0],[floor.width,floor.height],[0,floor.height]];
  for(let y=0;y<rows;y++)for(let x=0;x<columns;x++)if(clippedArea(polygon,{x:x*cellSize,y:y*cellSize,width:cellSize,height:cellSize})>EPS)cells.push([x,y]);
  if(!cells.length)throw new Error('The existing floor has no usable area.');
  return {cells,cellSize,origin:{x:0,y:0},dimensions:boundaryEdges(cells).map(e=>({edgeId:e.id,value:e.lengthCells*cellSize,visible:true})),displayUnit:'m'};
}
export function assertFloorShapeChange(floor,newShape) {
  const checked=validateShape(newShape),next={...floor,shape:checked};
  const blocked=(floor.items||[]).filter(item=>!containsRect(next,item)).map(item=>item.code||item.id);
  if(blocked.length)throw new Error(`Floor change blocked: move or remove ${blocked.join(', ')} before removing their floor cells or changing dimensions.`);
  return checked;
}
