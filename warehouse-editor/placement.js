import { containsRect } from './floor-grid.js';

const EPS = 1e-8;
const SOLID = new Set(['rack', 'office', 'obstacle']);
const KEEP_CLEAR = new Set(['aisle', 'staging', 'receiving', 'dispatch']);
const tidy = value => Math.round(value * 1e8) / 1e8;
const overlaps = (a,b) => a.x < b.x+b.width-EPS && a.x+a.width > b.x+EPS && a.y < b.y+b.height-EPS && a.y+a.height > b.y+EPS;
function collidesByType(a,b) {
  if(a==='zone'||b==='zone')return false;
  return (SOLID.has(a)&&SOLID.has(b)) || (a==='rack'&&KEEP_CLEAR.has(b)) || (b==='rack'&&KEEP_CLEAR.has(a));
}

export const itemsCollide=(a,b)=>collidesByType(a.type,b.type)&&overlaps(a,b);

/** Boundary and collision constraints are mandatory, even when all snapping is off. */
export function placementError(item, floor) {
  if(!item || !['x','y','width','height'].every(key=>Number.isFinite(item[key])) || item.width<=0 || item.height<=0) return 'Enter valid positive dimensions and finite coordinates.';
  if(!containsRect(floor,item))return `${item.code||'This element'} must stay completely inside the floor boundary.`;
  const collision=(floor.items||[]).find(other=>other!==item && (!item.id||other.id!==item.id) && itemsCollide(item,other));
  if(collision)return `${item.code||'This element'} cannot overlap ${collision.code||collision.type}. Move it to a clear area.`;
  return '';
}

function axisCandidates(item, peers, axis, target, tolerance) {
  const dimension=axis==='x'?'width':'height',otherAxis=axis==='x'?'y':'x',otherDimension=axis==='x'?'height':'width';
  const size=item[dimension], candidates=[];
  const add=(position,value,kind)=>{
    if(Math.abs(position-target)<=tolerance+EPS)candidates.push({position:tidy(position),guide:{axis,value:tidy(value),kind},distance:Math.abs(position-target)});
  };
  for(const peer of peers) {
    for(const edge of [peer[axis],peer[axis]+peer[dimension]]) {
      add(edge,edge,'edge');add(edge-size,edge,'edge');
    }
    const centre=peer[axis]+peer[dimension]/2;add(centre-size/2,centre,'center');
  }
  // Equal gaps only use nearby rows/columns. Do not infer spacing from remote racks.
  const aligned=peers.filter(peer=>item[otherAxis] < peer[otherAxis]+peer[otherDimension]+tolerance && item[otherAxis]+item[otherDimension] > peer[otherAxis]-tolerance).sort((a,b)=>a[axis]-b[axis]);
  for(let n=0;n<aligned.length-1;n++) {
    const a=aligned[n],b=aligned[n+1],gap=b[axis]-a[axis]-a[dimension];
    if(gap<-EPS)continue;
    const after=b[axis]+b[dimension]+gap,before=a[axis]-gap-size;
    add(after,after,'spacing');add(before,before+size,'spacing');
    // Place between existing objects with equal clearances on either side.
    if(gap>=size-EPS){const between=a[axis]+a[dimension]+(gap-size)/2;add(between,between,'spacing');}
  }
  const seen=new Set();
  return candidates.sort((a,b)=>a.distance-b.distance || ({spacing:0,center:1,edge:2}[a.guide.kind]-{spacing:0,center:1,edge:2}[b.guide.kind])).filter(candidate=>{
    const key=candidate.position.toFixed(8);if(seen.has(key))return false;seen.add(key);return true;
  }).slice(0,8);
}

/** Pure pointer-position resolver. Grid size is in metres, never display pixels. */
export function resolvePlacement(item, floor, x, y, {snap=true,step=1,smartGuides=true,tolerance=.3}={}) {
  if(!Number.isFinite(x)||!Number.isFinite(y))return {valid:false,x:item.x,y:item.y,guides:[],reason:'Choose a finite position on the floor.'};
  const raw={...item,x:tidy(x),y:tidy(y)};
  const gridEnabled=snap&&Number.isFinite(step)&&step>0;
  const origin=floor.shape?.origin||{x:0,y:0};
  const gx=gridEnabled?tidy(origin.x+Math.round((x-origin.x)/step)*step):raw.x;
  const gy=gridEnabled?tidy(origin.y+Math.round((y-origin.y)/step)*step):raw.y;
  const near=Number.isFinite(tolerance)?Math.max(0,Math.min(tolerance,10)):.3;
  const peers=(floor.items||[]).filter(other=>other!==item && (!item.id||other.id!==item.id) && other.type===item.type);
  const xs=smartGuides?axisCandidates(raw,peers,'x',x,near):[],ys=smartGuides?axisCandidates(raw,peers,'y',y,near):[];
  const candidates=[];
  const add=(cx,cy,guides,priority)=>candidates.push({x:cx,y:cy,guides,priority,distance:Math.hypot(cx-x,cy-y)});
  for(const a of xs)for(const b of ys)add(a.position,b.position,[a.guide,b.guide],0);
  for(const a of xs){if(gridEnabled)add(a.position,gy,[a.guide],1);add(a.position,raw.y,[a.guide],2);}
  for(const b of ys){if(gridEnabled)add(gx,b.position,[b.guide],1);add(raw.x,b.position,[b.guide],2);}
  if(gridEnabled){add(gx,gy,[],3);add(gx,raw.y,[],4);add(raw.x,gy,[],4);}
  add(raw.x,raw.y,[],5);
  candidates.sort((a,b)=>a.priority-b.priority||a.distance-b.distance);
  const checked=new Set();
  for(const candidate of candidates) {
    const key=`${candidate.x}:${candidate.y}`;if(checked.has(key))continue;checked.add(key);
    if(!placementError({...item,x:candidate.x,y:candidate.y},floor))return {valid:true,x:candidate.x,y:candidate.y,guides:candidate.guides,reason:''};
  }
  return {valid:false,x:item.x,y:item.y,guides:[],reason:placementError(raw,floor)||'No valid position satisfies the floor boundary and collision rules.'};
}
