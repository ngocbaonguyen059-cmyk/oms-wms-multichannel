import { shapeBounds } from '../warehouse-editor/floor-grid.js';
import { loadWarehouseLayout, defaultLayout } from '../warehouse-editor/repository.js';
import { getWarehouseStorage } from '../warehouse-editor/auth-service.js';
import { renderFloorScene, selectionRing } from '../warehouse-editor/render.js';
import { area, round, esc } from '../warehouse-editor/model.js';
import { BIN_STATES, loadBinRegister, saveBin, assignRack, locationRows, filterBins, occupancy, binRectangle } from './bin-store.js';
import { icon } from './icons.js';

const fallbacks = new Map(), floorSelection = new Map(), drafts = new Map(), assignments = new Map();
const filters = { zoneId: 'all', status: 'all', level: 1, query: '' };
let selectedId = null, selectedBin = null, context = null, contextKey = '';
let mapOwner;
export function switchMapOwner(userId) {
  if (mapOwner === userId) return;
  // A copied layout can have identical floor, rack and bin IDs across accounts.
  // Clear cached form values as well as the previous drawing and selection.
  if (mapOwner !== undefined) floorSelection.clear();
  fallbacks.clear();
  drafts.clear();
  assignments.clear();
  Object.assign(filters, {zoneId:'all', status:'all', level:1, query:''});
  selectedId = null;
  selectedBin = null;
  context = null;
  contextKey = '';
  mapOwner = userId;
}
const pct = value => value === null ? '—' : `${value}%`;
const statusPill = status => `<span class="bin-status status-${status}">${BIN_STATES[status].short} · ${BIN_STATES[status].label}</span>`;
const options = (values, selected) => values.map(([value,label]) => `<option value="${esc(value)}" ${String(value)===String(selected)?'selected':''}>${esc(label)}</option>`).join('');
export function selectLayoutFloor(warehouse, id) { floorSelection.set(warehouse,id); selectedId=null; selectedBin=null; }
export function selectLayoutItem(id) { selectedId=id; selectedBin=null; }
function chooseBin(id) {
  const row=context?.rows.find(p=>p.id===id&&p.active); if(!row)return;
  selectedBin=id;selectedId=row.drawingId;filters.level=row.levelNumber;
}
function draftFor(row) {
  if(!drafts.has(row.id)) drafts.set(row.id,{ status:row.status,sku:row.sku,quantity:row.quantity,receivedAt:row.receivedAt,notes:row.notes,revision:row.revision,dirty:false });
  return drafts.get(row.id);
}
function rackAssignment(data,rack) {
  if(!assignments.has(rack.id)) {
    const aisle=data.aisles.find(a=>a.id===rack.aisleId);
    assignments.set(rack.id,{zoneId:aisle.zoneId,aisleCode:aisle.code,revision:rack.revision,dirty:false});
  }
  return assignments.get(rack.id);
}
export function layoutInput(target) {
  if(target.id==='bin-search'){filters.query=target.value;selectedBin=null;return true;}
  if(target.form?.id==='bin-form') {
    const draft=drafts.get(target.form.dataset.positionId);if(draft){draft[target.name]=target.value;draft.dirty=true;}
    const label=document.querySelector('#bin-edit-status');if(label)label.textContent='Unsaved changes';
  }
  if(target.form?.id==='rack-assignment-form') {
    const draft=assignments.get(target.form.dataset.rackId);if(draft){draft[target.name]=target.value;draft.dirty=true;}
  }
  return false;
}
export function layoutChange(target) {
  if(target.id==='bin-zone-filter'){filters.zoneId=target.value;selectedId=null;selectedBin=null;return true;}
  if(target.id==='bin-status-filter'){filters.status=target.value;selectedBin=null;return true;}
  if(target.id==='bin-level-filter'){filters.level=Number(target.value);selectedBin=null;return true;}
  layoutInput(target);return false;
}
export function layoutClick(target) {
  const bin=target.closest('[data-bin-id]');if(bin){chooseBin(bin.dataset.binId);return true;}
  const level=target.closest('[data-bin-level]');if(level){filters.level=Number(level.dataset.binLevel);selectedBin=null;return true;}
  const zone=target.closest('[data-occupancy-zone]');if(zone){filters.zoneId=zone.dataset.occupancyZone;selectedId=null;selectedBin=null;return true;}
  const action=target.closest('[data-bin-action]')?.dataset.binAction;
  if(action==='reload-bin'){drafts.delete(selectedBin);return true;}
  if(action==='reload-assignment'){if(context?.rack)assignments.delete(context.rack.id);return true;}
  if(action==='clear-filters'){Object.assign(filters,{zoneId:'all',status:'all',level:1,query:''});selectedBin=null;return true;}
  if(action==='export') {
    if (!context?.data) return true;
    try { getWarehouseStorage(context.userId); } catch { return true; }
    const blob=new Blob([JSON.stringify(context.data,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),link=document.createElement('a');
    link.href=url;link.download=`${context.warehouse.code}-bin-register.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);return true;
  }
  return false;
}
export function submitLayoutForm(form,values) {
  if(!['bin-form','rack-assignment-form'].includes(form.id))return false;
  if(!context?.data)throw new Error('Saved bin data is unavailable.');
  const storage=getWarehouseStorage(context.userId);
  const project=loadWarehouseLayout(storage,context.warehouse.id).project;
  if(form.id==='bin-form') {
    const id=form.dataset.positionId,draft=drafts.get(id);
    saveBin(storage,context.warehouse.id,project,id,values,draft.revision);drafts.delete(id);
  } else {
    const id=form.dataset.rackId,draft=assignments.get(id);
    assignRack(storage,context.warehouse.id,project,id,values.zoneId,values.aisleCode,draft.revision);assignments.delete(id);
  }
  return true;
}
function binForm(row) {
  const d=draftFor(row),stale=d.revision!==row.revision;
  return `<div class="bin-detail-heading"><span class="eyebrow">POSITION DETAILS</span>${statusPill(row.status)}<h2>${esc(row.shortAddress)}</h2><p class="bin-path">${esc(row.zoneCode)} → Aisle ${esc(row.aisleCode)} → ${esc(row.rackCode)} → Level ${row.levelNumber}</p></div>
  <form id="bin-form" data-position-id="${row.id}" class="bin-form">
    <div class="form-error" role="alert"></div>${stale?'<p class="bin-warning">This bin has newer saved details. Your draft is preserved. Reload before saving.</p>':''}
    <label>Status<select id="bin-status" name="status">${options(Object.entries(BIN_STATES).map(([key,value])=>[key,value.label]),d.status)}</select></label>
    <label>SKU<input id="bin-sku" name="sku" maxlength="100" value="${esc(d.sku)}" placeholder="e.g. ELEC-001"></label>
    <div class="bin-fields"><label>Quantity · units<input id="bin-quantity" name="quantity" type="number" min="0" max="1000000000" step="1" required value="${esc(d.quantity)}"></label><label>Received date<input id="bin-received" name="receivedAt" type="date" value="${esc(d.receivedAt)}"></label></div>
    <label>Notes / reservation / block reason<textarea id="bin-notes" name="notes" maxlength="1000" rows="3" placeholder="Order reference, stock count or repair notes…">${esc(d.notes)}</textarea></label>
    <p class="bin-form-hint">Partial / Full describe space use, set manually. Reserved and Blocked are excluded from empty space. Quantity is in units, not pallet capacity.</p>
    <div id="bin-edit-status" class="bin-edit-status" role="status">${d.dirty?'Unsaved changes':row.updatedAt?'Saved locally · '+esc(new Date(row.updatedAt).toLocaleString()):'New bin · verify physical stock'}</div>
    <button class="button primary full" type="submit" ${stale?'disabled':''}>${icon('check')}Save bin details</button>
    <button class="button secondary full" type="button" data-bin-action="reload-bin">Reload saved details</button>
  </form><details id="bin-identity" class="bin-identity"><summary>Permanent position ID</summary><code>${esc(row.id)}</code><p>Unchanged when the rack moves, rotates or is renamed.</p></details>`;
}
function assignmentForm(data,rack,floor) {
  const d=rackAssignment(data,rack),stale=d.revision!==rack.revision;
  return `<details id="rack-assignment" class="rack-assignment"><summary>Zone & aisle assignment</summary><p>Address hierarchy is independent of the drawing. Moving this rack does not reassign its stock.</p><form id="rack-assignment-form" class="bin-form" data-rack-id="${rack.id}"><div class="form-error" role="alert"></div>${stale?'<p class="bin-warning">Assignment changed in another tab. Reload it first.</p>':''}<label>Zone<select id="rack-zone" name="zoneId">${options(data.zones.filter(z=>z.active&&z.floorId===floor.id).map(z=>[z.id,`${z.code} · ${z.name}`]),d.zoneId)}</select></label><label>Aisle code<input id="rack-aisle" name="aisleCode" value="${esc(d.aisleCode)}" pattern="[A-Za-z0-9-]{1,20}" maxlength="20" required></label><p class="bin-form-hint">Logical aisle within this zone; separate from the walkway drawing.</p><button class="button secondary full" type="submit" ${stale?'disabled':''}>Save assignment</button><button type="button" class="text-button" data-bin-action="reload-assignment">Reload saved assignment</button></form></details>`;
}
function rackGrid(item,rows,matches) {
  const onLevel=rows.filter(p=>p.drawingId===item.id&&p.levelNumber===filters.level&&p.active),visible=onLevel.filter(p=>matches.has(p.id));
  return `<section class="rack-bin-panel" aria-label="Rack bin grid"><div class="card-heading"><div><h2>${esc(item.code)} · Individual bins</h2><p>${esc(item.name)} · Level ${filters.level} · ${visible.length} matching bins</p></div><span class="subtle-pill">${item.levels} levels</span></div><div class="rack-levels" aria-label="Choose rack level">${Array.from({length:item.levels},(_,i)=>`<button id="rack-level-${i+1}" type="button" data-bin-level="${i+1}" aria-pressed="${filters.level===i+1}">L${i+1}</button>`).join('')}</div>${visible.length?`<div class="rack-bin-grid">${visible.map(p=>`<button type="button" id="bin-cell-${p.id}" class="bin-tile status-${p.status} ${selectedBin===p.id?'selected':''}" data-bin-id="${p.id}" aria-label="${esc(p.address)} · ${BIN_STATES[p.status].label}"><strong>B${p.bay} · P${p.slot}</strong><span>${BIN_STATES[p.status].label}</span><small>${esc(p.sku||'No SKU')} ${p.quantity?`· ${p.quantity} units`:''}</small></button>`).join('')}</div>`:`<p class="bin-empty">${onLevel.length?'No bins match the current filters.':'This rack has no bins on this level. Choose a rack level above.'}</p>`}</section>`;
}
function zoneStatistics(data,rows,floor) {
  const all=filterBins(rows,{floorId:floor.id}),zones=data.zones.filter(z=>z.active&&z.floorId===floor.id);
  return `<section class="zone-occupancy card"><div class="card-heading"><div><h2>Space by zone</h2><p>${esc(floor.name)} · All rack levels · Counts include all statuses</p></div><span class="subtle-pill">Manual bin records</span></div><div class="table-scroll"><table><thead><tr><th>Zone</th><th>Empty bins</th><th>Partial</th><th>Full</th><th>Reserved</th><th>Blocked</th><th>Completely empty racks</th></tr></thead><tbody>${zones.map(z=>{const s=occupancy(all.filter(p=>p.zoneId===z.id));return `<tr class="${filters.zoneId===z.id?'active-zone':''}"><td><button class="text-button" data-occupancy-zone="${z.id}">${esc(z.code)}</button><small>${esc(z.name)}${!z.drawn&&z.drawingId?' · Not on drawing':''}</small></td><td><strong>${pct(s.emptyPercent)}</strong><small>${s.empty} / ${s.total} bins</small></td><td>${s.partial}</td><td>${s.full}</td><td>${s.reserved}</td><td>${s.blocked}</td><td><strong>${pct(s.emptyRackPercent)}</strong><small>${s.emptyRacks} / ${s.racks} racks</small></td></tr>`;}).join('')}</tbody></table></div><p class="bin-stat-note">Empty % = empty bins ÷ all configured bins. A rack is completely empty only when every bin on every level is Empty. Reserved and Blocked remain in the denominator.</p></section>`;
}
export function warehouseLayoutSection(warehouse) {
  let project,storage,data=null,warning='';
  try {
    storage=getWarehouseStorage();
    switchMapOwner(storage.userId);
    ({project}=loadWarehouseLayout(storage,warehouse.id));
  } catch {
    if (!storage) switchMapOwner('unavailable');
    warning='Saved layout unavailable. This sample is not your saved plan. Open the editor to recover or import a layout.';
    if(!fallbacks.has(warehouse.id))fallbacks.set(warehouse.id,defaultLayout(warehouse.id));
    project=fallbacks.get(warehouse.id);
  }
  const floor=project.floors.find(f=>f.id===floorSelection.get(warehouse.id))||project.floors[0];floorSelection.set(warehouse.id,floor.id);
  if(contextKey!==`${warehouse.id}:${floor.id}`){Object.assign(filters,{zoneId:'all',status:'all',level:1,query:''});selectedId=null;selectedBin=null;contextKey=`${warehouse.id}:${floor.id}`;}
  if(!warning)try{({data}=loadBinRegister(storage,warehouse.id,project));}catch(error){warning=`Bin data unavailable: ${error.message} Existing saved data has not been replaced.`;}
  const rows=data?locationRows(data):[],racks=floor.items.filter(i=>i.type==='rack'),zones=data?.zones.filter(z=>z.active&&z.floorId===floor.id)||[];
  if(filters.zoneId!=='all'&&!zones.some(z=>z.id===filters.zoneId))filters.zoneId='all';
  const maxLevel=Math.max(1,...racks.map(r=>r.levels));if(filters.level>maxLevel)filters.level=1;
  const selected=floor.items.find(i=>i.id===selectedId),bin=rows.find(p=>p.id===selectedBin&&p.active&&p.floorId===floor.id),rack=data?.racks.find(r=>r.drawingId===selected?.id&&r.active);
  const matching=filterBins(rows,{...filters,floorId:floor.id}),matches=new Set(matching.map(p=>p.id));
  const stats=occupancy(filterBins(rows,{floorId:floor.id,zoneId:filters.zoneId}));context={warehouse,project,floor,data,rows,rack,userId:storage?.userId};
  for(const row of rows)if(drafts.has(row.id)&&!drafts.get(row.id).dirty)drafts.delete(row.id);
  if(rack&&assignments.has(rack.id)&&!assignments.get(rack.id).dirty)assignments.delete(rack.id);
  const byRack=new Map();for(const row of rows.filter(p=>p.active&&p.floorId===floor.id&&p.levelNumber===filters.level)){if(!byRack.has(row.drawingId))byRack.set(row.drawingId,[]);byRack.get(row.drawingId).push(row);}
  const overlay=item=>{
    const positions=byRack.get(item.id)||[];
    return `<g data-layout-item="${item.id}" role="button" tabindex="0" aria-label="Inspect ${esc(item.code)}"><text x="${item.width/2}" y="-.35" text-anchor="middle" font-size=".58" font-weight="700" fill="#18364c">${esc(item.code)} · L${filters.level}</text></g>${positions.map(p=>{
      const rect=binRectangle(item,p),state=BIN_STATES[p.status],hit=matches.has(p.id),label=`${p.address} · ${state.label}${p.sku?' · '+p.sku:''} · ${p.quantity} units`;
      const fs=Math.max(.15,Math.min(.65,rect.width*.35,rect.height*.55));
      return `<g ${hit?`data-bin-id="${p.id}" id="map-bin-${p.id}" role="button" tabindex="0" aria-label="${esc(label)}"`:'aria-hidden="true"'} class="map-bin ${selectedBin===p.id?'bin-selected':''}" style="opacity:${hit?1:.12};pointer-events:${hit?'auto':'none'}"><title>${esc(label)}</title><rect x="${rect.x+.035}" y="${rect.y+.035}" width="${Math.max(.02,rect.width-.07)}" height="${Math.max(.02,rect.height-.07)}" rx=".08" fill="${state.fill}" stroke="#61788b" stroke-width=".7" vector-effect="non-scaling-stroke"/><text x="${rect.x+rect.width/2}" y="${rect.y+rect.height/2}" dominant-baseline="central" text-anchor="middle" fill="${state.color}" font-size="${fs}" font-weight="700" pointer-events="none">${state.short}</text>${selectionRing(rect.x+.035,rect.y+.035,Math.max(.02,rect.width-.07),Math.max(.02,rect.height-.07),selectedBin===p.id)}</g>`;
    }).join('')}${!positions.length?`<text x="${item.width/2}" y="${item.height/2}" text-anchor="middle" fill="#415a6c" font-size=".5">No level ${filters.level}</text>`:''}`;
  };
  const floorBounds=floor.shape?shapeBounds(floor.shape):{x:0,y:0,width:floor.width,height:floor.height};
  const editorUrl=`/warehouse-editor/index.html?warehouse=${warehouse.id}&floor=${encodeURIComponent(floor.id)}`;
  const summary=`<div class="zone-icon">${icon(selected?.type==='rack'?'inventory':'layers')}</div><span class="eyebrow">${selected?'SELECTED ELEMENT':'FLOOR SUMMARY'}</span><h2>${esc(selected?.code||floor.name)}</h2><p>${esc(selected?.name||'Click an individual bin on the map. Or select a rack label to open its larger bin grid.')}</p><dl><div><dt>Dimensions</dt><dd>${selected?`${selected.width} × ${selected.height}`:`${floor.width} × ${floor.height}`} m</dd></div><div><dt>Floor area</dt><dd>${round(area(floor))} m²</dd></div><div><dt>Racks on floor</dt><dd>${racks.length}</dd></div><div><dt>Bins on floor</dt><dd>${filterBins(rows,{floorId:floor.id}).length}</dd></div></dl>${selected?.notes?`<p class="layout-notes">${esc(selected.notes)}</p>`:''}`;
  return `<section class="warehouse-layout linked-layout"><div class="layout-main"><div class="card"><div class="card-heading"><div><h2>${esc(warehouse.name)} · Warehouse floor</h2><p>${esc(project.name)}</p></div><span class="subtle-pill">${warehouse.code}</span></div>${warning?`<p class="layout-warning" role="status">${esc(warning)}</p>`:''}
    <div class="layout-view-toolbar"><label class="select-wrap">${icon('layers')}<span>Floor</span><select id="layout-floor-select" aria-label="Warehouse layout floor">${options(project.floors.map(f=>[f.id,f.name]),floor.id)}</select>${icon('chevron')}</label><span>${round(area(floor))} m² · ${floor.items.length} elements</span></div>
    ${data?`<div class="bin-filters"><label>Zone<select id="bin-zone-filter">${options([['all','All zones on this floor'],...zones.map(z=>[z.id,`${z.code} · ${z.name}`])],filters.zoneId)}</select></label><label>Bin status<select id="bin-status-filter">${options([['all','All statuses'],...Object.entries(BIN_STATES).map(([key,value])=>[key,value.label])],filters.status)}</select></label><label>Map rack level<select id="bin-level-filter">${options(Array.from({length:maxLevel},(_,i)=>[i+1,`Level ${i+1}`]),filters.level)}</select></label><label class="bin-search">Search bins on this map level<input type="search" id="bin-search" placeholder="Bin address or SKU…" value="${esc(filters.query)}"></label></div><div class="bin-result-line"><span><b>${matching.length}</b> matching bins · Level ${filters.level}</span><button class="text-button" data-bin-action="clear-filters">Reset filters</button></div>`:''}
    <div class="linked-map"><svg viewBox="${floorBounds.x-5} ${floorBounds.y-5} ${floorBounds.width+10} ${floorBounds.height+10}" role="group" aria-label="${esc(warehouse.name)} warehouse layout — ${esc(floor.name)}">${renderFloorScene(floor,{selectedId:selectedBin?null:selected?.id,dashboard:true,rackContent:data?overlay:null})}</svg></div>
    <div class="bin-legend">${Object.keys(BIN_STATES).map(statusPill).join('')}</div><p class="bin-map-note">${data?'Each small cell is one bin on the selected rack level. Click a cell to inspect stock.':'Bin editing is disabled until saved data is available.'}</p>
    <div class="layout-editor-bar"><div><strong>Linked to layout editor</strong><small>Saved layout changes appear here automatically.</small></div><a class="button primary" href="${editorUrl}">${icon('settings')}Layout editor${icon('arrow')}</a></div>
    ${selected?.type==='rack'&&data?rackGrid(selected,rows,matches):''}</div>
    ${data?`<div class="bin-summary-strip"><div><small>Empty bins · all levels</small><strong>${pct(stats.emptyPercent)}</strong><span>${stats.empty} / ${stats.total} bins${filters.zoneId!=='all'?' · selected zone':' · this floor'}</span></div><div><small>Completely empty racks</small><strong>${pct(stats.emptyRackPercent)}</strong><span>${stats.emptyRacks} / ${stats.racks} racks · all levels</span></div><div><small>Unavailable for new stock</small><strong>${stats.reserved+stats.blocked}</strong><span>${stats.reserved} reserved · ${stats.blocked} blocked</span></div></div>`:''}</div>
    <aside class="card layout-details bin-inspector">${bin?binForm(bin):summary}${rack?assignmentForm(data,rack,floor):''}<div class="layout-design-note">Manual records saved in this browser. New bins start Empty until checked. Staff updates are not connected.</div>${data?`<button type="button" class="text-button bin-backup" data-bin-action="export">${icon('download')}Export bin data</button><p class="bin-form-hint">${rows.filter(p=>!p.active).length} archived bin records retained. Restore the original rack configuration to bring those positions back. Export includes archived records.</p>`:''}</aside>
  </section>${data?zoneStatistics(data,rows,floor):''}`;
}
