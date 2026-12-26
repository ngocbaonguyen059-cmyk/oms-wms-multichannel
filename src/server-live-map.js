import {esc} from '../warehouse-editor/model.js';
import {renderFloorScene} from '../warehouse-editor/render.js';
import {shapeBounds} from '../warehouse-editor/floor-grid.js';

const statusColors = {
  empty: ['#f7fafb', '#678092', ''],
  occupied: ['#d8efe1', '#176344', '•'],
  partial: ['#ffedc9', '#986000', '~'],
  reserved: ['#e9e2ff', '#5941a0', 'R'],
  blocked: ['#ffe0e1', '#a72d3d', '!'],
};
// Unified app ABC colors: Class A = Green, Class B = Blue, Class C = Amber
const abcColors = {
  A: ['#dcfce7', '#15803d', 'A'],
  B: ['#dbeafe', '#1d4ed8', 'B'],
  C: ['#fef3c7', '#b45309', 'C'],
};
const amount = bin => bin.stock.reduce((sum, row) => sum + Number(row.onHand), 0);
const fmtNum = value => Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: 3 });

function cellPalette(bin, mode) {
  if (mode === 'abc') {
    if (bin.state === 'blocked') return [...statusColors.blocked, statusColors.blocked[1]];
    if (bin.slottedAbc && abcColors[bin.slottedAbc]) {
      return [...abcColors[bin.slottedAbc], abcColors[bin.slottedAbc][1]];
    }
    if (bin.state === 'empty' || bin.state === 'reserved') return ['#ffffff', '#94a3b8', '', '#94a3b8'];
    return ['#f1f5f9', '#64748b', '•', '#64748b'];
  }
  const s = statusColors[bin.state] || statusColors.empty;
  return [...s, s[1]];
}

export function renderLiveFloor(project, bins, level, { mode = 'abc', abcSummary = null, canOptimize = false, selectedBinId = null } = {}) {
  const relocCount = Number(abcSummary?.needsRelocationCount || 0);
  const sched = abcSummary?.schedule;
  const shortDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const autoBadge = mode === 'abc' && sched
    ? (sched.enabled
      ? `<span class="abc-auto-pill on" title="Passive weekly auto-optimization"><i></i>Auto: ${shortDays[sched.dayOfWeek] || 'Sun'} ${String(sched.hour).padStart(2, '0')}:00</span>`
      : `<span class="abc-auto-pill off" title="Passive weekly auto-optimization paused">Auto: Off</span>`)
    : '';
  const optBtn = canOptimize && mode === 'abc'
    ? `<button type="button" class="button ${relocCount > 0 ? 'primary' : 'secondary'} small" data-optimize-floor-abc>${relocCount > 0 ? `Manual optimize (${relocCount})` : 'Manual optimize'}</button>`
    : '';
  const modeToggle = `<div class="live-mode-toggle" role="group" aria-label="Floor map color mode"><button type="button" data-live-mode="abc" class="${mode === 'abc' ? 'active' : ''}">ABC Slotting</button><button type="button" data-live-mode="status" class="${mode === 'status' ? 'active' : ''}">Stock status</button></div>`;
  const legendHtml = (unopenedCount) => mode === 'abc'
    ? `<span><i class="abc-a"></i>Class A (Slotted)</span><span><i class="abc-b"></i>Class B (Slotted)</span><span><i class="abc-c"></i>Class C (Slotted)</span><span><i class="empty"></i>Empty (open)</span>${canOptimize && unopenedCount > 0 ? `<span><i class="unopened"></i>Unopened slot (click +)</span>` : ''}<span><i class="mismatch"></i>Needs optimize</span><span><i class="conflict"></i>Segregation conflict</span>`
    : `<span><i class="empty"></i>Empty</span>${canOptimize && unopenedCount > 0 ? `<span><i class="unopened"></i>Unopened slot (click +)</span>` : ''}<span><i class="occupied"></i>Stock available</span><span><i class="partial"></i>Partly reserved</span><span><i class="reserved"></i>All reserved</span><span><i class="blocked"></i>Blocked</span>`;

  return project.floors.map((floor, floorIdx) => {
    const racks = floor.items.filter(item => item.type === 'rack');
    const maxLevel = Math.max(1, ...racks.map(r => r.levels)), activeLevel = Math.min(level, maxLevel);
    const bounds = floor.shape ? shapeBounds(floor.shape) : { x: 0, y: 0, width: floor.width, height: floor.height };
    let unopenedOnFloor = 0;
    let emptyOpenOnFloor = 0;
    const rackContent = item => {
      const positions = bins.filter(bin => bin.rack === item.id && bin.level === activeLevel);
      const byPos = new Map(positions.map(b => [b.position, b]));
      const totalSlots = item.bays * item.bins;
      const cellWidth = item.width / (item.rotation % 180 ? item.bins : item.bays);
      const cellHeight = item.height / (item.rotation % 180 ? item.bays : item.bins);
      const cells = [];
      for (let pos = 1; pos <= totalSlots; pos++) {
        const bay = Math.ceil(pos / item.bins), slot = (pos - 1) % item.bins;
        const col = item.rotation % 180 ? slot : bay - 1, row = item.rotation % 180 ? bay - 1 : slot;
        const x = col * cellWidth, y = row * cellHeight;
        const bin = byPos.get(pos);
        if (!bin) {
          unopenedOnFloor++;
          if (!canOptimize || activeLevel > item.levels) continue;
          cells.push(`<g data-open-slot="${pos}" data-slot-floor="${esc(floor.id)}" data-slot-rack="${esc(item.id)}" data-slot-level="${activeLevel}" class="unopened-slot" role="button" tabindex="0" aria-label="Open slot P${String(pos).padStart(2, '0')} on ${esc(item.code)} level ${activeLevel}"><title>Click to open slot P${String(pos).padStart(2, '0')} on ${esc(item.code)} (L${activeLevel})</title><rect x="${x + .045}" y="${y + .045}" width="${Math.max(.05, cellWidth - .09)}" height="${Math.max(.05, cellHeight - .09)}" rx=".07" fill="rgba(255,255,255,0.62)" stroke="#cbd5e1" stroke-width="1.2" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"/><text x="${x + cellWidth / 2}" y="${y + cellHeight / 2}" text-anchor="middle" dominant-baseline="central" fill="#94a3b8" font-size="${Math.max(.24, Math.min(.52, cellWidth * .32, cellHeight * .52))}" font-weight="700" pointer-events="none">+</text></g>`);
          continue;
        }
        if (bin.state === 'empty') emptyOpenOnFloor++;
        const [fill, stroke, symbol, textFill] = cellPalette(bin, mode);
        const isSelected = selectedBinId !== null && bin.id === selectedBinId;
        const isConflict = mode === 'abc' && Boolean(bin.segregationConflict);
        const isMismatch = mode === 'abc' && Boolean(bin.slottingMismatch) && !isConflict;
        const cellStroke = isConflict && !isSelected ? '#dc2626' : (isMismatch && !isSelected ? '#b45309' : stroke);
        const dash = mode === 'abc' && (bin.slottingMismatch || isConflict) && !isSelected ? ' stroke-dasharray="4 2"' : '';
        const abcDesc = bin.slottedAbc ? `Class ${bin.slottedAbc}` : (bin.state === 'empty' ? 'Empty' : 'Not optimized');
        const grpDesc = bin.storageGroupLabel ? ` · ${bin.storageGroupLabel}` : '';
        cells.push(`<g data-live-bin="${bin.id}" class="${isSelected ? 'is-selected' : ''}" role="button" tabindex="0" aria-pressed="${isSelected}" aria-label="${esc(bin.code)}, ${esc(abcDesc)}${esc(grpDesc)}, ${esc(bin.state)}, ${esc(amount(bin))} units"><title>${esc(bin.code)} · ${esc(abcDesc)}${esc(grpDesc)} · ${esc(bin.state)} · ${esc(amount(bin))} units</title><rect x="${x + .035}" y="${y + .035}" width="${Math.max(.05, cellWidth - .07)}" height="${Math.max(.05, cellHeight - .07)}" rx=".07" fill="${fill}" stroke="${cellStroke}" stroke-width="${isConflict ? '2.4' : (mode === 'abc' && bin.slottingMismatch ? '2.2' : '1.6')}"${dash} vector-effect="non-scaling-stroke"/><text x="${x + cellWidth / 2}" y="${y + cellHeight / 2}" text-anchor="middle" dominant-baseline="central" fill="${textFill || stroke}" font-size="${Math.max(.22, Math.min(.55, cellWidth * .36, cellHeight * .58))}" font-weight="800" pointer-events="none">${symbol || ''}</text></g>`);
      }
      return `<g aria-label="${esc(item.code)} bins, level ${activeLevel}"><text x="${item.width / 2}" y="-.36" text-anchor="middle" font-size=".58" font-weight="700" fill="#18364c">${esc(item.code)} · L${activeLevel}</text>${cells.join('')}</g>`;
    };
    const floorSvg = renderFloorScene(floor, { interactive: false, rackContent });
    const openAllBtn = canOptimize && unopenedOnFloor > 0
      ? `<button type="button" class="button secondary small" data-open-floor-slots="${esc(floor.id)}" data-open-floor-level="${activeLevel}">Open all slots (${unopenedOnFloor})</button>`
      : '';
    const closeEmptyBtn = canOptimize && emptyOpenOnFloor > 0
      ? `<button type="button" class="button secondary small" data-close-empty-slots="${esc(floor.id)}" data-close-empty-level="${activeLevel}">Close empty (${emptyOpenOnFloor})</button>`
      : '';
    return `<section class="live-floor"><div class="live-floor-heading"><h3>${esc(floor.name)}</h3>${floorIdx === 0 ? modeToggle : ''}<label>Rack level<select data-live-level aria-label="Warehouse map rack level">${Array.from({ length: maxLevel }, (_, i) => `<option value="${i + 1}" ${activeLevel === i + 1 ? 'selected' : ''}>Level ${i + 1}</option>`).join('')}</select></label>${openAllBtn}${closeEmptyBtn}${floorIdx === 0 ? autoBadge + optBtn : ''}<span data-live-status aria-live="polite">● Updating from server</span></div><div class="live-map-wrap"><svg viewBox="${bounds.x - 4} ${bounds.y - 4} ${bounds.width + 8} ${bounds.height + 8}" role="group" aria-label="${esc(floor.name)} live inventory map">${floorSvg}</svg></div><div class="live-legend">${legendHtml(unopenedOnFloor)}</div></section>`;
  }).join('');
}

export function renderLiveBin(bin, { canOptimize = false } = {}) {
  if (!bin) return '';
  const labels = { empty: 'Empty', occupied: 'Stock available', partial: 'Partly reserved', reserved: 'All reserved', blocked: 'Blocked' };
  const slottedLabels = { A: 'Class A · Slotted', B: 'Class B · Slotted', C: 'Class C · Slotted' };
  const totalOnHand = bin.stock.reduce((sum, row) => sum + Number(row.onHand || 0), 0);
  const totalReserved = bin.stock.reduce((sum, row) => sum + Number(row.reserved || 0), 0);
  const totalAvailable = bin.stock.reduce((sum, row) => sum + Number(row.available || 0), 0);
  const movableIds = bin.stock.filter(row => !row.slottingAligned && Number(row.available) > 0).map(row => row.skuId);
  const zoneBadge = bin.slottedAbc
    ? `<span class="abc-tag abc-${esc(bin.slottedAbc.toLowerCase())}">${esc(slottedLabels[bin.slottedAbc] || `Class ${bin.slottedAbc}`)}</span>`
    : '';
  const binGroupBadge = bin.storageGroupLabel ? `<span class="sg-tag sg-${esc(bin.storageGroup || 'general')}">${esc(bin.storageGroupLabel)}</span>` : '';
  const distText = bin.distanceScore !== null && bin.distanceScore !== undefined ? ` · ${bin.distanceScore}m` : '';
  const segAlertHtml = bin.segregationIssues?.length
    ? `<div class="bin-seg-alert ${bin.segregationConflict ? 'danger' : 'warn'}"><strong>${bin.segregationConflict ? 'Segregation conflict' : 'Reserved legacy conflict'}</strong><ul>${bin.segregationIssues.map(issue => `<li>${esc(issue)}</li>`).join('')}</ul></div>`
    : '';

  const rowsHtml = bin.stock.length
    ? bin.stock.map(row => {
      const skuAbc = row.abcClass || 'C';
      const skuSg = row.storageGroup || 'general';
      const skuSgLabel = row.storageGroupLabel || 'General';
      const slotHint = row.recommendedBinCode
        ? (row.slottingAligned
          ? `<em class="slot-ok">Optimal bin</em>`
          : (Number(row.available) > 0
            ? `<em class="${row.segregationConflict ? 'slot-conflict' : 'slot-move'}">${row.segregationConflict ? 'Conflict · Move' : 'Move'} → ${esc(row.recommendedBinCode)}</em>`
            : `<em class="slot-locked">Reserved for picks · Free stock at ${esc(row.recommendedBinCode)}</em>`))
        : (row.segregationConflict ? `<em class="slot-conflict">Needs dedicated zone</em>` : '');
      return `<article class="bin-sku-card${row.segregationConflict && Number(row.available) > 0 ? ' is-conflict' : ''}">
        <div class="bin-sku-top">
          <div><strong class="bin-sku-name">${esc(row.skuCode)}</strong><small>${esc(row.skuName)}</small></div>
          <div class="bin-sku-badges"><span class="sg-tag sg-${esc(skuSg)}">${esc(skuSgLabel)}</span>${bin.slottedAbc ? `<span class="abc-tag abc-${esc(skuAbc.toLowerCase())}">Class ${esc(skuAbc)}</span>` : ''}</div>
        </div>
        <div class="bin-sku-nums">
          <span>${esc(fmtNum(row.onHand))} ${esc(row.unit)} on hand · ${esc(fmtNum(row.reserved))} reserved · ${esc(fmtNum(row.available))} ATP</span>
          ${slotHint}
        </div>
      </article>`;
    }).join('')
    : `<div class="bin-empty-note"><p>Empty bin.</p><small>Not slotted yet. Run Manual or Weekly ABC optimization to assign stock here.</small></div>`;

  const optBtn = canOptimize && movableIds.length
    ? `<button type="button" class="button primary small" data-optimize-bin-skus="${esc(movableIds.join(','))}">Optimize this bin</button>`
    : '';
  const closeBinBtn = canOptimize && totalOnHand === 0 && totalReserved === 0
    ? `<button type="button" class="button danger small" data-close-bin="${bin.id}">Close bin</button>`
    : '';

  return `<aside class="live-bin-drawer" role="region" aria-label="Bin details">
    <div class="bin-drawer-head">
      <div>
        <span class="bin-drawer-eyebrow">Bin details</span>
        <div class="bin-detail-head"><h3>${esc(bin.code)}</h3>${zoneBadge}${binGroupBadge}</div>
        <p>${esc(bin.zone)} · Aisle ${esc(bin.aisle)} · L${bin.level} · P${bin.position}${esc(distText)}</p>
      </div>
      <div class="bin-drawer-head-right">
        <strong class="live-state state-${esc(bin.state)}">${labels[bin.state] || esc(bin.state)}</strong>
        <button type="button" class="icon-button" data-close-bin-detail aria-label="Close bin details">×</button>
      </div>
    </div>
    <div class="bin-kpi-strip">
      <div><span>On hand</span><strong>${esc(fmtNum(totalOnHand))}</strong></div>
      <div><span>Reserved</span><strong>${esc(fmtNum(totalReserved))}</strong></div>
      <div><span>ATP net</span><strong>${esc(fmtNum(totalAvailable))}</strong></div>
    </div>
    <div class="bin-drawer-body">
      ${segAlertHtml}
      <h4>SKUs in bin (${bin.stock.length})</h4>
      ${rowsHtml}
    </div>
    <div class="bin-drawer-foot">
      ${closeBinBtn}
      ${optBtn}
      <button type="button" class="button secondary small" data-jump-bin-inventory="${esc(bin.code)}">View in inventory</button>
    </div>
  </aside>`;
}
