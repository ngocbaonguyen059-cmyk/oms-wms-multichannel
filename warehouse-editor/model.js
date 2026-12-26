import { itemsCollide } from './placement.js';
import { validateShape, shapeArea, shapeBounds, containsRect } from './floor-grid.js';
export const STORAGE_KEY = 'oms-wms-layout-editor-v1';
export const TYPES = {
  zone: { label: 'Storage zone', color: '#3f6b5c', fill: '#f2f7f5', w: 22, h: 14, prefix: 'ZONE' },
  rack: { label: 'Storage rack', color: '#94a3b8', fill: '#eef2f6', w: 10, h: 2.5, prefix: 'RACK' },
  aisle: { label: 'Aisle / walkway', color: '#64748b', fill: '#edf1f5', w: 3, h: 18, prefix: 'AISLE' },
  receiving: { label: 'Receiving dock', color: '#334155', fill: '#e2e8f0', w: 9, h: 5, prefix: 'IN' },
  dispatch: { label: 'Dispatch dock', color: '#9d174d', fill: '#fce7f3', w: 9, h: 5, prefix: 'OUT' },
  staging: { label: 'Staging area', color: '#7951a8', fill: '#efe4ff', w: 12, h: 6, prefix: 'STAGE' },
  office: { label: 'Office / facilities', color: '#546278', fill: '#e7ecf3', w: 8, h: 6, prefix: 'OFFICE' },
  obstacle: { label: 'Wall / obstruction', color: '#7b5360', fill: '#e3d5dc', w: 1, h: 8, prefix: 'WALL' },
};
export const clone = value => structuredClone(value);
export const uid = () => crypto.randomUUID();
export const round = value => Math.round(value * 100) / 100;
export const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
export function makeFloor(name = 'Ground floor', width = 60, height = 40) {
  return { id: uid(), name, width, height, outline: null, items: [] };
}
export function createItem(type, floor, x = 5, y = 5) {
  const meta = TYPES[type]; if (!meta) throw new Error('Unknown warehouse element.');
  let n = 1; while (floor.items.some(item => item.code === `${meta.prefix}-${String(n).padStart(2,'0')}`)) n++;
  return { id: uid(), type, code: `${meta.prefix}-${String(n).padStart(2,'0')}`, name: meta.label,
    x: round(Math.max(0, Math.min(x, floor.width - Math.min(meta.w, floor.width)))), y: round(Math.max(0, Math.min(y, floor.height - Math.min(meta.h, floor.height)))),
    width: Math.min(meta.w, floor.width), height: Math.min(meta.h, floor.height), rotation: 0,
    levels: 4, bays: 5, bins: 2, capacity: 1, notes: '' };
}
export function createProject(template = 'standard', name = 'Ho Chi Minh warehouse', width = 60, height = 40) {
  const floor = makeFloor('Ground floor', width, height);
  if (template === 'standard') {
    const add = (type, code, x,y,w,h,name) => { const item=createItem(type,floor,x,y); Object.assign(item,{code,name:name || TYPES[type].label,x,y,width:w,height:h}); floor.items.push(item); return item; };
    add('zone','ZONE-A',4,4,23,24,'Electronics'); add('zone','ZONE-B',33,4,23,24,'Home & apparel');
    add('aisle','AISLE-01',28,3,4,26,'Main aisle');
    for(let side=0;side<2;side++) for(let row=0;row<4;row++) add('rack',`RACK-${String(side*4+row+1).padStart(2,'0')}`,6+side*29,8+row*4.5,19,2.5,side?'Home & apparel':'Electronics');
    add('receiving','IN-01',4,32,11,5,'Inbound receiving'); add('staging','STAGE-01',18,31,24,6,'Sort & staging'); add('dispatch','OUT-01',45,32,11,5,'Outbound dispatch');
    // Scale the template to the requested building dimensions.
    for(const item of floor.items) { item.x=round(item.x*width/60); item.y=round(item.y*height/40); item.width=round(item.width*width/60); item.height=round(item.height*height/40); }
  } else if (template === 'l-shape') floor.outline = [[0,0],[width,0],[width,height*.55],[width*.6,height*.55],[width*.6,height],[0,height]].map(p=>p.map(round));
  return { version: 1, id: uid(), name, unit: 'm', floors: [floor], updatedAt: new Date().toISOString() };
}
export function area(floor) { if(floor.shape)return shapeArea(floor.shape); if(!floor.outline) return floor.width*floor.height; return Math.abs(floor.outline.reduce((sum,p,i,a)=>{const q=a[(i+1)%a.length];return sum+p[0]*q[1]-q[0]*p[1];},0))/2; }
export const locations = item => item.type === 'rack' ? item.levels*item.bays*item.bins : 0;
export function moveItem(item, floor, x, y, snap = true) {
  const step = v => snap ? Math.round(v * 2) / 2 : round(v);
  item.x=round(Math.max(0,Math.min(step(x),floor.width-item.width))); item.y=round(Math.max(0,Math.min(step(y),floor.height-item.height)));
}
export function rotateItem(item, floor) {
  if(item.height>floor.width || item.width>floor.height) throw new Error('The rotated element would be larger than this floor.');
  const cx=item.x+item.width/2,cy=item.y+item.height/2;
  [item.width,item.height]=[item.height,item.width]; item.rotation=(item.rotation+90)%360;
  moveItem(item,floor,cx-item.width/2,cy-item.height/2,false);
}
export function outlineIsSimple(points) {
  const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  for(let i=0;i<points.length;i++) for(let j=i+1;j<points.length;j++) {
    if(j===i+1 || (i===0&&j===points.length-1)) continue;
    const a=points[i],b=points[(i+1)%points.length],c=points[j],d=points[(j+1)%points.length];
    if(cross(a,b,c)*cross(a,b,d)<=0&&cross(c,d,a)*cross(c,d,b)<=0 && Math.max(a[0],b[0])>=Math.min(c[0],d[0]) && Math.max(c[0],d[0])>=Math.min(a[0],b[0]) && Math.max(a[1],b[1])>=Math.min(c[1],d[1]) && Math.max(c[1],d[1])>=Math.min(a[1],b[1])) return false;
  } return true;
}
export function issues(project) {
  const result=[];
  for(const floor of project.floors) {
    for(const item of floor.items) {
      if(!containsRect(floor,item)) result.push({floor:floor.id,item:item.id,text:`${floor.name}: ${item.code} extends outside the building outline.`});
    }
    for(let i=0;i<floor.items.length;i++) for(let j=i+1;j<floor.items.length;j++) {
      const a=floor.items[i],b=floor.items[j];
      if(itemsCollide(a,b))result.push({floor:floor.id,item:a.id,text:`${floor.name}: ${a.code} overlaps ${b.code}.`});
    }
  } return result;
}
export function validateProject(raw) {
  if(!raw || raw.version!==1 || raw.unit!=='m' || !Array.isArray(raw.floors) || raw.floors.length<1 || raw.floors.length>20) throw new Error('Choose a valid layout JSON file (version 1, metres, 1–20 floors).');
  const ids=new Set(); const id=v=>{if(typeof v!=='string'||!/^[-_a-zA-Z0-9]{1,100}$/.test(v)||ids.has(v))throw new Error('Layout IDs must be present and unique.');ids.add(v);return v;};
  const text=(v,max=100)=>{if(typeof v!=='string'||!v.trim()||v.length>max)throw new Error('A layout name or code is missing or too long.');return v.trim();};
  const num=(v,min,max,integer=false)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max||(integer&&!Number.isInteger(v)))throw new Error('A dimension or rack setting is outside its allowed range.');return v;};
  return { version:1,id:id(raw.id),name:text(raw.name),unit:'m',updatedAt:new Date().toISOString(),floors:raw.floors.map(f=>{
    const floor={id:id(f.id),name:text(f.name),width:num(f.width,.01,100000),height:num(f.height,.01,100000),outline:null,items:[]};
    if(f.shape){floor.shape=validateShape(f.shape);const bounds=shapeBounds(floor.shape);floor.width=bounds.width;floor.height=bounds.height;}
    if(f.gridSettings){const g=f.gridSettings;floor.gridSettings={rows:num(g.rows,1,100,true),columns:num(g.columns,1,100,true),displaySize:num(g.displaySize,12,80),snap:g.snap!==false,showGrid:g.showGrid!==false,smartGuides:g.smartGuides!==false};}
    if(!f.shape && f.outline!==null) {if(!Array.isArray(f.outline)||f.outline.length<3||f.outline.length>40)throw new Error('Building outlines need 3–40 corners.');floor.outline=f.outline.map(p=>{if(!Array.isArray(p)||p.length!==2)throw new Error('Invalid outline corner.');return [num(p[0],0,floor.width),num(p[1],0,floor.height)];});if(area(floor)<1 || !outlineIsSimple(floor.outline))throw new Error('The building outline must be a simple shape without crossing edges.');}
    if(!Array.isArray(f.items)||f.items.length>500)throw new Error('Each floor supports up to 500 elements.');
    const codes=new Set(); floor.items=f.items.map(v=>{if(!Object.hasOwn(TYPES,v.type))throw new Error('Unknown element type.');if(![0,90,180,270].includes(v.rotation))throw new Error('Element rotation must be 0, 90, 180 or 270 degrees.');const code=text(v.code,40);if(codes.has(code.toUpperCase()))throw new Error('Location codes must be unique on each floor.');codes.add(code.toUpperCase());
      return {id:id(v.id),type:v.type,code,name:text(v.name),x:num(v.x,-100000,100000),y:num(v.y,-100000,100000),width:num(v.width,.05,100000),height:num(v.height,.05,100000),rotation:num(v.rotation,0,270,true),levels:num(v.levels,1,20,true),bays:num(v.bays,1,50,true),bins:num(v.bins,1,20,true),capacity:num(v.capacity,1,1000,true),notes:typeof v.notes==='string'?v.notes.slice(0,1000):''};});return floor;
  })};
}
export class History {
  undoStack=[]; redoStack=[];
  push(state) { this.undoStack.push(clone(state)); if(this.undoStack.length>80)this.undoStack.shift();this.redoStack=[]; }
  undo(state) { if(!this.undoStack.length)return state;this.redoStack.push(clone(state));return this.undoStack.pop(); }
  redo(state) { if(!this.redoStack.length)return state;this.undoStack.push(clone(state));return this.redoStack.pop(); }
}
