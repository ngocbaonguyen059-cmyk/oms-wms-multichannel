import { openShapeEditor } from './shape-editor.js';
import { shapeBounds, assertFloorShapeChange, containsRect } from './floor-grid.js';
import { resolvePlacement, placementError } from './placement.js';
import { defaultLayout, warehouseInfo } from './repository.js';
const serverMode = document.querySelector('meta[name="oms-auth-mode"]')?.content === 'server';
const service = await import(serverMode ? './server-adapter.js' : './auth-service.js');
const { loadLayout, saveLayout } = service;
const { createAuthStore } = serverMode ? service : await import('./auth-store.js');
const { mountAuthUI } = serverMode ? service : await import('./auth-ui.js');
import { renderFloorScene } from './render.js';
import { TYPES, clone, uid, round, esc, makeFloor, createItem, createProject, area, locations, issues, validateProject, outlineIsSimple, History } from './model.js';
import { icon as sharedIcon } from '../src/icons.js';

const paths={cursor:'<path d="m5 3 14 10-7 1-3 7-4-18Z"/>',hand:'<path d="M8 12V5a2 2 0 0 1 4 0v6-8a2 2 0 0 1 4 0v8-5a2 2 0 0 1 4 0v9c0 5-4 7-8 7-2 0-4-2-5-4l-4-6a2 2 0 0 1 3-2l2 2Z"/>',undo:'<path d="M8 4 3 9l5 5M3 9h11a6 6 0 0 1 0 12"/>',redo:'<path d="m16 4 5 5-5 5m5-5H10a6 6 0 0 0 0 12"/>',rotate:'<path d="M20 9a8 8 0 1 0 0 8M20 3v6h-6"/>',copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v12h5"/>',trash:'<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',save:'<path d="M4 3h13l4 4v14H3V3h1Zm3 0v6h10V3M7 21v-8h10v8"/>',expand:'<path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6"/>',fit:'<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/><rect x="7" y="7" width="10" height="10" rx="1"/>',eye:'<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',outline:'<path d="M4 3h16v9h-8v9H4V3Z"/>',upload:'<path d="M12 16V3m-5 5 5-5 5 5M3 16v5h18v-5"/>',minus:'<path d="M5 12h14"/>',magnet:'<path d="M4 3v11a8 8 0 0 0 16 0V3h-5v11a3 3 0 0 1-6 0V3H4Zm0 5h5m6 0h5"/>',rack:'<path d="M3 3v18M21 3v18M3 10h18M3 19h18M6 3h5v6H6zM14 3h4v6h-4zM6 12h5v6H6zM14 12h4v6h-4z"/>',zone:'<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 3"/><path d="M8 12h8m-4-4v8"/>',aisle:'<path d="M5 3v18M19 3v18M12 3v3m0 3v3m0 3v3m0 3v1"/>',office:'<path d="M4 21V3h16v18M8 7h2m4 0h2M8 11h2m4 0h2M10 21v-6h4v6"/>',obstacle:'<path d="M3 4h18v16H3zM3 10h18M3 15h18M8 4v6m8 0v5M8 15v5"/>',staging:'<path d="m12 2 9 5-9 5-9-5 9-5Zm-9 10 9 5 9-5m-18 5 9 5 9-5"/>'};
const ico=name=>paths[name]?`<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`:sharedIcon(name);
const typeIcon=type=>({receiving:'down',dispatch:'up'}[type]||type);
const params=new URLSearchParams(location.search);
const warehouseId=serverMode?service.warehouse.id:warehouseInfo(params.get('warehouse'))?params.get('warehouse'):'hcm';
const linkedWarehouse=serverMode?service.warehouse:warehouseInfo(warehouseId);
let project,revision=null,syncError='',workspaceVersion=0,dirty=false;
let pendingWrites=Promise.resolve();
let activeFloor,selected=null,tool='select',preview=false,grid=true,snap=true,points=[],layerQuery='',savedLabel='Linked to OMS-WMS',camera={x:-5,y:-5,w:70,h:50},drag=null;
const history=new History(),root=document.querySelector('#editor'),dialog=document.querySelector('#dialog');
const avatarHost=document.createElement('div');
const store=createAuthStore({
  warehouseId,
  beforeTransition:()=>pendingWrites,
  getGuestDraft,
  onLayoutChanged:()=>{
    syncError='This warehouse layout changed in another tab. Reload the latest layout before saving.';
    syncNotice();
  },
  onError:error=>toast(error.message)
});
const floor=()=>project.floors.find(f=>f.id===activeFloor)||project.floors[0];
const item=()=>floor().items.find(i=>i.id===selected);
const btn=(action,label,symbol,cls='',extra='')=>`<button type="button" data-action="${action}" class="${cls}" title="${esc(label)}" ${extra}>${symbol?ico(symbol):''}<span>${label}</span></button>`;
const field=(label,name,value,opts='')=>`<label>${label}<input name="${name}" value="${esc(value)}" ${opts}></label>`;
const numeric=(label,name,value,min=.5,max=500,step=.5)=>field(label,name,value,`type="number" min="${min}" max="${max}" step="${step}" required`);
let toastTimer, guides=[];
const floorBounds=()=>floor().shape?shapeBounds(floor().shape):{x:0,y:0,width:floor().width,height:floor().height};
const gridStep=()=>floor().shape?.cellSize||1;
const preferences=()=>({rows:8,columns:12,displaySize:42,snap:true,showGrid:true,smartGuides:true,...floor().gridSettings});
function positionItem(i,x,y){const result=resolvePlacement(i,floor(),x,y,{snap,step:gridStep(),smartGuides:preferences().smartGuides,tolerance:camera.w/Math.max(1,document.querySelector('#stage').clientWidth)*8});if(result.valid){i.x=result.x;i.y=result.y;guides=result.guides;}else guides=[];return result;}
function applyItemFields(target, targetFloor, form) {
  const fields=Object.fromEntries(new FormData(form));
  for(const key of ['x','y','width','height','levels','bays','bins','capacity']) {
    if(fields[key]!==undefined)target[key]=Number(fields[key]);
  }
  target.code=fields.code.trim();
  target.name=fields.name.trim();
  target.notes=fields.notes.trim();
  const error=placementError(target,targetFloor);
  if(error)throw new Error(error);
}
function getGuestDraft() {
  if(store.currentUser || !project)return;
  const form=document.querySelector('#properties-form');
  if(!preview && form && item() && [...form.querySelectorAll('input,textarea')].some(input=>input.value!==input.defaultValue)) {
    if(!form.checkValidity())throw new Error('Complete the selected element’s properties before moving this layout to an account.');
    const draft=clone(project),draftFloor=draft.floors.find(f=>f.id===activeFloor);
    applyItemFields(draftFloor.items.find(i=>i.id===selected),draftFloor,form);
    return {guestDraft:draft,expectedGuestRaw:revision};
  }
  if(dirty)return {guestDraft:clone(project),expectedGuestRaw:revision};
}
function editFloorShape(){if(preview)return;openShapeEditor({floor:floor(),onApply:async(shape,settings)=>{assertFloorShapeChange(floor(),shape);const b=shapeBounds(shape);if(!await commit(()=>{Object.assign(floor(),{shape,outline:null,width:b.width,height:b.height,gridSettings:settings});},'Floor shape saved. Rack positions and bin IDs preserved.',true))throw new Error('Could not save floor shape. See the sync notice.');grid=settings.showGrid;snap=settings.snap;fit();}});}

function toast(message) {const el=document.querySelector('#toast');el.textContent=message;el.classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('visible'),4200);}
function syncNotice() { const el=document.querySelector('#editor-sync-notice');if(el){el.innerHTML=syncError?'<span>'+esc(syncError)+'</span>'+btn('reload-layout','Reload latest','refresh','secondary'):'';el.hidden=!syncError;} }
function save() {
  const version=workspaceVersion, snapshot=clone(project), owner=store.currentUser?.id ?? null;
  dirty=true;
  const write=pendingWrites.then(async()=>{
    if(version!==workspaceVersion)return false;
    try {
      const saved=await saveLayout({id:warehouseId,project:snapshot,expectedRaw:revision,expectedUserId:owner});
      if(version!==workspaceVersion)return false;
      revision=saved.raw;
      if(write===pendingWrites){dirty=false;project.updatedAt=saved.project.updatedAt;}
      savedLabel=serverMode?'Draft saved · not published':'Saved · OMS-WMS updated';syncError='';
    } catch(error) {
      if(version!==workspaceVersion)return false;
      savedLabel='Not synced';syncError=error.message;toast(syncError);
    }
    const status=document.querySelector('#save-status');
    if(status)status.textContent=savedLabel;
    syncNotice();
    return !syncError;
  });
  pendingWrites=write;
  return write;
}
async function commit(fn,message,atomic=false) { const version=workspaceVersion,before=clone(project),wasDirty=dirty;try{fn();
  for(const f of project.floors){const old=before.floors.find(v=>v.id===f.id);if(!old)continue;for(const i of f.items){const prior=old.items.find(v=>v.id===i.id);if(!prior||['x','y','width','height','rotation'].some(k=>prior[k]!==i[k])){const error=placementError(i,f);if(error)throw new Error(error);}}}
  project=validateProject(project);const saved=await save();if(version!==workspaceVersion)return false;if(!saved&&atomic){project=before;dirty=wasDirty;render();return false;}history.push(before);guides=[];render();if(message&&saved)toast(message);return saved;
}catch(error){project=before;render();toast(error.message);return false;} }
function fit() {const stage=document.querySelector('#stage');if(!stage||!project)return;const box=stage.getBoundingClientRect(),f=floorBounds(),ratio=box.width/Math.max(1,box.height);let w=f.width+12,h=f.height+12;if(w/h<ratio)w=h*ratio;else h=w/ratio;camera={x:f.x+(f.width-w)/2,y:f.y+(f.height-h)/2,w,h};renderCanvas();}
function render() {
  if(!project.floors.some(f=>f.id===activeFloor))activeFloor=project.floors[0].id;
  if(!item())selected=null;
  grid=preferences().showGrid;snap=preferences().snap;
  const f=floor(),racks=f.items.filter(i=>i.type==='rack'),warnings=issues(project);
  root.innerHTML=`<header class="studio-header"><a class="studio-brand" href="./index.html?warehouse=${warehouseId}" aria-label="Warehouse Studio">${ico('warehouse')}<span>WAREHOUSE<span>STUDIO</span></span></a><div class="project-title"><strong>${esc(project.name)}</strong><span><i></i><span id="save-status">${savedLabel}</span><b>${esc(linkedWarehouse.code || warehouseId)}</b></span></div><div class="header-actions">${btn('new','New layout','plus','quiet')}${btn('import','Import','upload','quiet')}${btn('export','Export','download','quiet')}${btn('save','Save layout','save','primary')}</div></header>
  <div class="workspace-bar"><div class="workspace-tabs"><button class="${!preview?'active':''}" data-action="edit">${ico('cursor')}Layout editor</button><button class="${preview?'active':''}" data-action="preview">${ico('eye')}Preview</button></div><div class="workspace-info"><a class="back-to-warehouse" href="${serverMode?`/warehouse-editor/?warehouse=${warehouseId}`:`/?warehouse=${warehouseId}&floor=${activeFloor}#warehouse`}">${ico('arrow')}Back to ${esc(linkedWarehouse.name)}</a><i></i><span>Metres</span><button data-action="help" title="Editor help">${ico('help')}</button>${btn('fullscreen','Full screen','expand','icon-only')}</div></div>
  <div id="editor-sync-notice" hidden></div><div class="workspace ${preview?'preview':''}"><aside class="left-panel"><div class="panel-heading"><div><span class="eyebrow">BUILD YOUR SPACE</span><h2>Elements</h2></div><span class="pill">8 types</span></div><p class="panel-note">Choose an element, then click the floor. Or drag it onto the canvas.</p><div class="palette">${Object.entries(TYPES).map(([key,meta])=>`<button draggable="true" data-type="${key}" class="${tool===key?'selected':''}" title="Place ${meta.label}"><span style="color:${meta.color};background:${meta.fill}">${ico(typeIcon(key))}</span><strong>${meta.label}</strong>${ico('plus')}</button>`).join('')}</div><div class="building-tools">${btn('shape-editor','Floor Shape Editor','outline','full')}${btn('grid-settings','Floor grid settings','grid','full')}${btn('floor-settings','Floor details','settings','full')}</div><div class="layers-heading"><h2>On this floor <span>${f.items.length}</span></h2>${btn('clear-selection','Deselect','close','icon-only')}</div><label class="layer-search">${ico('search')}<input id="layer-search" type="search" placeholder="Find a location on this floor…" aria-label="Search floor elements" value="${esc(layerQuery)}"></label><div id="layer-list"></div><div class="left-bottom">${ico('info')} Drawing editor. Edit bin stock in OMS-WMS.</div></aside>
  <section class="canvas-column" aria-label="Warehouse drawing workspace"><div class="canvas-top"><div class="floor-picker">${ico('layers')}<select id="floor-select" aria-label="Active floor">${project.floors.map(fl=>`<option value="${fl.id}" ${fl.id===activeFloor?'selected':''}>${esc(fl.name)}</option>`).join('')}</select>${btn('add-floor','Add floor','plus','icon-only')}</div><div class="canvas-stats"><span><b>${round(area(f))}</b> m²</span><span><b>${racks.length}</b> racks</span><span><b>${racks.reduce((sum,r)=>sum+locations(r),0)}</b> bin locations</span></div></div><div id="stage"><svg id="canvas" role="application" aria-label="Warehouse floor canvas. Choose an element, then click to place. Drag to move; use the properties panel for exact dimensions." tabindex="0"></svg><div class="floating-tools">${btn('select','Select · V','cursor',tool==='select'?'active icon-only':'icon-only')}${btn('pan','Pan · H','hand',tool==='pan'?'active icon-only':'icon-only')}<span></span>${btn('undo','Undo · Ctrl+Z','undo','icon-only',history.undoStack.length?'':'disabled')}${btn('redo','Redo · Ctrl+Shift+Z','redo','icon-only',history.redoStack.length?'':'disabled')}<span></span>${btn('grid','Show grid','grid',`icon-only ${grid?'active':''}`,`aria-pressed="${grid}"`)}${btn('snap','Snap to Grid','magnet',`icon-only ${snap?'active':''}`,`aria-pressed="${snap}"`)}</div><div id="canvas-hint"></div><div class="zoom-controls">${btn('zoom-out','Zoom out','minus','icon-only')}<span id="zoom-value"></span>${btn('zoom-in','Zoom in','plus','icon-only')}<span></span>${btn('fit','Fit to Floor','fit','icon-only')}${btn('reset-view','Reset view','refresh','icon-only')}</div><div class="north-arrow">N<span>↑</span></div></div><footer class="canvas-footer"><span id="mode-label">${preview?'Preview · read only':'Select & arrange'}</span><span>Grid ${round(gridStep())} m · Snap ${snap?'on':'off'} · Guides ${preferences().smartGuides?'on':'off'}</span><button data-action="checks" class="${warnings.length?'warning':''}">${ico(warnings.length?'alert':'circleCheck')}${warnings.length?`${warnings.length} layout checks`:'Layout checks clear'}</button></footer></section>
  <aside class="right-panel" id="inspector"></aside></div>`;
  root.querySelector('.header-actions').append(avatarHost);
  renderLayers();renderInspector();renderCanvas();bindCanvas();syncNotice();
}
function renderLayers() {document.querySelector('#layer-list').innerHTML=floor().items.filter(i=>`${i.code} ${i.name} ${TYPES[i.type].label}`.toLowerCase().includes(layerQuery.toLowerCase())).map(i=>`<button data-item="${i.id}" class="layer-row ${i.id===selected?'selected':''}"><span style="color:${TYPES[i.type].color}">${ico(typeIcon(i.type))}</span><span><strong>${esc(i.code)}</strong><small>${esc(i.name)}</small></span>${ico('right')}</button>`).join('')||'<p class="empty-note">No elements found on this floor.</p>';}
function renderInspector() {
  const el=document.querySelector('#inspector'),i=item(),f=floor();
  if(!i) {el.innerHTML=`<div class="panel-heading"><div><span class="eyebrow">LAYOUT PROPERTIES</span><h2>Your warehouse</h2></div>${ico('settings')}</div><div class="inspector-body"><div class="building-preview">${ico('warehouse')}<span>${esc(f.name)}</span></div><h3>${esc(project.name)}</h3><p class="inspector-note">A plan for every location.<br>Select an element to fine-tune its details.</p><dl class="summary-list"><div><dt>Building dimensions</dt><dd>${f.width} × ${f.height} m</dd></div><div><dt>Floor area</dt><dd>${round(area(f))} m²</dd></div><div><dt>Building shape</dt><dd>${f.shape?'Cell grid':f.outline?'Legacy outline':'Rectangle'}</dd></div><div><dt>Floors</dt><dd>${project.floors.length}</dd></div><div><dt>Elements</dt><dd>${f.items.length}</dd></div></dl>${btn('shape-editor','Configure floor shape','settings','secondary full',preview?'disabled':'')}<div class="guide-card"><span class="eyebrow">A GOOD PLACE TO START</span><h3>From outline to operations</h3><ol><li>Paint the floor cells and enter edge dimensions.</li><li>Mark your zones and aisles.</li><li>Add racks, docks and facilities.</li><li>Configure bins, then save.</li></ol></div><div class="legend">${Object.entries(TYPES).map(([,m])=>`<span><i style="background:${m.color}"></i>${m.label}</span>`).join('')}</div></div>`;return;}
  const warning=issues(project).find(w=>w.item===i.id);
  el.innerHTML=`<div class="panel-heading"><div><span class="eyebrow">${preview?'ELEMENT DETAILS':'ELEMENT PROPERTIES'}</span><h2>${esc(i.code)}</h2></div><span class="element-type" style="color:${TYPES[i.type].color};background:${TYPES[i.type].fill}">${ico(typeIcon(i.type))}</span></div><div class="inspector-body"><div class="selection-actions">${btn('rotate','Rotate 90°','rotate','secondary',preview?'disabled':'')}${btn('duplicate','Duplicate','copy','icon-only secondary',preview?'disabled':'')}${btn('delete','Delete element','trash','icon-only danger',preview?'disabled':'')}</div>${warning?`<div class="inline-warning">${ico('alert')}${esc(warning.text)}</div>`:''}<form id="properties-form"><fieldset ${preview?'disabled':''}>${field('Location code','code',i.code,'maxlength="40" required')}${field('Name / purpose','name',i.name,'maxlength="100" required')}<div class="field-section">POSITION & SIZE <span>metres</span></div><div class="field-grid">${numeric('X position','x',i.x,floorBounds().x,floorBounds().x+f.width,'any')}${numeric('Y position','y',i.y,floorBounds().y,floorBounds().y+f.height,'any')}${numeric('Width','width',i.width,.05,f.width,'any')}${numeric('Depth','height',i.height,.05,f.height,'any')}</div><p class="field-hint">Measured from the top-left of the floor. Orientation ${i.rotation}°.</p>${i.type==='rack'?`<div class="field-section">RACK CONFIGURATION</div><div class="field-grid">${numeric('Levels','levels',i.levels,1,20,1)}${numeric('Bays','bays',i.bays,1,50,1)}${numeric('Bins per bay / level','bins',i.bins,1,20,1)}${numeric('Pallets per bin','capacity',i.capacity,1,1000,1)}</div><div class="capacity-summary"><strong>${locations(i)}</strong><span>bin locations<small>${locations(i)*i.capacity} pallet capacity · design only</small></span></div>`:''}<label>Notes<textarea name="notes" rows="3" maxlength="1000" placeholder="Access, storage or handling notes…">${esc(i.notes)}</textarea></label>${preview?'':'<button class="primary full" type="submit">Apply changes</button>'}</fieldset></form>${i.type==='rack'?btn('bins','View bin addresses','grid','secondary full bin-button'):''}<div class="stable-id"><strong>Permanent element ID</strong><code>${esc(i.id)}</code><p>Stays the same when this element is moved or renamed.</p></div></div>`;
}
function scene(interactive=true) { return renderFloorScene(floor(),{selectedId:selected,interactive,preview,grid,points,tool,viewport:interactive?camera:null}); }
function renderCanvas() {
  const canvas=document.querySelector('#canvas');if(!canvas)return;canvas.setAttribute('viewBox',`${camera.x} ${camera.y} ${camera.w} ${camera.h}`);canvas.innerHTML=scene()+guides.map(g=>g.axis==='x'?`<line x1="${g.value}" x2="${g.value}" y1="${camera.y}" y2="${camera.y+camera.h}" stroke="#d83b95" stroke-width="1" stroke-dasharray="5 4" vector-effect="non-scaling-stroke" pointer-events="none"/>`:`<line y1="${g.value}" y2="${g.value}" x1="${camera.x}" x2="${camera.x+camera.w}" stroke="#d83b95" stroke-width="1" stroke-dasharray="5 4" vector-effect="non-scaling-stroke" pointer-events="none"/>`).join('');
  document.querySelector('#zoom-value').textContent=`${Math.round(floor().width/camera.w*100)}%`;
  document.querySelector('#canvas-hint').innerHTML=tool==='outline'?`<span>${ico('outline')}Click building corners · ${points.length} points</span>${btn('finish-outline','Finish outline','check','primary',points.length<3?'disabled':'')}${btn('cancel-tool','Cancel',null,'secondary')}`:TYPES[tool]?`<span>${ico(typeIcon(tool))}Click the floor to place ${TYPES[tool].label.toLowerCase()}</span>${btn('cancel-tool','Cancel',null,'secondary')}`:'';
  document.querySelector('#canvas-hint').classList.toggle('shown',tool==='outline'||!!TYPES[tool]);
  document.querySelector('#mode-label').textContent=preview?'Preview · read only':tool==='pan'?'Pan · drag the canvas':tool==='outline'?'Drawing building outline':TYPES[tool]?'Place an element':'Select & arrange';
}
function world(event) {const svg=document.querySelector('#canvas');return new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());}
function zoom(factor,anchor) {const w=Math.max(.5,Math.min(1000000,camera.w*factor)),ratio=w/camera.w,p=anchor||{x:camera.x+camera.w/2,y:camera.y+camera.h/2};camera={x:p.x-(p.x-camera.x)*ratio,y:p.y-(p.y-camera.y)*ratio,w,h:camera.h*ratio};renderCanvas();}
function bindCanvas() {
  const svg=document.querySelector('#canvas');
  svg.addEventListener('wheel',e=>{e.preventDefault();zoom(e.deltaY>0?1.1:1/1.1,world(e));},{passive:false});
  svg.addEventListener('pointerdown',e=>{
    if(e.button!==0&&e.button!==1)return;const p=world(e);
    if(tool==='pan'||e.button===1){e.preventDefault();drag={kind:'pan',clientX:e.clientX,clientY:e.clientY,camera:{...camera}};svg.setPointerCapture(e.pointerId);return;}
    if(!preview&&tool==='outline'){if(p.x<0||p.y<0||p.x>floor().width||p.y>floor().height)return toast('Keep outline corners inside the floor dimensions.');if(points.length>=40)return toast('Use up to 40 outline corners.');points.push([snap?Math.round(p.x*2)/2:round(p.x),snap?Math.round(p.y*2)/2:round(p.y)]);renderCanvas();return;}
    if(!preview&&TYPES[tool]){place(tool,p);return;}
    const target=e.target.closest('[data-node]'); selected=target?.dataset.node||null;renderLayers();renderInspector();renderCanvas();
    if(selected&&!preview){drag={kind:e.target.closest('[data-resize]')?'resize':'move',start:p,original:clone(item()),before:clone(project),moved:false};svg.setPointerCapture(e.pointerId);}
  });
  svg.addEventListener('pointermove',e=>{if(!drag)return;if(drag.kind==='pan'){const box=svg.getBoundingClientRect();camera.x=drag.camera.x-(e.clientX-drag.clientX)*camera.w/box.width;camera.y=drag.camera.y-(e.clientY-drag.clientY)*camera.h/box.height;renderCanvas();return;}
    const p=world(e),i=item();if(!i)return;const dx=p.x-drag.start.x,dy=p.y-drag.start.y;if(Math.abs(dx)+Math.abs(dy)<.08&&!drag.moved)return;drag.moved=true;
    if(drag.kind==='move'){const result=positionItem(i,drag.original.x+dx,drag.original.y+dy);drag.reason=result.valid?'':result.reason;}
    else {const step=v=>snap?Math.round(v/gridStep())*gridStep():round(v),candidate={...i,width:Math.max(.5,step(drag.original.width+dx)),height:Math.max(.5,step(drag.original.height+dy))};const error=placementError(candidate,floor());if(!error){i.width=candidate.width;i.height=candidate.height;}drag.reason=error;}renderCanvas();
  });
  const finish=e=>{if(!drag)return;const action=drag;drag=null;guides=[];if(action.reason)toast(action.reason);if(svg.hasPointerCapture(e.pointerId))svg.releasePointerCapture(e.pointerId);if(action.moved){history.push(action.before);save();render();}else if(action.kind!=='pan')renderInspector();};
  svg.addEventListener('pointerup',finish);svg.addEventListener('pointercancel',e=>{if(drag?.before)project=drag.before;drag=null;render();});
  svg.addEventListener('dragover',e=>{if(!preview)e.preventDefault();});svg.addEventListener('drop',e=>{e.preventDefault();const type=e.dataTransfer.getData('warehouse/type');if(!preview&&TYPES[type])place(type,world(e));});
}
function place(type,p) {commit(()=>{const i=createItem(type,floor(),p.x,p.y);const result=positionItem(i,p.x,p.y);if(!result.valid)throw new Error(result.reason);floor().items.push(i);selected=i.id;tool='select';},`${TYPES[type].label} added. Drag it or enter exact dimensions.`);}
function showDialog(title,description,body,wide=false) {dialog.innerHTML=`<header><div><span class="eyebrow">WAREHOUSE STUDIO</span><h2>${title}</h2><p>${description}</p></div>${btn('close-dialog','Close','close','icon-only')}</header>${body}`;dialog.classList.toggle('wide',wide);dialog.showModal();}
function closeDialog(){dialog.close();}
function download(name,content,type) {const url=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function exportFile(format) {const name=project.name.replace(/[^a-z0-9_-]+/gi,'-');if(format==='json')download(`${name}.layout.json`,JSON.stringify(project,null,2),'application/json');else{const f=floor(),b=floorBounds();download(`${name}-${f.name.replace(/[^a-z0-9_-]+/gi,'-')}.svg`,`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x-5} ${b.y-6} ${f.width+10} ${f.height+11}" width="1400" height="${1400*(f.height+11)/(f.width+10)}"><rect x="${b.x-5}" y="${b.y-6}" width="${f.width+10}" height="${f.height+11}" fill="#f2f6fa"/>${scene(false)}</svg>`,'image/svg+xml');}closeDialog();toast(format==='json'?'Layout JSON exported. Import it to continue editing.':'Current floor exported as an SVG drawing.');}
const actions={
  select:()=>{tool='select';points=[];render();},pan:()=>{tool='pan';points=[];render();},'cancel-tool':()=>{tool='select';points=[];render();},
  grid:()=>{commit(()=>{floor().gridSettings={...preferences(),showGrid:!grid};});},snap:()=>{commit(()=>{floor().gridSettings={...preferences(),snap:!snap};});},fit, 'zoom-in':()=>zoom(1/1.2),'zoom-out':()=>zoom(1.2),
  edit:()=>{preview=false;tool='select';render();requestAnimationFrame(fit);},preview:()=>{preview=true;points=[];tool='select';render();requestAnimationFrame(fit);},
  save:async()=>{if(await save())toast('Layout saved. The OMS-WMS warehouse map is up to date.');},
  undo:()=>{project=history.undo(project);save();render();},redo:()=>{project=history.redo(project);save();render();},
  'clear-selection':()=>{selected=null;render();},
  rotate:()=>{if(item()&&!preview)commit(()=>{const i=item(),cx=i.x+i.width/2,cy=i.y+i.height/2;[i.width,i.height]=[i.height,i.width];i.rotation=(i.rotation+90)%360;i.x=cx-i.width/2;i.y=cy-i.height/2;});},
  duplicate:()=>{if(!item()||preview)return;commit(()=>{const original=item(),copy={...clone(original),id:uid()};let n=2;while(floor().items.some(i=>i.code===`${original.code.slice(0,34)}-${n}`))n++;copy.code=`${original.code.slice(0,34)}-${n}`;let found=false;for(let n=1;n<=30&&!found;n++)for(const [dx,dy] of [[n*gridStep(),0],[-n*gridStep(),0],[0,n*gridStep()],[0,-n*gridStep()]]){const candidate={...copy,x:original.x+dx,y:original.y+dy};if(!placementError(candidate,floor())){copy.x=candidate.x;copy.y=candidate.y;found=true;break;}}if(!found)throw new Error('No nearby free space for a duplicate. Move components or extend the floor first.');floor().items.push(copy);selected=copy.id;},'Element duplicated with a new permanent ID.');},
  delete:()=>{if(item()&&!preview)commit(()=>{floor().items=floor().items.filter(i=>i.id!==selected);selected=null;},'Element removed. Use Undo to restore it.');},
  outline:editFloorShape, 'shape-editor':editFloorShape,
  'finish-outline':()=>{if(points.length<3)return;if(!outlineIsSimple(points)||area({outline:points})<1)return toast('Use a closed shape of at least 1 m² with no crossing edges.');commit(()=>{floor().outline=clone(points);points=[];tool='select';},'Custom building outline saved. Review any elements outside it.');},
  'rectangle-outline':()=>{commit(()=>{floor().outline=null;},'Rectangular building outline restored.');closeDialog();},
  fullscreen:async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}catch{toast('Use your browser’s F11 key for full-screen view.');}},
  'close-dialog':closeDialog,
  new:()=>showDialog('Start a new layout','This replaces the draft for '+esc(linkedWarehouse.name)+' in OMS-WMS. Export the current layout first to keep a copy.',`<form id="new-form" class="dialog-form">${field('Warehouse name','name','Untitled warehouse','required maxlength="100"')}<label>Starting point<select name="template"><option value="blank">Empty rectangle</option><option value="standard">Sample distribution warehouse</option><option value="l-shape">L-shaped building</option></select></label><div class="field-grid">${numeric('Building width (m)','width',60,10,500,1)}${numeric('Building depth (m)','height',40,10,500,1)}</div><p class="field-hint">You can draw a custom outline and add more floors after creating the layout.</p><footer>${btn('close-dialog','Cancel',null,'secondary')}<button class="primary" type="submit">Create layout</button></footer></form>`),
  'floor-settings':()=>{if(preview)return;const f=floor();showDialog('Configure floor','Dimensions define the drawing area. Items keep their current positions.',`<form id="floor-form" class="dialog-form">${field('Warehouse name','projectName',project.name,'required maxlength="100"')}${field('Floor name','name',f.name,'required maxlength="100"')}<div class="field-grid">${numeric('Width (m)','width',f.width,.1,100000,.001)}${numeric('Depth (m)','height',f.height,.1,100000,.001)}</div>${f.outline?'<p class="field-hint">A custom outline is active. Clear it before reducing dimensions beyond its corners.</p>':''}<div class="dialog-row">${!f.shape&&f.outline?btn('rectangle-outline','Use rectangular outline','outline','secondary'):''}${project.floors.length>1?btn('delete-floor-confirm','Delete floor','trash','danger'):''}</div><footer>${btn('close-dialog','Cancel',null,'secondary')}<button type="submit" class="primary">Apply floor settings</button></footer></form>`);},
  'add-floor':()=>showDialog('Add a floor','Each floor has its own outline, elements, and location codes.',`<form id="add-floor-form" class="dialog-form">${field('Floor name','name',`Floor ${project.floors.length+1}`,'required maxlength="100"')}<div class="field-grid">${numeric('Width (m)','width',floor().width,10,500,1)}${numeric('Depth (m)','height',floor().height,10,500,1)}</div><footer>${btn('close-dialog','Cancel',null,'secondary')}<button class="primary" type="submit">Add floor</button></footer></form>`),
  'delete-floor-confirm':()=>{closeDialog();showDialog('Delete this floor?',`${floor().name} and its ${floor().items.length} elements will be removed. You can undo this.`,`<div class="dialog-form"><footer>${btn('close-dialog','Keep floor',null,'secondary')}${btn('delete-floor','Delete floor','trash','danger')}</footer></div>`);},
  'delete-floor':()=>{if(project.floors.length>1){commit(()=>{project.floors=project.floors.filter(f=>f.id!==activeFloor);activeFloor=project.floors[0].id;selected=null;});closeDialog();fit();}},
  import:()=>document.querySelector('#import-file').click(),
  export:()=>showDialog('Take your layout with you','Export the entire editable project or a drawing of the current floor.',`<div class="export-options">${btn('export-json','Editable layout · JSON','download','export-option')}${btn('export-svg','Current floor drawing · SVG','outline','export-option')}<p>Layout JSON includes floors, element IDs, dimensions and rack configuration. It does not include bin stock; export bin data separately in OMS-WMS. SVG is a drawing you can print or share.</p></div>`),
  'export-json':()=>exportFile('json'),'export-svg':()=>exportFile('svg'),
  checks:()=>{const list=issues(project);showDialog('Layout checks',`${list.length} items to review across ${project.floors.length} floors.`, `<div class="checks-list">${list.length?list.map(w=>`<button data-issue-floor="${w.floor}" data-issue-item="${w.item}">${ico('alert')}<span>${esc(w.text)}</span>${ico('right')}</button>`).join(''):`<div class="check-success">${ico('circleCheck')}All elements fit inside the floor and satisfy the collision rules.</div>`}<p>These are geometric design checks, not a building or safety certification. Verify aisles, access, clearances and capacity against the physical site.</p></div>`);},
  bins:()=>{const i=item();if(i?.type!=='rack')return;const count=locations(i),rows=[];for(let l=1;l<=i.levels&&rows.length<200;l++)for(let b=1;b<=i.bays&&rows.length<200;b++)for(let n=1;n<=i.bins&&rows.length<200;n++)rows.push(`<tr><td>${esc(i.code)}-L${String(l).padStart(2,'0')}-B${String(b).padStart(2,'0')}-${String(n).padStart(2,'0')}</td><td>${i.capacity}</td></tr>`);showDialog(`${esc(i.code)} · Bin addresses`,`${count} planned bin locations · ${count*i.capacity} pallet capacity.`, `<div class="bin-table"><p>Addresses use rack code, level, bay, and bin. Stock and permanent bin IDs are managed in the OMS-WMS warehouse view.</p><table><thead><tr><th>Location address</th><th>Pallet capacity</th></tr></thead><tbody>${rows.join('')}</tbody></table>${count>200?'<p>Showing the first 200 locations.</p>':''}</div>`);},
  help:()=>showDialog('Make space for your operation','Editing '+esc(linkedWarehouse.name)+'. Save your changes, then review before publishing.',`<div class="help-content"><p><b>Place:</b> choose an element and click the canvas, or drag it from the palette.</p><p><b>Arrange:</b> drag an element; drag its green corner to resize. Use Properties for exact dimensions and rack settings.</p><p><b>Shape:</b> open Floor Shape Editor, paint cells, then measure every edge (two perpendicular edges for rectangles). Click dimension labels to hide them without changing calculations.</p><p><b>Navigate:</b> scroll to zoom, use Pan or the middle mouse button to move across the expanding grid, and Fit to Floor to recenter. Grid settings control display size, snapping and pink Smart Guides.</p><dl><dt>V / H</dt><dd>Select / Pan</dd><dt>R / Delete</dt><dd>Rotate / Delete selection</dd><dt>Arrow keys</dt><dd>Move one grid cell, or 0.1 m in free mode (Shift: ×5)</dd><dt>Ctrl/Cmd + D</dt><dd>Duplicate selection</dd><dt>Ctrl/Cmd + Z</dt><dd>Undo (Shift: Redo)</dd><dt>Ctrl/Cmd + S</dt><dd>Save local draft</dd><dt>Escape</dt><dd>Cancel placement / deselect</dd></dl><p>${serverMode?'Edits save as a shared server draft. Use Review & publish to update the published warehouse plan. A conflict requires exporting your work before reloading.':'Layouts save on this device. Export JSON for backup or transfer.'}</p></div>`),
};
actions['reset-view']=()=>{
  const box=document.querySelector('#stage').getBoundingClientRect(),b=floorBounds();
  const metresPerPixel=gridStep()/preferences().displaySize;
  const w=box.width*metresPerPixel,h=box.height*metresPerPixel;
  camera={x:b.x+(b.width-w)/2,y:b.y+(b.height-h)/2,w,h};
  renderCanvas();
};
actions['grid-settings']=()=>{if(preview)return;const p=preferences();showDialog('Floor Grid Settings','Display size only changes the view. Physical cell size comes from the measured floor edges.',`<form id="grid-settings-form" class="dialog-form"><div class="field-grid">${numeric('Initial rows','rows',p.rows,1,100,1)}${numeric('Initial columns','columns',p.columns,1,100,1)}${numeric('Cell display size (px)','displaySize',p.displaySize,12,80,1)}</div><label class="grid-check"><input name="snap" type="checkbox" ${p.snap?'checked':''}> Snap to Grid</label><label class="grid-check"><input name="showGrid" type="checkbox" ${p.showGrid?'checked':''}> Show grid</label><label class="grid-check"><input name="smartGuides" type="checkbox" ${p.smartGuides?'checked':''}> Smart Guides: edges, centers and equal spacing</label><p class="field-hint">Boundary and type-based collision checks always apply. Rows/columns set the shape editing workspace; they do not resize the saved floor. Increase them in Floor Shape Editor to add cells.</p><footer>${btn('close-dialog','Cancel',null,'secondary')}<button class="primary" type="submit">Apply grid settings</button></footer></form>`);};
root.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;if(b.dataset.action)actions[b.dataset.action]?.();else if(b.dataset.type&&!preview){tool=b.dataset.type;points=[];render();}else if(b.dataset.item){selected=b.dataset.item;tool='select';render();}});
dialog.addEventListener('click',e=>{const b=e.target.closest('button');if(b?.dataset.action)actions[b.dataset.action]?.();if(b?.dataset.issueFloor){activeFloor=b.dataset.issueFloor;selected=b.dataset.issueItem;closeDialog();render();fit();}});
root.addEventListener('dragstart',e=>{const b=e.target.closest('[data-type]');if(b&&!preview)e.dataTransfer.setData('warehouse/type',b.dataset.type);});
root.addEventListener('input',e=>{if(e.target.id==='layer-search'){layerQuery=e.target.value;renderLayers();}});
root.addEventListener('change',e=>{if(e.target.id==='floor-select'){activeFloor=e.target.value;selected=null;points=[];tool='select';layerQuery='';render();fit();}});
root.addEventListener('submit',e=>{if(e.target.id!=='properties-form')return;e.preventDefault();if(preview||!item())return;commit(()=>applyItemFields(item(),floor(),e.target),'Element properties updated.');});
dialog.addEventListener('submit',async e=>{e.preventDefault();const v=Object.fromEntries(new FormData(e.target));if(e.target.id==='grid-settings-form'){if(await commit(()=>{floor().gridSettings={rows:Number(v.rows),columns:Number(v.columns),displaySize:Number(v.displaySize),snap:v.snap==='on',showGrid:v.showGrid==='on',smartGuides:v.smartGuides==='on'};})){closeDialog();actions['reset-view']();}return;}const width=Number(v.width),height=Number(v.height);if(!Number.isFinite(width)||!Number.isFinite(height)||width<.1||height<.1||width>100000||height>100000)return;
  if(e.target.id==='new-form'){commit(()=>{project=createProject(v.template,v.name.trim(),width,height);activeFloor=project.floors[0].id;selected=null;tool='select';points=[];});}
  if(e.target.id==='add-floor-form'){commit(()=>{if(project.floors.length>=20)throw new Error('This editor supports up to 20 floors.');const f=makeFloor(v.name.trim(),width,height);project.floors.push(f);activeFloor=f.id;selected=null;tool='select';points=[];});}
  if(e.target.id==='floor-form'){const f=floor();if(f.shape){if(width!==f.width||height!==f.height){toast('Use Floor Shape Editor to change grid floor dimensions.');return;}if(await commit(()=>{f.name=v.name.trim();project.name=v.projectName.trim();})){closeDialog();}return;}if(f.outline?.some(p=>p[0]>width||p[1]>height))return toast('Clear the custom outline before reducing the floor below its corners.');commit(()=>{const candidate={...f,width,height};for(const i of f.items)if(!containsRect(candidate,i))throw new Error('Move '+i.code+' inside the new floor first.');f.name=v.name.trim();f.width=width;f.height=height;project.name=v.projectName.trim();},'Floor settings updated. Check elements after reducing the dimensions.');}
  closeDialog();render();fit();
});
let pendingImport;
document.querySelector('#import-file').addEventListener('change',async e=>{const file=e.target.files[0];e.target.value='';if(!file)return;const version=workspaceVersion;try{if(file.size>3*1024*1024)throw new Error('Choose a layout file smaller than 3 MB.');const imported=validateProject(JSON.parse(await file.text()));if(version!==workspaceVersion)return;pendingImport=imported;showDialog('Import this layout?',`“${esc(pendingImport.name)}” contains ${pendingImport.floors.length} floors. It will replace the ${esc(linkedWarehouse.name)} layout in OMS-WMS. Export the current layout first if needed.`,`<div class="dialog-form"><footer>${btn('close-dialog','Cancel',null,'secondary')}${btn('confirm-import','Import layout','upload','primary')}</footer></div>`);}catch(error){toast(`Import failed: ${error.message}`);}});
actions['confirm-import']=()=>{if(!pendingImport)return;commit(()=>{project=pendingImport;activeFloor=project.floors[0].id;selected=null;points=[];tool='select';});pendingImport=null;closeDialog();fit();toast('Layout imported. Permanent location IDs preserved.');};
async function openWorkspace(user) {
  const version=++workspaceVersion;
  const firstOpen=version===1;
  const restoreAvatarFocus=avatarHost.contains(document.activeElement);
  for(const open of document.querySelectorAll('dialog.floor-shape-dialog[open],#dialog[open]'))open.close();
  dialog.replaceChildren();
  clearTimeout(toastTimer);
  document.querySelector('#toast').replaceChildren();
  document.querySelector('#toast').classList.remove('visible');
  root.inert=true;
  root.textContent='Loading warehouse…';
  project=null;revision=null;pendingImport=null;drag=null;selected=null;points=[];guides=[];
  tool='select';preview=false;layerQuery='';dirty=false;syncError='';
  history.undoStack=[];history.redoStack=[];
  try {
    const loaded=await loadLayout(warehouseId,user?.id ?? null);
    if(version!==workspaceVersion)return;
    project=loaded.project;revision=loaded.raw;savedLabel=serverMode?'Server draft · not published':'Linked to OMS-WMS';
  } catch(error) {
    if(version!==workspaceVersion)return;
    if(serverMode){root.textContent='Unable to load draft. '+error.message;return;}
    project=defaultLayout(warehouseId);revision=error.raw ?? null;savedLabel='Not synced';
    syncError=error.message;
  }
  activeFloor=(firstOpen && project.floors.find(f=>f.id===params.get('floor'))?.id)||project.floors[0].id;
  root.inert=false;render();fit();
  if(restoreAvatarFocus)avatarHost.querySelector('.auth-avatar').focus({preventScroll:true});
}
actions['reload-layout']=async()=>{await pendingWrites;await openWorkspace(store.currentUser);if(!syncError)toast('Latest warehouse layout loaded.');};
document.addEventListener('keydown',e=>{
  if(!project||root.inert||dialog.open||document.querySelector('dialog[open]')||avatarHost.contains(e.target))return;const editing=e.target.matches('input,textarea,select');
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();actions.save();return;}if(editing)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'&&!preview){e.preventDefault();actions[e.shiftKey?'redo':'undo']();return;}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='d'&&!preview){e.preventDefault();actions.duplicate();return;}
  if(e.key==='Escape'){points=[];tool='select';selected=null;render();return;}if(e.key.toLowerCase()==='h'){actions.pan();return;}
  if(e.key.toLowerCase()==='v'){actions.select();return;}if(preview)return;
  if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();actions.delete();}if(e.key.toLowerCase()==='r')actions.rotate();
  if(e.key.startsWith('Arrow')&&item()){e.preventDefault();const n=(snap?gridStep():.1)*(e.shiftKey?5:1);commit(()=>{const result=positionItem(item(),item().x+(e.key==='ArrowRight'?n:e.key==='ArrowLeft'?-n:0),item().y+(e.key==='ArrowDown'?n:e.key==='ArrowUp'?-n:0));if(!result.valid)throw new Error(result.reason);});}
});
window.addEventListener('resize',()=>{const stage=document.querySelector('#stage');if(!stage)return;const box=stage.getBoundingClientRect(),h=camera.w*box.height/Math.max(1,box.width);camera.y+=(camera.h-h)/2;camera.h=h;renderCanvas();});
window.addEventListener('pageshow',event=>{if(event.persisted)store.refresh().catch(error=>toast(error.message));});
mountAuthUI({avatarHost,store,transferWarehouseName:()=>linkedWarehouse.name});
store.subscribe(openWorkspace);
try { await store.initialize(); }
catch(error) { root.textContent='Unable to open the warehouse. '+error.message; }

if(serverMode) {
  window.addEventListener('beforeunload', e=>{if(dirty){e.preventDefault();e.returnValue='';}});
  root.addEventListener('click', async e=>{
    const link=e.target.closest('a');if(!link)return;
    e.preventDefault();await pendingWrites;
    if(dirty){toast('Your draft has unsaved changes. Export your work or resolve the save error before leaving.');return;}
    location.assign(link.href);
  });
}
