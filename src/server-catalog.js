import { esc, validateProject } from '../warehouse-editor/model.js';
import { renderFloorScene } from '../warehouse-editor/render.js';
import { shapeBounds } from '../warehouse-editor/floor-grid.js';
import { watchWarehouse } from './live-events.js';
import { renderLiveFloor, renderLiveBin } from './server-live-map.js';

// Dashboard refreshes rebuild this component periodically; keep the selected
// tabs for the lifetime of the page, independently for each warehouse.
const catalogKinds = new Map();
const warehouseTabs = new Map();
const liveModes = new Map();
const STORAGE_GROUPS = [
  ['general', 'General'],
  ['electronics', 'Electronics'],
  ['food_beverage', 'Food & Beverage'],
  ['home_apparel', 'Home & Apparel'],
  ['medical_hygiene', 'Medical & Hygiene'],
  ['chemical', 'Chemicals'],
];
const STORAGE_GROUP_MAP = new Map(STORAGE_GROUPS);

export async function mountCatalog(host, account, warehouse) {
  const base = `warehouses/${encodeURIComponent(warehouse.id)}/`;
  const manager = warehouse.role === 'manager';
  let state, live, liveLevel=1, selectedBinId=null, stopEvents, kind = catalogKinds.get(warehouse.id) || 'skus';
  let pane = warehouseTabs.get(warehouse.id) || 'map';
  let liveMode = liveModes.get(warehouse.id) || 'abc';
  host.innerHTML = `<section class="card">
    <div class="subtab-bar">
      <div class="tabs" role="tablist">
        <button role="tab" type="button" data-wh-pane="map" aria-selected="${pane === 'map'}" class="${pane === 'map' ? 'selected' : ''}">Live map</button>
        <button role="tab" type="button" data-wh-pane="catalog" aria-selected="${pane === 'catalog'}" class="${pane === 'catalog' ? 'selected' : ''}">Catalog</button>
      </div>
      <div class="inventory-actions subtab-actions" data-map-actions ${pane === 'map' ? '' : 'hidden'}>${manager ? `<a class="button primary small" href="/warehouse-editor/index.html?warehouse=${encodeURIComponent(warehouse.id)}&edit=1">Edit draft</a><button class="button secondary small" data-publish>Publish</button><button class="button secondary small" data-history>Versions</button><label class="button secondary small">Import JSON<input type="file" accept=".json" data-import hidden></label>` : ''}<button class="button secondary small" data-export>Export JSON</button><button class="button secondary small" data-reload>Reload</button></div>
    </div>
    <div data-pane="map" class="wh-pane" ${pane === 'map' ? '' : 'hidden'}>
      <div data-plan></div>
      <div data-live-detail></div>
      <details data-draft-preview><summary>Draft preview</summary><div data-draft-plan></div></details>
      <div data-history-list></div>
      <p data-layout-status role="status" class="muted"></p>
    </div>
    <div data-pane="catalog" class="wh-pane" ${pane === 'catalog' ? '' : 'hidden'}>
      <div class="catalog-head"><div class="catalog-pills"><button class="button secondary small" data-kind="skus">SKUs</button><button class="button secondary small" data-kind="units">Units</button><button class="button secondary small" data-kind="bins">Bins</button><span class="bin-convention-trigger" data-bin-convention-trigger hidden><button class="bin-help-button" type="button" data-bin-convention aria-expanded="false" aria-controls="bin-convention-panel" aria-label="Show bins convention">?</button><small>Bin format</small></span></div></div>
      <aside id="bin-convention-panel" class="bin-convention-panel" data-bin-convention-panel hidden><div><h3>Bin code format</h3><button type="button" class="bin-help-close" data-bin-convention-close aria-label="Close bins convention">×</button></div><p>Format: <code>GF-ZA-A01-R01-L01-P01</code></p><ul><li><strong>GF / MZ</strong> = Ground / Mezzanine</li><li><strong>ZA / ZB</strong> = Zone</li><li><strong>A01</strong> = Aisle</li><li><strong>R01</strong> = Rack</li><li><strong>L01</strong> = Level</li><li><strong>P01</strong> = Position</li></ul></aside>
      <div data-catalog></div>
      <p data-error role="status" class="muted"></p>
    </div>
  </section>`;
  const status = host.querySelector('[data-layout-status]');
  const errorBox = host.querySelector('[data-error]');
  const report = error => { if(host.isConnected) status.textContent = error.message; };
  const paintLive = () => {
    const target=host.querySelector('[data-plan]');
    target.innerHTML=state?.published?renderLiveFloor(state.published,live?.bins||[],liveLevel,{mode:liveMode,abcSummary:live?.abcSummary,canOptimize:manager,selectedBinId}):`<p class="muted">Publish a floor layout to view live bins.</p>`;
    const selected=(live?.bins||[]).find(bin=>bin.id===selectedBinId);
    host.querySelector('[data-live-detail]').innerHTML=renderLiveBin(selected,{canOptimize:manager});
    const connection=host.querySelector('[data-live-status]');
    if(connection)connection.textContent='● Live · '+new Date(live?.at||Date.now()).toLocaleTimeString();
  };
  async function refreshLive() {
    const next=await account.request(base+'live-floor');if(!host.isConnected)return;
    live=next;liveLevel=Math.min(liveLevel,Math.max(1,...next.bins.map(bin=>bin.level)));
    if(state?.published&&JSON.stringify(state.published)!==JSON.stringify(next.published))state={...state,published:next.published};
    paintLive();
  }
  const startEvents=after=>{
    if(stopEvents||!host.isConnected)return;
    stopEvents=watchWarehouse({warehouseId:warehouse.id,userId:account.currentUser?.id,after,
      onChange:()=>refreshLive().catch(report),
      onStatus:value=>{const node=host.querySelector('[data-live-status]');if(node)node.textContent=value==='connected'?'● Connected':'● Reconnecting…';},
      onAccessLost:()=>{stopEvents?.();stopEvents=null;account.refresh().catch(report);}});
  };
  const onKey=e=>{
    if(e.key==='Escape'&&selectedBinId!==null){selectedBinId=null;paintLive();}
  };
  document.addEventListener('keydown',onKey);
  const observer=new MutationObserver(()=>{if(!host.isConnected){stopEvents?.();document.removeEventListener('keydown',onKey);observer.disconnect();}});observer.observe(document.body,{childList:true,subtree:true});
  const download = (project, name) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(project,null,2)], {type:'application/json'}));
    const a = document.createElement('a'); a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  async function plan() {
    const [next,floor] = await Promise.all([account.request(base+'layout'),account.request(base+'live-floor')]);
    if(!host.isConnected)return;
    state=next;live=floor;startEvents(floor.cursor);
    paintLive();
    const draw = raw => {
      const project=validateProject(raw);
      return project.floors.map(f=>{
        const b=f.shape?shapeBounds(f.shape):{x:0,y:0,width:f.width,height:f.height};
        return `<h3>${esc(f.name)}</h3><svg style="width:100%;max-height:420px" viewBox="${b.x-4} ${b.y-4} ${b.width+8} ${b.height+8}" aria-label="Published warehouse floor">${renderFloorScene(f,{interactive:false})}</svg>`;
      }).join('');
    };
    host.querySelector('[data-draft-preview]').hidden=!manager;
    host.querySelector('[data-draft-plan]').innerHTML=state.draft?draw(state.draft):'<p class="muted">No saved draft.</p>';
    const publish=host.querySelector('[data-publish]');if(publish)publish.disabled=!state.draft;
  }
  async function catalog() {
    const selected=kind;
    const [result, units, layout] = await Promise.all([account.request(base+kind), account.request(base+'units'), account.request(base+'layout')]);
    const racks=(layout.published?.floors || []).flatMap(f=>f.items.filter(i=>i.type==='rack').map(i=>({...i,floorName:f.name})));
    const rackSelect='<label>Published rack<select name="rack" required><option value="">'+(racks.length?'Select rack':'No published racks')+'</option>'+racks.map(r=>`<option value="${esc(r.id)}">${esc(r.floorName)} · ${esc(r.code)} (${r.levels} levels, ${r.bays*r.bins} positions)</option>`).join('')+'</select></label>'; 
    if(!host.isConnected || selected!==kind)return;
    const input=(name,label,type='text')=>`<label>${label}<input name="${name}" type="${type}" ${type==='number'?'min="1" value="1"':'maxlength="80"'} required></label>`;
    const convention=host.querySelector('[data-bin-convention-trigger]');
    if(convention)convention.hidden=kind!=='bins';
    host.querySelectorAll('[data-kind]').forEach(btn=>btn.classList.toggle('active-pill',btn.dataset.kind===kind));
    const rackNotice=kind==='bins'&&!racks.length?'<p class="catalog-notice" role="status">Publish a layout with racks first to create bins.</p>':'';
    const singular=kind==='skus'?'SKU':kind==='bins'?'bin':'unit';
    const sgOptions=(includeInherit=false,selectedVal='')=>(includeInherit?`<option value="" ${selectedVal===''?'selected':''}>Inherit from zone</option>`:'')+STORAGE_GROUPS.map(([val,lbl])=>`<option value="${val}" ${selectedVal===val?'selected':''}>${lbl}</option>`).join('');
    const sgCreateField=kind==='skus'?`<label>Storage group<select name="storageGroup">${sgOptions(false,'general')}</select></label>`:(kind==='bins'?`<label>Storage group<select name="storageGroup">${sgOptions(true,'')}</select></label>`:'');
    const createBlock=manager?`<details class="compact-create"><summary>+ Add ${singular}</summary><form data-create class="catalog-form">${input('code','Code')}${kind==='bins'?input('zone','Zone')+input('aisle','Aisle')+rackSelect+input('level','Level','number')+input('position','Position','number')+'<label>Status<select name="status"><option>available</option><option>occupied</option><option>partial</option><option>reserved</option><option>blocked</option></select></label>':input('name','Name')}${kind==='skus'?`<label>Unit<select name="unit" required><option value="">Select unit</option>${units.items.map(u=>`<option value="${u.id}">${esc(u.code)} — ${esc(u.name)}</option>`).join('')}</select></label>`:''}${sgCreateField}<button class="button primary small" type="submit" ${kind==='bins'&&!racks.length?'disabled':''}>Create ${singular}</button></form></details>`:'';
    const hasSgCol=kind==='skus'||kind==='bins';
    const sgCell=row=>{
      const current=row.storageGroup??(kind==='bins'?'':'general');
      if(manager) return `<select class="catalog-sg-select" data-storage-group-edit data-item-kind="${kind}" data-item-id="${row.id}" aria-label="Storage group for ${esc(row.code)}">${sgOptions(kind==='bins',current)}</select>`;
      return current?`<span class="sg-tag sg-${esc(current)}">${esc(STORAGE_GROUP_MAP.get(current)||current)}</span>`:`<span class="muted">Inherit from zone</span>`;
    };
    host.querySelector('[data-catalog]').innerHTML=`${rackNotice}<div class="catalog-toolbar"><input data-search placeholder="Search ${esc(kind)}…"><span class="subtle-pill">${result.items.length}</span></div>${createBlock}<div class="table-scroll"><table class="catalog-table"><thead><tr><th>Code</th><th>Details</th>${hasSgCol?'<th>Storage group</th>':''}<th>ID</th></tr></thead><tbody>${result.items.map(row=>`<tr><td><strong>${esc(row.code)}</strong></td><td>${kind==='bins'?esc(`${row.zone} → ${row.aisle} → ${racks.find(r=>r.id===row.rack)?.code || row.rack} → L${row.level} · P${row.position} · ${row.status}`):esc(row.name)+(row.unit?' · '+esc(units.items.find(u=>u.id===row.unit)?.code):'')}</td>${hasSgCol?`<td>${sgCell(row)}</td>`:''}<td>${row.id}</td></tr>`).join('')}</tbody></table></div>`;
  }
  host.addEventListener('input', e=>{if(e.target.matches('[data-search]'))host.querySelectorAll('tbody tr').forEach(row=>row.hidden=!row.textContent.toLowerCase().includes(e.target.value.toLowerCase()));});
  host.addEventListener('submit', async e=>{
    if(!e.target.matches('[data-create]'))return;
    e.preventDefault(); const button=e.target.querySelector('button');button.disabled=true;errorBox.textContent='Saving…';
    try {await account.request(base+kind,{method:'POST',data:Object.fromEntries(new FormData(e.target))});errorBox.textContent='Created.';await catalog();}
    catch(error){errorBox.textContent=error.message;} finally{button.disabled=button.hasAttribute('data-publish')&&!state?.draft;}
  });
  host.addEventListener('change',async e=>{
    if(e.target.matches('[data-storage-group-edit]')){
      const sel=e.target;
      const itemKind=sel.dataset.itemKind, itemId=sel.dataset.itemId;
      sel.disabled=true;
      errorBox.textContent='Updating storage group…';
      try{
        await account.request(`${base}${itemKind}/${itemId}/storage-group`,{method:'PATCH',data:{storageGroup:sel.value}});
        errorBox.textContent='Storage group updated.';
        await refreshLive().catch(()=>{});
      }catch(error){errorBox.textContent=error.message;await catalog();}
      finally{sel.disabled=false;}
      return;
    }
    if(e.target.matches('[data-live-level]')){liveLevel=Number(e.target.value);paintLive();return;}
    if(!e.target.matches('[data-import]'))return;
    const file=e.target.files[0];e.target.value='';if(!file)return;
    try{if(file.size>900000)throw new Error('Choose JSON smaller than 900 KB.');const project=validateProject(JSON.parse(await file.text()));await account.request(base+'layout',{method:'PUT',data:{project,expectedRevision:state.revision}});await plan();status.textContent='Imported as draft. Published layout unchanged.';}catch(error){report(error);}
  });
  host.addEventListener('click',async e=>{
    const paneBtn=e.target.closest('[data-wh-pane]');
    if(paneBtn){
      pane=paneBtn.dataset.whPane;warehouseTabs.set(warehouse.id,pane);
      host.querySelectorAll('[data-wh-pane]').forEach(b=>{const on=b.dataset.whPane===pane;b.classList.toggle('selected',on);b.setAttribute('aria-selected',String(on));});
      host.querySelectorAll('[data-pane]').forEach(p=>p.hidden=p.dataset.pane!==pane);
      const act=host.querySelector('[data-map-actions]');if(act)act.hidden=pane!=='map';
      return;
    }
    const conventionButton=e.target.closest('[data-bin-convention]');
    if(conventionButton){const panel=host.querySelector('[data-bin-convention-panel]');const open=panel.hidden;panel.hidden=!open;conventionButton.setAttribute('aria-expanded',String(open));return;}
    if(e.target.closest('[data-bin-convention-close]')){const panel=host.querySelector('[data-bin-convention-panel]');panel.hidden=true;host.querySelector('[data-bin-convention]')?.setAttribute('aria-expanded','false');host.querySelector('[data-bin-convention]')?.focus();return;}
    const modeBtn=e.target.closest('[data-live-mode]');
    if(modeBtn){
      liveMode=modeBtn.dataset.liveMode;liveModes.set(warehouse.id,liveMode);
      paintLive();
      return;
    }
    const optBtn=e.target.closest('[data-optimize-floor-abc]');
    if(optBtn){
      optBtn.disabled=true;
      status.textContent='Optimizing ABC slotting…';
      try{
        const res=await account.request(base+'inventory/abc-slotting/optimize',{method:'POST',data:{}});
        await refreshLive();
        status.textContent=res.optimizedSkuCount
          ? `Optimized ${res.optimizedSkuCount} SKU(s) (${res.transferCount} transfers) into optimal ABC bins.`
          : 'All movable stock is already in optimal ABC bins.';
      }catch(error){report(error);}finally{optBtn.disabled=false;}
      return;
    }
    const optBinBtn=e.target.closest('[data-optimize-bin-skus]');
    if(optBinBtn){
      const skuIds=optBinBtn.dataset.optimizeBinSkus.split(',').map(Number).filter(Boolean);
      optBinBtn.disabled=true;
      status.textContent='Optimizing ABC slotting…';
      try{
        const res=await account.request(base+'inventory/abc-slotting/optimize',{method:'POST',data:{skuIds}});
        await refreshLive();
        status.textContent=res.optimizedSkuCount
          ? `Optimized ${res.optimizedSkuCount} SKU(s) into optimal ABC bins.`
          : 'All movable stock in this bin is already optimal.';
      }catch(error){report(error);}finally{optBinBtn.disabled=false;}
      return;
    }
    if(e.target.closest('[data-close-bin-detail]')){
      selectedBinId=null;
      paintLive();
      return;
    }
    const openSlotCell=e.target.closest('[data-open-slot]');
    if(openSlotCell&&manager){
      const pos=Number(openSlotCell.dataset.openSlot);
      const floorId=openSlotCell.dataset.slotFloor;
      const rackId=openSlotCell.dataset.slotRack;
      const lvl=Number(openSlotCell.dataset.slotLevel||liveLevel);
      status.textContent=`Opening slot P${String(pos).padStart(2,'0')}…`;
      try{
        const res=await account.request(base+'bins/open-slots',{method:'POST',data:{floorId,rackId,level:lvl,positions:[pos]}});
        await refreshLive();
        await catalog().catch(()=>{});
        if(res.bins?.[0]?.id){selectedBinId=res.bins[0].id;paintLive();}
        status.textContent=res.bins?.[0]?`Opened bin ${res.bins[0].code}.`:'Slot already open.';
      }catch(error){report(error);}
      return;
    }
    const openFloorBtn=e.target.closest('[data-open-floor-slots]');
    if(openFloorBtn&&manager){
      const floorId=openFloorBtn.dataset.openFloorSlots;
      const lvl=Number(openFloorBtn.dataset.openFloorLevel||liveLevel);
      openFloorBtn.disabled=true;
      status.textContent=`Opening all remaining slots on level ${lvl}…`;
      try{
        const res=await account.request(base+'bins/open-slots',{method:'POST',data:{floorId,level:lvl}});
        await refreshLive();
        await catalog().catch(()=>{});
        status.textContent=res.openedCount?`Opened ${res.openedCount} bin slot(s) on level ${lvl}.`:'All slots on this level are already open.';
      }catch(error){report(error);}finally{openFloorBtn.disabled=false;}
      return;
    }
    const closeEmptyBtn=e.target.closest('[data-close-empty-slots]');
    if(closeEmptyBtn&&manager){
      const floorId=closeEmptyBtn.dataset.closeEmptySlots;
      const lvl=Number(closeEmptyBtn.dataset.closeEmptyLevel||liveLevel);
      closeEmptyBtn.disabled=true;
      status.textContent=`Closing empty slots on level ${lvl}…`;
      try{
        const res=await account.request(base+'bins/close-empty',{method:'POST',data:{floorId,level:lvl}});
        selectedBinId=null;
        await refreshLive();
        await catalog().catch(()=>{});
        status.textContent=res.closedCount?`Closed ${res.closedCount} empty bin slot(s) on level ${lvl}.`:'No empty slots to close on this level.';
      }catch(error){report(error);}finally{closeEmptyBtn.disabled=false;}
      return;
    }
    const closeBinBtn=e.target.closest('[data-close-bin]');
    if(closeBinBtn&&manager){
      const binId=Number(closeBinBtn.dataset.closeBin);
      closeBinBtn.disabled=true;
      status.textContent='Closing empty bin…';
      try{
        await account.request(base+`inventory/bins/${binId}/archive`,{method:'POST',data:{reason:'Closed empty bin from live floor map'}});
        selectedBinId=null;
        await refreshLive();
        await catalog().catch(()=>{});
        status.textContent='Empty bin closed.';
      }catch(error){report(error);closeBinBtn.disabled=false;}
      return;
    }
    const liveCell=e.target.closest('[data-live-bin]');
    if(liveCell){
      selectedBinId=Number(liveCell.dataset.liveBin);
      paintLive();
      return;
    }
    const button=e.target.closest('button');if(!button || button.closest('form'))return;
    button.disabled=true;
    try{
      if(button.hasAttribute('data-reload')){await plan();status.textContent='Latest saved version loaded.';}
      if(button.dataset.kind){kind=button.dataset.kind;catalogKinds.set(warehouse.id,kind);await catalog();}
      if(button.hasAttribute('data-publish')){await account.request(base+'layout',{method:'POST',data:{expectedRevision:state.revision}});await plan();status.textContent='Draft published.';}
      if(button.hasAttribute('data-export')){if(!state.published)throw new Error('No published layout yet.');download(state.published,warehouse.id+'-published.json');}
      if(button.hasAttribute('data-history')){
        const result=await account.request(base+'versions');if(!host.isConnected)return;
        host.querySelector('[data-history-list]').innerHTML='<h3>Saved versions</h3><p>Restoring creates a new draft. The published plan stays unchanged.</p>'+result.items.map(v=>`<p>v${v.revision} · ${esc(v.action)} · ${esc(v.actor)} · ${esc(new Date(v.createdAt).toLocaleString())} <button class="button secondary" data-version="${v.revision}">Download</button> <button class="button secondary" data-restore="${v.revision}">Restore as draft</button></p>`).join('');
      }
      if(button.dataset.restore){await account.request(base+'layout',{method:'PUT',data:{expectedRevision:state.revision,restoreRevision:Number(button.dataset.restore)}});await plan();host.querySelector('[data-history-list]').replaceChildren();status.textContent='Version restored as a new draft. Review it before publishing.';}
      if(button.dataset.version){const row=await account.request(base+'versions?revision='+button.dataset.version);download(row.project,warehouse.id+'-v'+row.revision+'.json');}
    }catch(error){report(error);}finally{button.disabled=button.hasAttribute('data-publish')&&!state?.draft;}
  });
  await Promise.all([plan(),catalog()]).catch(report);
}

export async function mountWarehouseSetup(host,account) {
  try {
    const data=await account.request('warehouse-setup');if(!host.isConnected)return;
    host.innerHTML=`<h2>Create warehouse</h2><form class="catalog-form"><label>Code<input name="id" pattern="[a-zA-Z0-9_-]+" maxlength="40" required></label><label>Name<input name="name" maxlength="120" required></label><label>Organization<select name="organization">${data.organizations.map(o=>`<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select></label><button class="button primary">Create warehouse</button></form><p role="status"></p>`;
    host.querySelector('form').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{await account.request('warehouse-setup',{method:'POST',data:Object.fromEntries(new FormData(e.target))});await account.refresh();}catch(error){host.querySelector('[role=status]').textContent=error.message;}finally{b.disabled=false;}};
  }catch(error){host.textContent=error.message;}
}
