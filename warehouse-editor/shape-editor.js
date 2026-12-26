import { boundaryEdges, calibrateShape, createGridDraft, MAX_GRID_SIDE, shapeBounds, validateShape } from './floor-grid.js';
import { createShapeCamera } from './shape-camera.js';
import { History } from './model.js';

const esc = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
const key = (x,y) => `${x},${y}`;
const factor = unit => unit === 'ft' ? .3048 : 1;
const readable = value => Number(value.toFixed(6));
const overlap = (a,b) => a.x < b.x+b.width-1e-8 && a.x+a.width > b.x+1e-8 && a.y < b.y+b.height-1e-8 && a.y+a.height > b.y+1e-8;

function translateGrid(shape, dx, dy) {
  if (!dx && !dy) return shape;
  const cells = shape.cells.map(([x,y]) => [x+dx,y+dy]);
  const dimensions = shape.dimensions.map(d => {
    const [x1,y1,x2,y2] = d.edgeId.split('_').slice(1).map(Number);
    return {...d,edgeId:'e_'+[x1+dx,y1+dy,x2+dx,y2+dy].join('_')};
  });
  const origin = {x:shape.origin.x-dx*shape.cellSize,y:shape.origin.y-dy*shape.cellSize};
  return {...shape,cells,dimensions,origin};
}

/** Changes stay in this dialog's history until the parent applies the finished floor. */
export function openShapeEditor({ floor, onApply, onClose = () => {} }) {
  const previousFocus=document.activeElement;
  let shape=createGridDraft(floor,floor.gridSettings?.rows||8,floor.gridSettings?.columns||12);
  // A rasterized legacy outline is a suggestion, not a survey of its edges.
  if (!floor.shape) shape.dimensions=[];
  let settings={rows:8,columns:12,displaySize:42,snap:true,showGrid:true,smartGuides:true,...floor.gridSettings};
  const cellBounds=()=>shapeBounds({...shape,origin:{x:0,y:0},cellSize:1});
  const initialBounds=cellBounds();
  settings.rows=Math.max(settings.rows,initialBounds.height);
  settings.columns=Math.max(settings.columns,initialBounds.width);
  let shift={x:0,y:0};
  function centerCells(rows,columns){
    const b=cellBounds();
    const dx=Math.floor((columns-b.width)/2)-b.x,dy=Math.floor((rows-b.height)/2)-b.y;
    if(!dx&&!dy)return;
    shape=translateGrid(shape,dx,dy);
    shift={x:shift.x+dx,y:shift.y+dy};
  }
  centerCells(settings.rows,settings.columns);
  let step=1,mode='add',areaMode=false,error='',gesture=null,allRectangleEdges=false;
  const host=document.createElement('dialog');host.className='floor-shape-dialog';
  host.setAttribute('aria-label','Floor shape editor');document.body.append(host);
  let panMode=false,spaceDown=false,spaceDragged=false,spaceTarget=null;
  const cameras=[1,2].map(stage=>createShapeCamera({
    canNavigate:()=>!gesture,
    onChange:({percent,canZoomIn,canZoomOut})=>{
      if(step!==stage)return;
      const output=host.querySelector('.shape-zoom-value');
      if(!output)return;
      output.textContent=percent+'%';
      host.querySelector('[data-shape-action="zoom-in"]').disabled=!canZoomIn;
      host.querySelector('[data-shape-action="zoom-out"]').disabled=!canZoomOut;
    }
  }));
  const camera=()=>cameras[step-1];
  function frameFloor() {
    cameras[0].focusOn(cellBounds());
    cameras[1].fit();
  }
  frameFloor();
  function attachCamera(){
    const svg=host.querySelector(step===1?'.shape-cell-grid':'.shape-dimension-svg');
    if(!svg)return;
    // The editable grid and measured footprint each have their own view.
    let bounds = {x:0, y:0, width:settings.columns, height:settings.rows};
    if (step === 2) {
      const footprint = shapeBounds({cells:shape.cells, cellSize:1, origin:{x:0,y:0}});
      const labelMargin = 0.6;
      bounds = {x:footprint.x-labelMargin, y:footprint.y-labelMargin,
        width:footprint.width+2*labelMargin, height:footprint.height+2*labelMargin};
    }
    camera().attach(svg,{bounds,displaySize:settings.displaySize});
    camera().setPanMode(panMode);
    camera().setSpaceDown(spaceDown);
  }
  function setPan(active){
    panMode=active;
    camera().setPanMode(active);
    host.querySelector('[data-shape-action="pan"]').setAttribute('aria-pressed',String(active));
    host.querySelector('.shape-instruction').textContent = drawingInstruction();
    for(const tool of host.querySelectorAll('[data-shape-action="add"],[data-shape-action="remove"]')){
      tool.setAttribute('aria-pressed',String(!active&&tool.dataset.shapeAction===mode));
    }
  }
  function drawingInstruction() {
    if (panMode) return 'Drag the drawing to move your view. Click Pan again to resume editing.';
    if (step === 2) return 'Click an edge to enter its measurement. Click a dimension label to hide it on the final map.';
    return areaMode ? 'Drag a rectangle to add or remove cells. Blue outlines show existing racks.'
      : 'Click or drag across cells. Use Tab and then Enter or Space to edit a cell. Blue outlines show existing racks.';
  }
  function viewTools(){
    return `<div class="shape-view-tools" role="group" aria-label="Floor shape editing and view controls">
      <div class="shape-tool-group" role="group" aria-label="Draft history">
        <button type="button" data-action="undo" title="Undo draft edit (Ctrl+Z)" disabled><span class="shape-history-icon" aria-hidden="true">↶</span> Undo</button>
        <button type="button" data-action="redo" title="Redo draft edit (Ctrl+Y or Ctrl+Shift+Z)" disabled><span class="shape-history-icon" aria-hidden="true">↷</span> Redo</button>
      </div>
      <div class="shape-tool-group" role="group" aria-label="Navigate drawing">
        <button type="button" data-shape-action="pan" aria-pressed="${panMode}" title="Pan: drag to move the view. Click again to edit.">Pan</button>
        <button type="button" class="shape-zoom-button" data-shape-action="zoom-out" aria-label="Zoom out" title="Zoom out">−</button>
        <span class="shape-zoom-value" aria-label="Zoom level"></span>
        <button type="button" class="shape-zoom-button" data-shape-action="zoom-in" aria-label="Zoom in" title="Zoom in">+</button>
        <button type="button" data-shape-action="fit" title="Fit the entire ${step===1?'grid':'floor'} in view">Fit ${step===1?'grid':'floor'}</button>
      </div>
    </div>`;
  }
  function endSpace(){
    spaceDown=false;spaceDragged=false;spaceTarget=null;
    for(const view of cameras)view.setSpaceDown(false);
  }
  host.addEventListener('keydown',event=>{
    if(event.key!==' '||event.ctrlKey||event.altKey||event.metaKey)return;
    if(event.target.closest('input:not([type=number]),select,textarea,[contenteditable=true]'))return;
    if(!event.target.closest('.shape-viewport')&&!host.querySelector('.shape-viewport:hover'))return;
    // A tap still activates a keyboard-focused cell or dimension. A drag pans.
    event.preventDefault();
    if(spaceDown||event.repeat)return;
    spaceDown=true;spaceTarget=event.target.closest('[data-shape-cell],[data-hide-dimension]');camera().setSpaceDown(true);
  },true);
  host.addEventListener('pointerdown',event=>{
    if(spaceDown&&event.target.closest('.shape-viewport'))spaceDragged=true;
  },true);
  host.addEventListener('keyup',event=>{
    if(event.key!==' '||!spaceDown)return;
    event.preventDefault();event.stopPropagation();
    const target=!spaceDragged&&spaceTarget?.isConnected?spaceTarget:null;
    endSpace();
    if(target?.hasAttribute('data-shape-cell')&&!panMode)changeCells([target.dataset.shapeCell]);
    if(target?.hasAttribute('data-hide-dimension')&&!panMode)toggleDimension(target.dataset.hideDimension);
  });
  window.addEventListener('blur',endSpace);
  host.addEventListener('close',()=>{
    window.removeEventListener('blur',endSpace);
    for(const view of cameras)view.destroy();
  },{once:true});
  const cellsSet=()=>new Set(shape.cells.map(c=>key(...c)));
  const edges=()=>boundaryEdges(shape.cells);
  const isRectangle=()=>edges().length===4;
  const requiredEdges=()=>{const list=edges();return isRectangle()&&!allRectangleEdges?[list.find(e=>e.y1===e.y2),list.find(e=>e.x1===e.x2)]:list;};
  const measurement=id=>shape.dimensions.find(d=>d.edgeId===id);
  const calibrationMeasurements=()=>{const required=new Set(requiredEdges().map(e=>e.id));return shape.dimensions.filter(d=>required.has(d.edgeId));};
  const size=()=>{try{return calibrateShape(shape.cells,calibrationMeasurements(),shape.displayUnit);}catch{return null;}};
  const setError=message=>{error=message;const el=host.querySelector('.shape-error');if(el){el.textContent=message;el.hidden=!message;}};
  const history = new History();
  const draftState = () => ({shape, settings, shift, allRectangleEdges});
  let fieldEdit = null;
  let editingGridInput = null;
  function fieldValue(input) {
    return input.dataset.edgeMeasure ? measurement(input.dataset.edgeMeasure)?.value ?? '' : settings.displaySize;
  }
  function hasFieldChange() {
    return fieldEdit && fieldValue(fieldEdit.input) !== fieldEdit.initial;
  }
  function syncHistoryButtons() {
    const undo = host.querySelector('[data-action="undo"]');
    const redo = host.querySelector('[data-action="redo"]');
    if (undo) undo.disabled = !history.undoStack.length && !hasFieldChange();
    if (redo) redo.disabled = !history.redoStack.length || Boolean(hasFieldChange());
  }
  function finishFieldEdit() {
    if (!fieldEdit) return;
    if (hasFieldChange()) history.push(fieldEdit.before);
    fieldEdit = null;
    syncHistoryButtons();
  }
  function beginFieldEdit(input) {
    if (fieldEdit?.input === input) return;
    finishFieldEdit();
    fieldEdit = {input, initial: fieldValue(input), before: structuredClone(draftState())};
  }
  function checkpoint() {
    finishFieldEdit();
    history.push(draftState());
    syncHistoryButtons();
  }
  function travelHistory(action) {
    finishFieldEdit();
    if (!(action === 'undo' ? history.undoStack : history.redoStack).length) return;
    const previousGrid=settings, previousShift=shift;
    ({shape, settings, shift, allRectangleEdges} = history[action](draftState()));
    gesture = null;
    error = '';
    render();
    if(previousGrid.rows!==settings.rows || previousGrid.columns!==settings.columns ||
       previousShift.x!==shift.x || previousShift.y!==shift.y) frameFloor();
  }
  function historyShortcut(event) {
    if (!host.open || !(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    // Rows and columns remain unsubmitted text until the user updates the grid.
    const gridInput = event.target.closest?.('#shape-grid-form input');
    if (gridInput && (gridInput === editingGridInput || gridInput.value !== gridInput.defaultValue)) return;
    event.preventDefault();
    event.stopPropagation();
    travelHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
  }
  document.addEventListener('keydown', historyShortcut, true);
  host.addEventListener('focusout', event => {
    if (event.target === editingGridInput) editingGridInput = null;
    if (fieldEdit?.input === event.target) finishFieldEdit();
  });
  const closed=()=>{document.removeEventListener('keydown',historyShortcut,true);if(!host.isConnected)return;host.remove();if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});onClose();};
  host.addEventListener('close',closed);
  host.addEventListener('keydown',event=>{
    // Keep the main editor's Delete/Arrow/R shortcuts out of this modal workflow.
    event.stopPropagation();
    if(event.defaultPrevented||panMode&&event.target.closest('.shape-viewport'))return;
    const cell=event.target.closest('[data-shape-cell]');
    if(cell&&['Enter',' '].includes(event.key)){event.preventDefault();changeCells([cell.dataset.shapeCell]);}
    const dim=event.target.closest('[data-hide-dimension]');
    if(dim&&['Enter',' '].includes(event.key)){event.preventDefault();toggleDimension(dim.dataset.hideDimension);}
  });
  function blockedRemoval(keys) {
    const selected=cellsSet();
    const rectangles=keys.filter(k=>selected.has(k)).map(k=>{const [x,y]=k.split(',').map(Number);return {x:shape.origin.x+x*shape.cellSize,y:shape.origin.y+y*shape.cellSize,width:shape.cellSize,height:shape.cellSize};});
    return floor.items.filter(item=>item.type==='rack'&&rectangles.some(rect=>overlap(item,rect))).map(item=>item.code);
  }
  function changeCells(keys) {
    const current=cellsSet();
    if(mode==='remove') {
      const blockers=blockedRemoval(keys);
      if(blockers.length){setError(`Cannot remove cells occupied by ${blockers.join(', ')}. Cancel this dialog and move or remove those racks first. No floor cells were removed.`);return;}
    }
    const next=new Set(current);for(const k of keys)mode==='add'?next.add(k):next.delete(k);
    if(!next.size){setError('Keep at least one floor cell.');return;}
    if(next.size===current.size&&[...next].every(k=>current.has(k)))return;
    checkpoint();
    shape.cells=[...next].map(k=>k.split(',').map(Number));shape.dimensions=[];error='';render();
  }
  function toggleDimension(id) {
    checkpoint();
    let row=measurement(id);
    if(!row){const edge=edges().find(e=>e.id===id),s=size();row={edgeId:id,value:s?readable(edge.lengthCells*s/factor(shape.displayUnit)):'',visible:true};shape.dimensions.push(row);}
    row.visible=row.visible===false;renderDimensions();renderSummary();
  }
  function renderGrid() {
    const selected=cellsSet();
    const rects=[];for(let y=0;y<settings.rows;y++)for(let x=0;x<settings.columns;x++)rects.push(`<rect data-shape-cell="${x},${y}" role="button" tabindex="0" aria-label="Cell column ${x+1}, row ${y+1}" aria-pressed="${selected.has(key(x,y))}" x="${x}" y="${y}" width="1" height="1" class="${selected.has(key(x,y))?'included':''}"/>`);
    const racks=floor.items.filter(i=>i.type==='rack').map(i=>`<g class="shape-rack-ghost" pointer-events="none"><rect x="${(i.x-shape.origin.x)/shape.cellSize}" y="${(i.y-shape.origin.y)/shape.cellSize}" width="${i.width/shape.cellSize}" height="${i.height/shape.cellSize}"/><text x="${(i.x-shape.origin.x+i.width/2)/shape.cellSize}" y="${(i.y-shape.origin.y+i.height/2)/shape.cellSize}" text-anchor="middle" dominant-baseline="central">${esc(i.code)}</text></g>`).join('');
    return `<div class="shape-viewport"><svg class="shape-cell-grid" tabindex="0" role="group" aria-label="Select floor cells">${rects.join('')}${racks}<rect class="shape-area-preview" hidden x="0" y="0" width="0" height="0" pointer-events="none"/></svg></div>`;
  }
  function previewMarkup() {
    const list=edges(),s=size();
    const cells=shape.cells.map(([x,y])=>`<rect x="${x}" y="${y}" width="1" height="1" fill="#d8eee3" stroke="#bdddcf" stroke-width=".025"/>`).join('');
    const requiredIds=new Set(requiredEdges().map(e=>e.id));
    const measurements=new Map(shape.dimensions.map(d=>[d.edgeId,d]));
    const dims=list.map((edge,index)=>{
      const m=measurements.get(edge.id),horizontal=edge.y1===edge.y2,mx=(edge.x1+edge.x2)/2,my=(edge.y1+edge.y2)/2;
      const measured=requiredIds.has(edge.id);
      const value=measured&&m?.value!==''&&m?.value!==undefined?m.value:s?readable(edge.lengthCells*s/factor(shape.displayUnit)):null;
      const label=`E${index+1}${value?` · ${value} ${shape.displayUnit}`:''}`;
      return `<g class="shape-edge"><path d="M${edge.x1} ${edge.y1}L${edge.x2} ${edge.y2}" fill="none" stroke="#15775d" stroke-width=".09"/><path data-focus-edge="${esc(edge.id)}" d="M${edge.x1} ${edge.y1}L${edge.x2} ${edge.y2}" fill="none" stroke="transparent" stroke-width=".45" style="cursor:pointer"/>${m?.visible!==false?`<g data-hide-dimension="${esc(edge.id)}" role="button" tabindex="0" aria-label="Hide dimension E${index+1} on the final map"><text x="${mx}" y="${my-(horizontal?.24:0)}" ${horizontal?'':`transform="rotate(-90 ${mx} ${my})"`} text-anchor="middle" dominant-baseline="auto" font-size=".32" fill="#183f54" stroke="white" stroke-width=".1" paint-order="stroke" font-weight="700">${esc(label)}</text></g>`:''}</g>`;
    }).join('');
    return `<svg class="shape-dimension-svg" tabindex="0" role="group" aria-label="Floor boundary dimensions">${cells}${dims}</svg>`;
  }
  function renderDimensions() {
    const container=host.querySelector('.shape-dimension-preview');if(container){container.innerHTML=previewMarkup();attachCamera();}
    for(const input of host.querySelectorAll('[data-visible-edge]'))input.checked=measurement(input.dataset.visibleEdge)?.visible!==false;
  }
  function renderSummary() {
    syncHistoryButtons();
    const s=size(),count=shape.cells.length;
    const summary=host.querySelector('.shape-summary');if(!summary)return;
    summary.innerHTML=`<div><span>Selected floor cells</span><strong>${count}</strong></div><div><span>Square cell side</span><strong>${s?`${readable(s/factor(shape.displayUnit))} ${shape.displayUnit}`:'Awaiting dimensions'}</strong></div><div><span>Area of each cell</span><strong>${s?`${readable(s*s)} m²`:'—'}</strong></div><div><span>Total floor area</span><strong>${s?`${readable(count*s*s)} m²`:'—'}</strong></div>`;
    const button=host.querySelector('[data-shape-action=apply]');if(button)button.disabled=!s;
    const hint=host.querySelector('.shape-calibration-message');if(hint){try{calibrateShape(shape.cells,calibrationMeasurements(),shape.displayUnit);hint.textContent='Dimensions agree. Hidden labels still participate in the calculation.';hint.className='shape-calibration-message valid';}catch(e){hint.textContent=e.message;hint.className='shape-calibration-message';}}
  }
  function render() {
    finishFieldEdit();
    const previous = document.activeElement;
    const focusAttribute = previous?.getAttributeNames?.().find(name =>
      name === 'id' || name.startsWith('data-'));
    const focusSelector = host.contains(previous) && focusAttribute
      ? `[${focusAttribute}="${CSS.escape(previous.getAttribute(focusAttribute))}"]`
      : null;
    const list=edges(),req=requiredEdges();
    host.innerHTML=`<header class="shape-header"><div><span class="eyebrow">WAREHOUSE STUDIO · ${esc(floor.name)}</span><h2>Floor shape editor</h2><p>Define a relative square-cell footprint, then calibrate its real dimensions.</p></div><button type="button" class="secondary" data-shape-action="close" aria-label="Close floor shape editor">✕</button></header>
      <nav class="shape-steps" aria-label="Floor shape steps"><button type="button" data-shape-action="step1" class="${step===1?'active':''}">1 · Select floor cells</button><span>→</span><button type="button" data-shape-action="step2" class="${step===2?'active':''}">2 · Measure every edge</button></nav>
      <div class="shape-error" role="alert" ${error?'':'hidden'}>${esc(error)}</div>
      <div class="shape-body"><main class="shape-workspace">${viewTools()}${step===1?`<div class="shape-tools"><button type="button" data-shape-action="add" aria-pressed="${!panMode&&mode==='add'}">＋ Add cells</button><button type="button" data-shape-action="remove" aria-pressed="${!panMode&&mode==='remove'}">− Remove cells</button><label><input type="checkbox" id="shape-area-mode" ${areaMode?'checked':''}> Area select</label></div><p class="shape-instruction">${drawingInstruction()}</p>${renderGrid()}`:`<div class="shape-viewport shape-dimension-preview">${previewMarkup()}</div><p class="shape-instruction">${drawingInstruction()}</p><button class="secondary" type="button" data-shape-action="show-dimensions">Show all dimensions</button>`}<p class="shape-nav-hint">Scroll to zoom at the pointer. Hold Space and drag, or drag with the middle mouse button, to pan.</p></main>
      <aside class="shape-settings">${step===1?`<h3>Floor grid settings</h3><form id="shape-grid-form"><div class="shape-settings-grid"><label>Rows<input name="rows" type="number" min="1" max="100" step="1" value="${settings.rows}" required></label><label>Columns<input name="columns" type="number" min="1" max="100" step="1" value="${settings.columns}" required></label></div><button type="submit" class="secondary full">Update grid size</button></form><label class="shape-display-size">Cell display size <output>${settings.displaySize} px</output><input id="shape-display-size" type="range" min="12" max="80" step="1" value="${settings.displaySize}"></label><p class="shape-note">Display size changes only your view. It never sets physical cell size or moves a rack. The grid supports up to 100 × 100 editable cells.</p><div class="shape-setting-toggles"><label><input data-setting="snap" type="checkbox" ${settings.snap?'checked':''}> Snap to grid</label><label><input data-setting="showGrid" type="checkbox" ${settings.showGrid?'checked':''}> Show editing grid</label><label><input data-setting="smartGuides" type="checkbox" ${settings.smartGuides?'checked':''}> Smart alignment guides</label></div><p class="shape-note">Removing cells under a rack is blocked. Move or remove the rack in the main editor first.</p>`:`<h3>Real-world dimensions</h3><label class="shape-unit-label">Input units<select id="shape-units"><option value="m" ${shape.displayUnit==='m'?'selected':''}>Metres (m)</option><option value="ft" ${shape.displayUnit==='ft'?'selected':''}>Feet (ft)</option></select></label><p class="shape-note">${isRectangle()?'Rectangle: one horizontal side and one vertical side are sufficient.':'Enter every perimeter segment, including the inner corners of L/U shapes.'} All measurements must imply the same square-cell size.</p>${isRectangle()?`<label class="shape-all-edges"><input id="shape-all-edges" type="checkbox" ${allRectangleEdges?'checked':''}> Enter all four rectangle edges</label>`:''}<div class="shape-edge-fields">${req.map(edge=>{const index=list.findIndex(e=>e.id===edge.id),m=measurement(edge.id);return `<div class="shape-edge-row"><label for="shape-edge-${index}">E${index+1} · ${edge.y1===edge.y2?'Horizontal':'Vertical'}<small>${edge.lengthCells} cell edges</small></label><input id="shape-edge-${index}" data-edge-measure="${esc(edge.id)}" type="number" min="0.000001" step="any" value="${m?.value!==undefined?esc(m.value):''}" aria-label="Edge E${index+1} length in ${shape.displayUnit}" placeholder="${shape.displayUnit}" required><label class="shape-visible"><input type="checkbox" data-visible-edge="${esc(edge.id)}" ${m?.visible===false?'':'checked'}> Show</label></div>`;}).join('')}</div><p class="shape-calibration-message" role="status"></p>`}<div class="shape-summary"></div></aside></div>
      <footer class="shape-footer"><p>Applying a floor shape keeps rack coordinates, Rack IDs, Bin IDs and inventory unchanged.</p><div><button type="button" class="secondary" data-shape-action="close">Cancel</button>${step===1?'<button type="button" class="primary" data-shape-action="step2">Next: edge dimensions →</button>':'<button type="button" class="secondary" data-shape-action="step1">← Back to cells</button><button type="button" class="primary" data-shape-action="apply">Apply floor shape</button>'}</div></footer>`;
    renderSummary();attachCamera();bindPainting();
    if (host.open && !host.contains(document.activeElement)) {
      const control = focusSelector && host.querySelector(focusSelector);
      (control && !control.disabled ? control : host).focus({preventScroll:true});
    }
  }
  function bindPainting() {
    const svg=host.querySelector('.shape-cell-grid');if(!svg)return;
    const position=event=>{const p=new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());return [Math.max(0,Math.min(settings.columns-1,Math.floor(p.x))),Math.max(0,Math.min(settings.rows-1,Math.floor(p.y)))];};
    svg.addEventListener('pointerdown',event=>{if(event.button!==0||!event.target.closest('[data-shape-cell]'))return;event.preventDefault();const p=position(event);gesture={start:p,last:p,keys:new Set([key(...p)])};svg.setPointerCapture(event.pointerId);});
    svg.addEventListener('pointermove',event=>{if(!gesture)return;const p=position(event);gesture.last=p;if(!areaMode)gesture.keys.add(key(...p));const preview=svg.querySelector('.shape-area-preview');preview.removeAttribute('hidden');preview.setAttribute('x',Math.min(gesture.start[0],p[0]));preview.setAttribute('y',Math.min(gesture.start[1],p[1]));preview.setAttribute('width',Math.abs(gesture.start[0]-p[0])+1);preview.setAttribute('height',Math.abs(gesture.start[1]-p[1])+1);});
    svg.addEventListener('pointerup',event=>{if(!gesture)return;const g=gesture;gesture=null;if(svg.hasPointerCapture(event.pointerId))svg.releasePointerCapture(event.pointerId);svg.querySelector('.shape-area-preview').setAttribute('hidden','');if(areaMode){g.keys.clear();for(let y=Math.min(g.start[1],g.last[1]);y<=Math.max(g.start[1],g.last[1]);y++)for(let x=Math.min(g.start[0],g.last[0]);x<=Math.max(g.start[0],g.last[0]);x++)g.keys.add(key(x,y));}changeCells([...g.keys]);});
    svg.addEventListener('pointercancel',()=>{gesture=null;svg.querySelector('.shape-area-preview').setAttribute('hidden','');});
  }
  host.addEventListener('input',event=>{
    const input=event.target;
    if (input.closest('#shape-grid-form')) editingGridInput = input;
    if (input.dataset.edgeMeasure || input.id === 'shape-display-size') beginFieldEdit(input);
    if(input.dataset.edgeMeasure){let m=measurement(input.dataset.edgeMeasure);if(!m){m={edgeId:input.dataset.edgeMeasure,value:'',visible:true};shape.dimensions.push(m);}m.value=input.value===''?'':Number(input.value);error='';renderDimensions();renderSummary();}
    if(input.id==='shape-display-size'){settings.displaySize=Number(input.value);attachCamera();host.querySelector('.shape-display-size output').textContent=`${settings.displaySize} px`;}
    syncHistoryButtons();
  });
  host.addEventListener('change',event=>{
    const input=event.target;
    if(input.id==='shape-area-mode'){
      areaMode=input.checked;
      setPan(false);
    }
    if (fieldEdit?.input === input) finishFieldEdit();
    if(input.dataset.setting && settings[input.dataset.setting] !== input.checked){checkpoint();settings[input.dataset.setting]=input.checked;}
    if(input.dataset.visibleEdge)toggleDimension(input.dataset.visibleEdge);
    if(input.id==='shape-all-edges'){checkpoint();const s=size();if(s&&input.checked)shape.dimensions=edges().map(edge=>({edgeId:edge.id,value:readable(edge.lengthCells*s/factor(shape.displayUnit)),visible:measurement(edge.id)?.visible!==false}));allRectangleEdges=input.checked;render();}
    if(input.id==='shape-units'){checkpoint();const ratio=factor(shape.displayUnit)/factor(input.value);shape.dimensions=shape.dimensions.map(d=>({...d,value:d.value===''?'':readable(Number(d.value)*ratio)}));shape.displayUnit=input.value;render();}
  });
  host.addEventListener('submit',event=>{
    event.preventDefault();event.stopPropagation();if(event.target.id!=='shape-grid-form')return;
    const values=Object.fromEntries(new FormData(event.target)),rows=Number(values.rows),columns=Number(values.columns);
    if(!Number.isInteger(rows)||!Number.isInteger(columns)||rows<1||rows>100||columns<1||columns>100)return setError('Use 1–100 rows and columns.');
    const bounds=cellBounds();
    const left=bounds.x+Math.floor(Math.max(0,bounds.width-columns)/2);
    const top=bounds.y+Math.floor(Math.max(0,bounds.height-rows)/2);
    const fits=([x,y])=>x>=left&&x<left+columns&&y>=top&&y<top+rows;
    const removed=shape.cells.filter(cell=>!fits(cell)).map(c=>key(...c)),blockers=blockedRemoval(removed);
    if(blockers.length)return setError(`The smaller grid would remove cells occupied by ${blockers.join(', ')}. Move or remove those racks first.`);
    const kept=shape.cells.filter(fits);if(!kept.length)return setError('The grid must retain at least one selected floor cell.');
    if (settings.rows !== rows || settings.columns !== columns ||
        bounds.x !== Math.floor((columns-bounds.width)/2) ||
        bounds.y !== Math.floor((rows-bounds.height)/2)) checkpoint();
    settings.rows=rows;settings.columns=columns;if(removed.length){shape.cells=kept;shape.dimensions=[];}
    centerCells(rows,columns);error='';render();frameFloor();
  });
  host.addEventListener('click',async event=>{
    const historyAction = event.target.closest('[data-action]')?.dataset.action;
    if (historyAction === 'undo' || historyAction === 'redo') return travelHistory(historyAction);
    const action=event.target.closest('[data-shape-action]')?.dataset.shapeAction;
    if(action==='close')host.close();
    if(action==='step1'||action==='step2'){camera().destroy();endSpace();step=action==='step1'?1:2;error='';render();}
    if(action==='add'||action==='remove'){mode=action;setPan(false);render();}
    if(action==='pan')setPan(!panMode);
    if(action==='zoom-in'||action==='zoom-out')camera().zoomBy(action==='zoom-in'?1.25:.8);
    if(action==='fit')camera().fit();
    if(action==='show-dimensions' && shape.dimensions.some(d=>d.visible===false)){checkpoint();for(const d of shape.dimensions)d.visible=true;renderDimensions();renderSummary();}
    const hide=event.target.closest('[data-hide-dimension]');if(hide)toggleDimension(hide.dataset.hideDimension);
    const focus=event.target.closest('[data-focus-edge]');if(focus){const input=[...host.querySelectorAll('[data-edge-measure]')].find(i=>i.dataset.edgeMeasure===focus.dataset.focusEdge);input?.focus();}
    if(action==='apply')try{
      const cellSize=calibrateShape(shape.cells,calibrationMeasurements(),shape.displayUnit),required=new Set(requiredEdges().map(e=>e.id));
      const dimensions=edges().map(edge=>({edgeId:edge.id,value:required.has(edge.id)&&measurement(edge.id)?.value!==''&&measurement(edge.id)?.value!==undefined?Number(measurement(edge.id).value):readable(edge.lengthCells*cellSize/factor(shape.displayUnit)),visible:measurement(edge.id)?.visible!==false}));
      const origin={x:shape.origin.x+shift.x*(shape.cellSize-cellSize),y:shape.origin.y+shift.y*(shape.cellSize-cellSize)};
      // Restore the saved lattice after removing editor padding. New cells painted
      // beyond that lattice may require a smaller translation to stay in range.
      const b=cellBounds();
      const dx=Math.max(-b.x, Math.min(-shift.x, MAX_GRID_SIDE-b.x-b.width));
      const dy=Math.max(-b.y, Math.min(-shift.y, MAX_GRID_SIDE-b.y-b.height));
      const checked=validateShape(translateGrid({...shape,origin,cellSize,dimensions},dx,dy));
      const result=await onApply(checked,{...settings});if(result===false)throw new Error('The floor shape could not be applied. Resolve the layout warning and try again.');host.close();
    }catch(error){setError(error.message||'Could not apply this floor shape.');}
  });
  render();host.showModal();return host;
}
