import { createServerAccount } from './server-auth.js';
import { mountServerAccount } from './server-account-ui.js';
import { mountCatalog } from './server-catalog.js';
import { maskAddress, maskPhone } from './pii-mask.js';
import { renderHandoverManifestHtml, renderShippingLabelHtml } from './dispatch-label.js';
import { expectedPackLines, verifyPackSubmission } from './pack-verify.js';
import { createScanAudio } from './scan-audio.js';
import { watchWarehouse } from './live-events.js';
import { FEATURES } from './feature-flags.js';
import { icon } from './icons.js';

const app = document.querySelector('#app');
const overlay = document.querySelector('#overlay-root');
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const fmt = value => Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: 3 });
const key = () => crypto.randomUUID().replaceAll('-', '_');
const day = () => new Date().toISOString().slice(0, 10);
const title = { overview: 'Overview', orders: 'Orders', inventory: 'Inventory', warehouse: 'Floor map', shipments: 'Shipments', reports: 'Reports' };
const routes = Object.entries(title);
const state = { view: 'overview', warehouse: 'all', floorWarehouse: null, tab: 'all', invTab: 'balances', atpFilter: 'all', atpSelected: [], shipTab: 'tracking', returnTab: 'all', reportTab: 'channels', ledgerKind: 'all', ledgerLiveStatus: 'connecting', search: '', loading: false, error: '', data: emptyData(), generation: 0, megaSaleResult: null, webhookResult: null, simulateSyncFail: false };
const account = createServerAccount();
const scanAudio = createScanAudio();
let authUI, activeDialogFocus, lastUserId = null, stopLiveWatch = null, liveWatchedWh = '', liveWatchedUser = '', liveRefreshTimer = null, liveSeenConnected = false, liveNeedsRefresh = false;
const accountHost = document.createElement('div');

function emptyData() { return { orders: [], summaries: [], balances: [], locations: [], skus: [], units: [], bins: [], receipts: [], openingBatches: [], ledger: [], signoffs: [], returns: [], abcSlotting: [], abcSchedules: [], channelReconciliation: [], syncJobs: [], heldOrders: [], cancellationMarkers: [], countProposals: [], healthMetrics: null }; }
function warehouses() {
  const assigned = account.currentUser?.warehouses || [];
  return account.currentUser?.isAdmin ? assigned : assigned.filter(row => row.role !== 'operator');
}
function redirectOperatorToScanner(user) {
  if (!user || user.isAdmin || !user.warehouses?.length || user.warehouses.some(row => row.role !== 'operator')) return false;
  location.replace(`/staff/?warehouse=${encodeURIComponent(user.warehouses[0].id)}`);
  return true;
}
function selectedWarehouses() { return state.warehouse === 'all' ? warehouses() : warehouses().filter(row => row.id === state.warehouse); }
function selectedWarehouse() { return warehouses().find(row => row.id === state.warehouse) || warehouses()[0] || null; }
function activeFloorWarehouse() {
  const list = warehouses();
  if (!list.length) return null;
  if (state.warehouse !== 'all') return list.find(row => row.id === state.warehouse) || list[0];
  if (state.floorWarehouse) {
    const chosen = list.find(row => row.id === state.floorWarehouse);
    if (chosen) return chosen;
  }
  const busyId = state.data.summaries[0]?.warehouseId || state.data.orders[0]?.warehouseId;
  return list.find(row => row.id === busyId) || list.find(row => row.id === 'hcm') || list[0];
}
function roleFor(id) { return warehouses().find(row => row.id === id)?.role || 'viewer'; }
function canManage(id = state.warehouse) { return roleFor(id) === 'manager' || Boolean(account.currentUser?.isAdmin); }
function canWrite(id = state.warehouse) {
  if (account.currentUser?.isAdmin) return true;
  if (id === 'all') return warehouses().some(row => row.role === 'manager');
  return roleFor(id) === 'manager';
}
function requestKey(form) { form.dataset.requestKey ||= key(); return form.dataset.requestKey; }
function apiPath(warehouse, suffix) { return `warehouses/${encodeURIComponent(warehouse)}/${suffix}`; }
function toast(text, error = false) {
  const host = document.querySelector('#toast-root');
  const node = document.createElement('div'); node.className = `toast ${error ? 'error' : ''}`;
  node.innerHTML = `${icon(error ? 'alert' : 'circleCheck')}<span>${esc(text)}</span>`; host.append(node); setTimeout(() => node.remove(), 5000);
}
function closeOverlay() { overlay.replaceChildren(); document.body.classList.remove('overlay-open'); activeDialogFocus?.focus?.({ preventScroll: true }); }
function openOverlay(content, type = 'modal') {
  activeDialogFocus = document.activeElement;
  overlay.innerHTML = `<div class="overlay-backdrop" data-close></div><section class="${type}" role="dialog" aria-modal="true" aria-labelledby="dialog-title" tabindex="-1">${content}</section>`;
  document.body.classList.add('overlay-open'); requestAnimationFrame(() => overlay.querySelector('input:not([type=hidden]),select,button,[tabindex]')?.focus());
}
const closeButton = `<button class="icon-button" data-close aria-label="Close dialog">${icon('close')}</button>`;
const modalHeader = (heading, note = '') => `<div class="modal-heading"><div><h2 id="dialog-title">${esc(heading)}</h2>${note ? `<p>${esc(note)}</p>` : ''}</div>${closeButton}</div>`;
const badge = status => {
  const key = ({ delivered: 'green', draft: 'amber', allocated: 'blue', picking: 'blue', picked: 'blue', packed: 'blue', dispatched: 'purple', partially_dispatched: 'amber', delivery_failed: 'red', cancelled: 'red', partially_cancelled: 'red' })[status] || 'neutral';
  return `<span class="badge ${key}"><i></i>${esc(String(status || 'unknown').replaceAll('_', ' '))}</span>`;
};
const statusPill = (label, tone = 'neutral') => `<span class="badge ${tone}"><i></i>${esc(label)}</span>`;
function navAlertCounts() {
  const orders = allOrders();
  const summaries = allSummaries();
  const held = (state.data.heldOrders || []).filter(h => h.status === 'held' && (state.warehouse === 'all' || h.warehouseId === state.warehouse));
  const proposals = (state.data.countProposals || []).filter(p => p.status === 'pending' && (state.warehouse === 'all' || p.warehouseId === state.warehouse));
  const allRetPending = (state.data.returns || []).filter(r => r.status === 'pending_approval' && (state.warehouse === 'all' || r.warehouseId === state.warehouse));
  const returnsPending = allRetPending.filter(r => r.kind !== 'lost');
  const lostPending = allRetPending.filter(r => r.kind === 'lost');
  const syncPendingOrFailed = (state.data.syncJobs || []).filter(j => ['pending', 'failed'].includes(j.status) && (state.warehouse === 'all' || j.warehouseId === state.warehouse));
  const driftRows = (state.data.channelReconciliation || []).filter(r => !r.matched && (state.warehouse === 'all' || r.warehouseId === state.warehouse));
  const reorderAlerts = summaries.filter(r => r.ipBelowReorder || r.belowReorder);
  const pendingRecs = summaries.filter(r => r.recommendation?.policyDiffers);
  return {
    orders: statusCount(orders, ['draft', 'delivery_failed', 'partially_dispatched']) + held.length,
    inventory: proposals.length + reorderAlerts.length + pendingRecs.length,
    warehouse: 0,
    shipments: returnsPending.length + lostPending.length,
    reports: syncPendingOrFailed.length + driftRows.length,
    detail: { held, proposals, returnsPending, lostPending, syncPendingOrFailed, driftRows, reorderAlerts, pendingRecs },
  };
}
function shell() {
  document.title = `OMS-WMS · ${title[state.view]}`;
  const user = account.currentUser;
  const options = warehouses().map(row => `<option value="${esc(row.id)}" ${state.warehouse === row.id ? 'selected' : ''}>${esc(row.name)} (${esc(row.id.toUpperCase())})</option>`).join('');
  const alerts = user ? navAlertCounts() : {};
  const alertCircle = count => count > 0 ? `<small class="nav-alert-badge" title="${count} pending">${count > 99 ? '99+' : count}</small>` : '';
  const showReset = Boolean(user && canWrite('all'));
  app.innerHTML = `<aside class="sidebar">
    <a class="brand" href="#overview" data-view="overview"><span class="brand-mark">${icon('box')}</span><span>OMS<span class="brand-divider">/</span>WMS</span></a>
    <nav aria-label="Main navigation">${routes.map(([keyName, label]) => `<button data-view="${keyName}" aria-label="${label}" title="${label}" class="nav-item ${state.view === keyName ? 'active' : ''}" ${state.view === keyName ? 'aria-current="page"' : ''}>${icon({ overview: 'grid', orders: 'orders', inventory: 'inventory', warehouse: 'warehouse', shipments: 'truck', reports: 'chart' }[keyName])}<span>${label}</span>${alertCircle(alerts[keyName] || 0)}</button>`).join('')}${user?.isAdmin ? `<a class="nav-item" href="/admin/">${icon('users')}<span>Staff &amp; access</span></a>` : ''}</nav>
    <div class="sidebar-bottom">${showReset ? `<button class="nav-item demo-reset-btn" type="button" data-open-demo-reset title="Reset toàn bộ dữ liệu demo về 0">${icon('refresh')}<span>Reset demo về 0</span></button>` : ''}<a class="nav-item staff-link" href="/staff/">${icon('arrow')}<span>Staff PDA Scanner</span></a></div>
  </aside><div class="nav-backdrop" data-close-nav></div><div class="main-shell"><header class="topbar"><div class="topbar-left"><button class="icon-button mobile-menu" data-menu aria-label="Open navigation">${icon('menu')}</button><h1 class="topbar-title">${title[state.view]}</h1></div><div class="topbar-actions">${user ? `<label class="select-wrap topbar-select">${icon('warehouse')}<select id="warehouse-select" aria-label="Select warehouse"><option value="all" ${state.warehouse === 'all' ? 'selected' : ''}>All warehouses</option>${options}</select></label>` : ''}${user && FEATURES.headerCsvExport ? `<button class="button secondary small" data-export>${icon('download')}Export</button>` : ''}<div id="account-host"></div></div></header>
  <main><div id="page-content">${renderPage()}</div></main></div>`;
  app.querySelector('#account-host').append(accountHost);
  if (!authUI) authUI = mountServerAccount({ host: accountHost, account, onError: error => toast(error.message, true) });
}
function signedOut() {
  return `<section class="card server-welcome"><span class="warehouse-symbol">${icon('warehouse')}</span><h2>OMS-WMS</h2><p>Log in to manage your assigned warehouses.</p><div class="server-actions"><button class="button primary" data-login>Log in</button>${FEATURES.selfServeInvitation ? `<button class="button secondary" data-invitation>Accept invitation</button>` : ''}</div></section>`;
}
function renderPage() {
  if (!account.currentUser) return signedOut();
  if (!warehouses().length) return `<section class="card server-welcome"><span class="warehouse-symbol">${icon('warehouse')}</span><h2>No warehouse assigned</h2><p>Ask an administrator to assign a warehouse.</p>${account.currentUser.isAdmin ? '<a class="button primary" href="/admin/">Staff &amp; access</a>' : ''}</section>`;
  if (state.loading && !state.data.orders.length && !state.data.summaries.length) return `<section class="card server-details"><p class="muted">Loading…</p></section>`;
  if (state.error) return `<section class="card server-details"><h2>Unable to load data</h2><p>${esc(state.error)}</p><div class="server-actions"><button class="button primary" data-reload>Try again</button><button class="button secondary" data-login>Account</button></div></section>`;
  return ({ overview, orders: ordersPage, inventory: inventoryPage, warehouse: warehousePage, shipments: shipmentsPage, reports: reportsPage })[state.view]();
}
function metric(label, value, note = '', symbol = 'box', color = 'mint', view = '') {
  const tag = view ? 'button' : 'div';
  return `<${tag} class="metric-card" ${view ? `data-view="${view}"` : ''}><div class="metric-top"><span>${esc(label)}</span><span class="metric-icon ${color}">${icon(symbol)}</span></div><strong>${esc(value)}</strong>${note ? `<div class="metric-bottom"><span class="metric-note">${esc(note)}</span>${view ? icon('right') : ''}</div>` : ''}</${tag}>`;
}
function allOrders() { return state.data.orders.filter(order => state.warehouse === 'all' || order.warehouseId === state.warehouse); }
function allSummaries() { return state.data.summaries.filter(row => state.warehouse === 'all' || row.warehouseId === state.warehouse); }
function allBalances() { return state.data.balances.filter(row => state.warehouse === 'all' || row.warehouseId === state.warehouse); }
function statusCount(orders, statusSet) { return orders.filter(row => statusSet.includes(row.status)).length; }
function overview() {
  const orders = allOrders(), summaries = allSummaries();
  const onHand = summaries.reduce((sum, row) => sum + Number(row.onHand), 0);
  const reserved = summaries.reduce((sum, row) => sum + Number(row.reserved), 0);
  const available = summaries.reduce((sum, row) => sum + Number(row.availableToIssue), 0);
  const alerts = navAlertCounts();
  const d = alerts.detail;

  const activeOrders = orders.filter(order => !['cancelled', 'partially_cancelled'].includes(order.status));
  const allocatedCount = statusCount(activeOrders, ['allocated']);
  const pickingOnlyCount = statusCount(activeOrders, ['picking']);
  const pickingCount = allocatedCount + pickingOnlyCount;
  const pickedOnlyCount = statusCount(activeOrders, ['picked']);
  const packedOnlyCount = statusCount(activeOrders, ['packed']);
  const packingCount = pickedOnlyCount + packedOnlyCount;
  const dispatchedCount = statusCount(activeOrders, ['dispatched', 'partially_dispatched']);
  const deliveredCount = statusCount(activeOrders, ['delivered']);
  const inProgressCount = pickingCount + packingCount + dispatchedCount;
  const handledCount = inProgressCount + deliveredCount;
  const pendingCount = statusCount(activeOrders, ['draft', 'delivery_failed']) + d.held.length;
  const totalTrackable = handledCount + pendingCount;
  const trackPct = totalTrackable === 0 ? 100 : Math.round((handledCount / totalTrackable) * 100);

  let trackTone = 'green';
  let trackStatus = 'All handled';
  if (totalTrackable === 0) {
    trackTone = 'neutral';
    trackStatus = 'No active orders';
  } else if (pendingCount === 0) {
    trackTone = 'green';
    trackStatus = 'All handled';
  } else if (trackPct >= 70) {
    trackTone = 'amber';
    trackStatus = `${pendingCount} unhandled`;
  } else {
    trackTone = 'red';
    trackStatus = `${pendingCount} backlog`;
  }

  const pickingJump = allocatedCount >= pickingOnlyCount ? 'allocated' : 'picking';
  const packingJump = packedOnlyCount >= pickedOnlyCount ? 'packed' : 'picked';
  const subReadout = deliveredCount > 0
    ? `${fmt(inProgressCount)} in progress · ${fmt(deliveredCount)} completed`
    : `${fmt(inProgressCount)} in progress`;
  const pendingChipClass = pendingCount > 0 ? (trackTone === 'red' ? 'chip-danger' : 'chip-warn') : '';

  const orderTrackerCard = `<article class="card tracker-card tone-${trackTone}">
    <div class="tracker-head">
      <div class="tracker-title-wrap">
        <span class="metric-icon tracker-icon">${icon('orders')}</span>
        <div>
          <h2>Orders &amp; fulfillment</h2>
          <small class="tracker-sub">${esc(subReadout)}</small>
        </div>
      </div>
      <div class="tracker-head-right">
        <span class="badge ${trackTone}"><i></i>${esc(trackStatus)}</span>
        <button class="text-button" data-view="orders">Track orders ${icon('arrow')}</button>
      </div>
    </div>
    <div class="tracker-body">
      <div class="tracker-numbers">
        <div class="tracker-count"><strong>${fmt(handledCount)}</strong><span>/ ${fmt(totalTrackable)} orders</span></div>
        <strong class="tracker-pct">${totalTrackable === 0 ? '—' : `${trackPct}%`}</strong>
      </div>
      <div class="tracker-bar" role="progressbar" aria-valuenow="${totalTrackable === 0 ? 0 : trackPct}" aria-valuemin="0" aria-valuemax="100">
        <i style="width:${totalTrackable === 0 ? 0 : Math.max(trackPct > 0 ? 4 : 0, trackPct)}%"></i>
      </div>
      <div class="tracker-stages">
        <button type="button" class="tracker-chip" data-jump-view="orders" data-jump-order-tab="${pickingJump}"><span>Picking</span><strong>${fmt(pickingCount)}</strong></button>
        <button type="button" class="tracker-chip" data-jump-view="orders" data-jump-order-tab="${packingJump}"><span>Packing</span><strong>${fmt(packingCount)}</strong></button>
        <button type="button" class="tracker-chip" data-jump-view="orders" data-jump-order-tab="dispatched"><span>Dispatched</span><strong>${fmt(dispatchedCount)}</strong></button>
        <button type="button" class="tracker-chip ${pendingChipClass}" data-jump-view="orders" data-jump-order-tab="all"><span>Unhandled / Held</span><strong>${fmt(pendingCount)}</strong></button>
      </div>
    </div>
  </article>`;

  const stockHeroCard = `<article class="card stock-hero-card">
    <div class="card-heading">
      <h2>On hand</h2>
      <button class="text-button" data-view="inventory">Inventory ${icon('arrow')}</button>
    </div>
    <div class="stock-hero-body">
      <div class="stock-hero-top">
        <strong class="stock-hero-total">${fmt(onHand)}</strong>
        <span class="metric-icon blue">${icon('inventory')}</span>
      </div>
      <div class="stock-hero-split">
        <div><strong>${fmt(reserved)}</strong><span>Reserved</span></div>
        <div><strong>${fmt(available)}</strong><span>ATP net</span></div>
      </div>
    </div>
  </article>`;

  const orderAttention = orders.filter(order => ['draft', 'delivery_failed', 'partially_dispatched'].includes(order.status)).slice(0, 4);
  const attentionRows = [
    ...(d.held.length ? [`<button class="capacity-row" data-jump-view="orders"><div><strong>Unmapped SKU orders</strong><small>${d.held.length} pending</small></div><span class="nav-alert-badge">${d.held.length}</span></button>`] : []),
    ...(d.proposals.length ? [`<button class="capacity-row" data-jump-view="inventory" data-jump-sub="approvals"><div><strong>Count &amp; shortage approvals</strong><small>${d.proposals.length} pending</small></div><span class="nav-alert-badge">${d.proposals.length}</span></button>`] : []),
    ...(d.pendingRecs.length ? [`<button class="capacity-row" data-jump-view="inventory" data-jump-sub="atp" data-jump-atp="pending"><div><strong>Đề xuất tồn kho chờ duyệt</strong><small>${d.pendingRecs.length} SKU</small></div><span class="nav-alert-badge">${d.pendingRecs.length}</span></button>`] : []),
    ...(d.reorderAlerts.length ? [`<button class="capacity-row" data-jump-view="inventory" data-jump-sub="atp" data-jump-atp="reorder"><div><strong>Reorder alerts (IP ≤ ROP)</strong><small>${d.reorderAlerts.length} SKUs</small></div><span class="nav-alert-badge">${d.reorderAlerts.length}</span></button>`] : []),
    ...(d.returnsPending.length ? [`<button class="capacity-row" data-jump-view="shipments" data-jump-sub="returns" data-jump-ret="pending"><div><strong>3PL returns pending approval</strong><small>${d.returnsPending.length} pending</small></div><span class="nav-alert-badge">${d.returnsPending.length}</span></button>`] : []),
    ...(d.lostPending.length ? [`<button class="capacity-row" data-jump-view="shipments" data-jump-sub="returns" data-jump-ret="pending"><div><strong>Lost goods pending approval</strong><small>${d.lostPending.length} pending</small></div><span class="nav-alert-badge">${d.lostPending.length}</span></button>`] : []),
    ...((d.syncPendingOrFailed.length + d.driftRows.length) ? [`<button class="capacity-row" data-jump-view="reports" data-jump-sub="channels"><div><strong>Channel sync &amp; ATP drift</strong><small>${d.syncPendingOrFailed.length + d.driftRows.length} pending</small></div><span class="nav-alert-badge">${d.syncPendingOrFailed.length + d.driftRows.length}</span></button>`] : []),
    ...orderAttention.map(order => `<button class="capacity-row" data-order="${esc(order.id)}"><div><strong>${esc(order.code)} · ${esc(maskPhone(order.customerName))}</strong><small>${esc(order.status.replaceAll('_', ' '))} · ${esc(order.warehouseId.toUpperCase())}</small></div>${icon('right')}</button>`),
  ];
  const totalAttention = alerts.orders + alerts.inventory + alerts.shipments + alerts.reports;
  return `<section class="overview-grid">${orderTrackerCard}${stockHeroCard}</section>
    <section class="overview-grid"><div class="card performance-card"><div class="card-heading"><h2>Order pipeline</h2><button class="text-button" data-view="orders">All orders ${icon('arrow')}</button></div>${pipeline(orders)}</div><div class="card"><div class="card-heading"><h2>Needs attention <span class="count-pill ${totalAttention ? 'pill-amber' : ''}">${totalAttention}</span></h2><button class="text-button" data-view="orders">Review ${icon('arrow')}</button></div>${attentionRows.length ? attentionRows.join('') : `<div class="empty-state">All clear.</div>`}</div></section>`;
}
function recentOrderTable(rows) {
  return `<div class="table-scroll"><table><thead><tr><th>Order / Customer</th><th>Items</th><th>Status</th><th>WH</th><th></th></tr></thead><tbody>${rows.length ? rows.map(row => {
    const units = row.lines.reduce((sum, line) => sum + Number(line.quantity), 0);
    return `<tr><td><button class="order-cell" data-order="${esc(row.id)}"><span class="customer-avatar">${esc((row.customerName || row.code).slice(0, 2).toUpperCase())}</span><span><strong>${esc(row.code)}</strong><small>${esc(maskPhone(row.customerName))}</small></span></button></td><td>${row.lines.length} · ${fmt(units)}</td><td>${badge(row.status)}</td><td><span class="warehouse-code">${esc(row.warehouseId.toUpperCase())}</span></td><td><button class="icon-button row-arrow" data-order="${esc(row.id)}" aria-label="Open ${esc(row.code)}">${icon('right')}</button></td></tr>`;
  }).join('') : `<tr><td colspan="5"><div class="empty-state">No orders found.</div></td></tr>`}</tbody></table></div>`;
}
function pipeline(orders) {
  const phases = [['Picking', ['allocated', 'picking']], ['Packing', ['picked', 'packed']], ['Dispatched', ['dispatched', 'partially_dispatched']], ['Delivered', ['delivered']]];
  const max = Math.max(1, ...phases.map(([, statuses]) => statusCount(orders, statuses)));
  return `<div class="horizontal-chart">${phases.map(([label, statuses]) => { const count = statusCount(orders, statuses); return `<div><span>${label}</span><div><i style="width:${Math.max(count ? 4 : 0, count / max * 100)}%"></i></div><strong>${count}</strong></div>`; }).join('')}</div>`;
}
function stockOverview(rows) {
  const hand = rows.reduce((sum, row) => sum + Number(row.onHand), 0), reserved = rows.reduce((sum, row) => sum + Number(row.reserved), 0), available = rows.reduce((sum, row) => sum + Number(row.availableToIssue), 0);
  return `<div class="stock-summary"><div><strong>${fmt(hand)}</strong><span>On hand</span></div><div><strong>${fmt(reserved)}</strong><span>Reserved</span></div><div><strong>${fmt(available)}</strong><span>ATP net</span></div></div>`;
}
function warehouseName(id) { return warehouses().find(row => row.id === id)?.name || id || '—'; }
function orderTable(rows) {
  return `<div class="table-scroll"><table><thead><tr><th>Order / Customer</th><th>Destination</th><th>Items</th><th>Reserved</th><th>Status</th><th>WH</th><th></th></tr></thead><tbody>${rows.length ? rows.map(row => {
    const units = row.lines.reduce((sum, line) => sum + Number(line.quantity), 0), held = row.lines.reduce((sum, line) => sum + Number(line.reserved), 0);
    return `<tr><td><button class="order-cell" data-order="${esc(row.id)}"><span class="customer-avatar">${esc((row.customerName || row.code).slice(0, 2).toUpperCase())}</span><span><strong>${esc(row.code)}</strong><small>${esc(maskPhone(row.customerName))}</small></span></button></td><td>${esc(maskAddress(row.shipTo))}<small class="cell-sub">${new Date(row.createdAt).toLocaleDateString()}</small></td><td>${row.lines.length} · ${fmt(units)}</td><td>${fmt(held)}</td><td>${badge(row.status)}</td><td><span class="warehouse-code">${esc(row.warehouseId.toUpperCase())}</span></td><td><button class="icon-button row-arrow" data-order="${esc(row.id)}" aria-label="Open ${esc(row.code)}">${icon('right')}</button></td></tr>`;
  }).join('') : `<tr><td colspan="7"><div class="empty-state">No orders found.</div></td></tr>`}</tbody></table></div>`;
}
function visibleOrders() {
  const q = state.search.toLowerCase();
  const activeTab = state.tab === 'delivered' ? 'all' : state.tab;
  return allOrders().filter(row => (activeTab === 'all' || row.status === activeTab) && (!q || `${row.code} ${row.customerName} ${row.shipTo} ${row.reference}`.toLowerCase().includes(q)));
}
function searchBar(placeholder, actionsHtml = '') {
  return `<div class="table-tools compact-tools"><span class="table-search">${icon('search')}<input id="record-search" type="search" value="${esc(state.search)}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}"></span>${actionsHtml ? `<div class="inventory-actions">${actionsHtml}</div>` : ''}</div>`;
}
function tabs(items, active = state.tab, attr = 'data-tab') {
  return `<div class="tabs" role="tablist">${items.map(([id, label, count, tone]) => `<button role="tab" aria-selected="${active === id}" class="${active === id ? 'selected' : ''}" ${attr}="${esc(id)}">${esc(label)}${count !== undefined ? `<span class="${tone ? `pill-${tone}` : ''}">${count}</span>` : ''}</button>`).join('')}</div>`;
}
function ordersPage() {
  const rows = visibleOrders(), all = allOrders();
  const hasDraft = statusCount(all, ['draft']) > 0;
  const phases = [...(hasDraft ? ['draft'] : []), 'allocated', 'picking', 'picked', 'packed', 'dispatched', 'cancelled'];
  const activeTab = (state.tab === 'all' || phases.includes(state.tab)) ? state.tab : 'all';
  const canImportCsv = canWrite();
  const canExpire = canManage() && state.warehouse !== 'all';
  const held = (state.data.heldOrders || []).filter(h => h.status === 'held' && (state.warehouse === 'all' || h.warehouseId === state.warehouse));
  const heldCard = held.length ? `<section class="card"><div class="card-heading"><h2>Held orders · Unmapped SKU <span class="badge amber"><i></i>${held.length}</span></h2></div><div class="table-scroll"><table><thead><tr><th>Channel / Order</th><th>Customer</th><th>Unmapped SKUs</th><th>Priority</th><th></th></tr></thead><tbody>${held.map(h => `<tr><td><strong>${esc(h.externalOrderId)}</strong><small class="cell-sub">${esc(h.platform.toUpperCase())} · ${esc(h.shopName)}</small></td><td>${esc(maskPhone(h.customerName))}</td><td>${(h.payloadLines || []).map(l => `<code>${esc(l.channelSku)}</code> ×${esc(l.quantity)}`).join(', ')}</td><td>${esc(h.priority)}</td><td>${canManage(h.warehouseId) ? `<button class="button primary small" type="button" data-map-held-sku="${esc(h.payloadLines?.[0]?.channelSku || '')}" data-map-held-account="${esc(h.accountId)}" data-map-held-wh="${esc(h.warehouseId)}">Map SKU</button>` : ''}</td></tr>`).join('')}</tbody></table></div></section>` : '';
  const actions = `${canImportCsv ? `<button class="button secondary small" type="button" data-open-import-orders>${icon('download')}Import XLSX/CSV</button>` : ''}${canExpire ? `<button class="button secondary small" type="button" data-release-expired>Release expired</button>` : ''}`;
  return `${heldCard}<section class="card">${tabs([['all', 'All', all.length], ...phases.map(value => [value, value.replaceAll('_', ' '), statusCount(all, [value])])], activeTab)}${searchBar('Search order, customer or address…', actions)}${orderTable(rows)}</section>`;
}
function visibleBalances() {
  const q = state.search.toLowerCase();
  return allBalances().filter(row => !q || `${row.skuCode} ${row.location.code} ${row.location.kind} ${warehouseName(row.warehouseId)}`.toLowerCase().includes(q));
}
function inventoryPage() {
  const rows = visibleBalances(), summary = allSummaries();
  const hand = summary.reduce((sum, row) => sum + Number(row.onHand), 0), reserved = summary.reduce((sum, row) => sum + Number(row.reserved), 0), available = summary.reduce((sum, row) => sum + Number(row.availableToIssue), 0);
  const alerts = summary.filter(row => row.ipBelowReorder || row.belowReorder);
  const proposals = (state.data.countProposals || []).filter(p => state.warehouse === 'all' || p.warehouseId === state.warehouse);
  const pendingProps = proposals.filter(p => p.status === 'pending').length;
  const pendingRecs = summary.filter(row => row.recommendation?.policyDiffers);
  const alertNote = alerts.length ? `<div class="info-note warning compact-banner">${icon('alert')}<span><strong>Reorder alert:</strong> ${alerts.map(row => `${esc(row.skuCode)} (IP ${fmt(row.inventoryPosition ?? row.availableToIssue)} ≤ ${fmt(row.reorderPoint)} → +${fmt(row.ipSuggestedOrderQty ?? row.suggestedOrderQty)} ${esc(row.unit)})`).join(' · ')}</span></div>` : '';
  const invActions = `${canWrite() ? `<button class="button secondary small" data-stock-form="receipt">Receive</button><button class="button secondary small" data-stock-form="transfer">Transfer</button>` : ''}${canManage() ? `<button class="button secondary small" data-stock-form="count">Cycle count</button><button class="button secondary small" data-stock-form="adjustment">Adjust</button><button class="button secondary small" data-stock-form="policy">Policy</button>` : ''}`;

  const subTabs = [
    ['balances', 'Balances', rows.length],
    ...(FEATURES.inventoryPositionPanel ? [['atp', 'ATP & Reorder', alerts.length ? `${alerts.length}!` : (pendingRecs.length || summary.length), (alerts.length || pendingRecs.length) ? 'amber' : '']] : []),
    ['approvals', 'Approvals', pendingProps || proposals.length, pendingProps ? 'amber' : ''],
    ...(FEATURES.pilotOpeningStock ? [['opening', 'Opening stock', state.data.openingBatches.length]] : []),
  ];
  const active = subTabs.some(([id]) => id === state.invTab) ? state.invTab : 'balances';

  let body = '';
  if (active === 'balances') {
    body = `${searchBar('Search SKU, bin or location…', invActions)}<div class="table-scroll"><table><thead><tr><th>SKU</th><th>Location</th><th>On hand</th><th>Reserved</th><th>Available</th><th>Rev</th></tr></thead><tbody>${rows.length ? rows.map(row => `<tr><td><strong>${esc(row.skuCode)}</strong><small class="cell-sub">${esc(row.skuName || '')}</small></td><td>${esc(row.location.code)}<small class="cell-sub">${esc(row.location.kind)} · ${esc(row.warehouseId.toUpperCase())}</small></td><td>${fmt(row.onHand)} ${esc(row.unit)}</td><td>${fmt(row.reserved)}</td><td><strong>${fmt(row.availableToIssue)}</strong></td><td>${row.revision}</td></tr>`).join('') : `<tr><td colspan="6"><div class="empty-state">No inventory balances found.</div></td></tr>`}</tbody></table></div>`;
  } else if (active === 'atp') {
    const canManageAny = canManage() || warehouses().some(w => canManage(w.id));
    const q = state.search.toLowerCase();
    const appliedRecs = summary.filter(row => row.recommendation?.policyApplied);
    const atpFilter = ['all', 'pending', 'reorder', 'applied'].includes(state.atpFilter) ? state.atpFilter : 'all';
    const atpPool = atpFilter === 'pending' ? pendingRecs
      : atpFilter === 'reorder' ? alerts
      : atpFilter === 'applied' ? appliedRecs
      : summary;
    const atpRows = atpPool.filter(row => !q || `${row.skuCode} ${row.skuName || ''} ${row.warehouseId} ${row.recommendation?.abcClass || ''}`.toLowerCase().includes(q));
    const validSelKeys = new Set(summary.filter(row => canManage(row.warehouseId)).map(row => `${row.warehouseId}:${row.skuId}`));
    const selectedKeys = state.atpSelected.filter(k => validSelKeys.has(k));
    const selectedSet = new Set(selectedKeys);
    const manageableVisible = atpRows.filter(row => canManage(row.warehouseId));
    const allVisibleSelected = manageableVisible.length > 0 && manageableVisible.every(row => selectedSet.has(`${row.warehouseId}:${row.skuId}`));

    const filterTabs = summary.length ? `<div class="atp-filter-bar">${tabs([
      ['all', 'All', summary.length],
      ['pending', 'Pending decision', pendingRecs.length, pendingRecs.length ? 'amber' : ''],
      ['reorder', 'Reorder needed', alerts.length, alerts.length ? 'red' : ''],
      ['applied', 'Applied', appliedRecs.length],
    ], atpFilter, 'data-atp-filter')}</div>` : '';

    const bulkActions = canManageAny
      ? `${selectedKeys.length
        ? `<button class="button primary small" type="button" data-apply-selected-recs>Approve selected (${selectedKeys.length})</button><button class="button secondary small" type="button" data-clear-atp-sel>Clear</button>`
        : (pendingRecs.length ? `<button class="button primary small" type="button" data-apply-all-recs>Approve all (${pendingRecs.length})</button>` : '')
      }<button class="button secondary small" type="button" data-stock-form="policy">Bulk policy &amp; ABC</button>`
      : '';
    const atpTools = summary.length
      ? searchBar('Search SKU, name or ABC…', bulkActions)
      : (canManageAny ? `<div class="table-tools compact-tools"><strong>ATP &amp; Inventory Position</strong><div class="inventory-actions">${bulkActions}</div></div>` : '');
    const recBanner = pendingRecs.length
      ? `<div class="info-note rec-banner">${icon('check')}<span><strong>System recommendations ready:</strong> Safety stock, Reorder Point (ROP), Target stock, and projected ATP are calculated automatically for ${pendingRecs.length} SKU(s). Select SKUs, apply per row, or bulk-apply by ABC tier.</span></div>`
      : '';
    body = `${filterTabs}${atpTools}${recBanner}${atpRows.length ? `<div class="table-scroll"><table class="atp-table"><thead><tr><th class="col-check">${canManageAny ? `<input type="checkbox" data-atp-select-all aria-label="Select all visible SKUs" ${allVisibleSelected ? 'checked' : ''}>` : ''}</th><th>SKU</th><th>On hand</th><th>Safety</th><th>ATP</th><th>IP</th><th>ROP / Target</th><th>Status</th><th>Decision</th></tr></thead><tbody>${atpRows.map(row => {
      const rec = row.recommendation;
      const differs = Boolean(rec?.policyDiffers);
      const abc = rec?.abcClass || 'C';
      const selKey = `${row.warehouseId}:${row.skuId}`;
      const velocityNote = rec && Number(rec.avgDailyDemand) > 0 ? ` · ~${fmt(rec.avgDailyDemand)}/day` : '';
      const safetyHint = differs ? `<small class="rec-hint">Rec: ${fmt(rec.safetyStock)}</small>` : '';
      const atpHint = differs && Number(rec.projectedAtp) !== Number(row.availableToIssue) ? `<small class="rec-hint">→ ${fmt(rec.projectedAtp)}</small>` : '';
      const ropHint = differs ? `<small class="rec-hint">Rec: ${fmt(rec.reorderPoint)} / ${fmt(rec.targetStock)}</small>` : '';
      const statusCell = (row.ipBelowReorder || row.belowReorder)
        ? statusPill(`+${fmt(row.ipSuggestedOrderQty || row.suggestedOrderQty)} ${row.unit}`, 'amber')
        : (differs && !rec.policyConfigured ? statusPill('Pending decision', 'blue') : statusPill('Healthy', 'green'));
      const decisionCell = canManage(row.warehouseId)
        ? (differs
          ? `<div class="row-actions"><button class="button primary small" type="button" data-apply-rec-sku="${row.skuId}" data-rec-wh="${esc(row.warehouseId)}">Apply</button><button class="button secondary small" type="button" data-review-policy-sku="${row.skuId}" data-rec-wh="${esc(row.warehouseId)}">Edit</button></div>`
          : `<div class="row-actions"><button class="button secondary small" type="button" data-review-policy-sku="${row.skuId}" data-rec-wh="${esc(row.warehouseId)}">Edit</button></div>`)
        : `<small class="muted">—</small>`;
      return `<tr><td class="col-check">${canManage(row.warehouseId) ? `<input type="checkbox" data-atp-check="${esc(selKey)}" ${selectedSet.has(selKey) ? 'checked' : ''} aria-label="Select ${esc(row.skuCode)}">` : ''}</td><td><div class="sku-head"><strong>${esc(row.skuCode)}</strong><span class="abc-tag abc-${esc(abc.toLowerCase())}">${esc(abc)}</span></div><small class="cell-sub sku-sub">${esc(row.skuName || '')}${velocityNote} · ${esc(row.warehouseId.toUpperCase())}</small></td><td><strong>${fmt(row.onHand)}</strong><small class="cell-sub">${fmt(row.reserved)} reserved</small></td><td>${fmt(row.safetyStock)}${safetyHint}</td><td><strong>${fmt(row.availableToIssue)}</strong>${atpHint}</td><td><strong>${fmt(row.inventoryPosition)}</strong></td><td>${fmt(row.reorderPoint)} / ${fmt(row.targetStock)}${ropHint}</td><td>${statusCell}</td><td>${decisionCell}</td></tr>`;
    }).join('')}</tbody></table></div><div class="table-footnote">System formula: Safety = Z × σ × √Lead time · ROP = Daily demand × Lead time + Safety · ATP = Sellable − Reserved − Safety</div>` : `<div class="empty-state">${summary.length ? 'No matching SKUs for this filter.' : 'No stocked SKUs in this warehouse yet. Receive stock or select a warehouse with active inventory to view automated ATP & ROP recommendations.'}</div>`}`;
  } else if (active === 'approvals') {
    const appAct = canManage() ? `<div class="table-tools compact-tools"><strong>Count &amp; shortage approvals</strong><div class="inventory-actions"><button class="button secondary small" data-stock-form="count">Cycle count</button><button class="button secondary small" data-stock-form="adjustment">Adjust</button></div></div>` : '';
    body = `${appAct}${proposals.length ? `<div class="table-scroll"><table><thead><tr><th>SKU / Bin</th><th>Source</th><th>System</th><th>Counted</th><th>Variance</th><th>By</th><th>Status</th><th>Decision</th></tr></thead><tbody>${proposals.slice(0, 20).map(p => `<tr><td><strong>${esc(p.skuCode)}</strong><small class="cell-sub">${esc(p.locationCode)} · ${esc(p.warehouseId.toUpperCase())}</small></td><td>${statusPill(p.source === 'picking_shortage' ? 'Picking shortage' : 'Blind count', p.source === 'picking_shortage' ? 'red' : 'blue')}</td><td>${fmt(p.systemQty)}</td><td>${fmt(p.countedQty)}</td><td><strong>${Number(p.varianceQty) > 0 ? '+' : ''}${fmt(p.varianceQty)}</strong></td><td>${esc(p.submittedBy)}</td><td>${statusPill(p.status, p.status === 'approved' ? 'green' : p.status === 'rejected' ? 'red' : 'amber')}</td><td>${p.status === 'pending' && canManage(p.warehouseId) ? `<button class="button primary small" type="button" data-review-proposal="${p.id}" data-proposal-wh="${esc(p.warehouseId)}" data-proposal-approve="1">Approve</button> <button class="button danger small" type="button" data-review-proposal="${p.id}" data-proposal-wh="${esc(p.warehouseId)}" data-proposal-approve="0">Reject</button>` : `<small class="muted">${esc(p.reviewedBy || '—')}</small>`}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-state">No pending approvals.</div>`}`;
  } else if (active === 'opening') {
    body = openingBalancePanel();
  }

  return `<section class="metric-grid">${metric('Active SKUs', fmt(summary.length), '', 'box', 'mint')}${metric('On hand', fmt(hand), '', 'inventory', 'blue')}${metric('Reserved', fmt(reserved), '', 'orders', 'sand')}${metric('ATP net', fmt(available), '', 'check', 'lilac')}</section>${alertNote}<section class="card"><div class="subtab-bar">${tabs(subTabs, active, 'data-inv-tab')}</div>${body}</section>`;
}
function openingBalancePanel() {
  const warehouse = selectedWarehouse();
  const canImport = warehouse && state.warehouse !== 'all' && canManage(warehouse.id);
  const form = canImport ? `<form class="catalog-form opening-upload" data-opening-upload data-warehouse="${esc(warehouse.id)}"><label>Batch code<input name="code" required maxlength="80" placeholder="OPENING-2026-01"></label><label>Opening stock CSV<input name="file" type="file" accept=".csv,text/csv" required></label><button class="button primary" type="submit">Stage CSV</button></form>` : `<p class="table-footnote">Select one warehouse to stage opening stock.</p>`;
  const rows = state.data.openingBatches;
  const table = rows.length ? `<div class="table-scroll"><table><thead><tr><th>Batch</th><th>Source</th><th>Rows</th><th>Status</th><th>SKUs</th><th>WH</th><th></th></tr></thead><tbody>${rows.map(row => `<tr><td><strong>${esc(row.code)}</strong></td><td>${esc(row.sourceFilename)}<small class="cell-sub">${esc(row.sourceSha256.slice(0, 12))}…</small></td><td>${row.lineCount}</td><td>${badge(row.status)}</td><td>${row.skuTotals.length}</td><td><span class="warehouse-code">${esc(row.warehouseId.toUpperCase())}</span></td><td>${row.status === 'draft' && canManage(row.warehouseId) ? `<button class="button secondary small" data-reconcile-opening="${row.id}" data-warehouse="${esc(row.warehouseId)}">Reconcile</button> <button class="button danger small" data-cancel-opening="${row.id}" data-warehouse="${esc(row.warehouseId)}">Cancel</button>` : ''}${row.status === 'reconciled' && canManage(row.warehouseId) ? `<button class="button primary small" data-post-opening="${row.id}" data-warehouse="${esc(row.warehouseId)}">Post</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-state">No opening batches.</div>`;
  return `${form}${table}`;
}
function receiptTable() {
  const rows = state.data.receipts;
  return rows.length ? `<div class="compact-list">${rows.slice(0, 8).map(row => `<div class="task-row"><span>${icon('download')}</span><div><strong>${esc(row.code)} · ${esc(row.status)}</strong><small>${row.lines.length} SKU · ${new Date(row.createdAt).toLocaleDateString()}</small></div>${row.status === 'draft' && canWrite(row.warehouseId) ? `<button class="button secondary small" data-post-receipt="${esc(row.id)}">Post</button>` : ''}</div>`).join('')}</div>` : `<div class="empty-state">No receipts yet.</div>`;
}
const LEDGER_KIND_LABELS = {
  opening_balance: 'Tồn đầu kỳ',
  receipt: 'Nhập kho',
  transfer: 'Chuyển ô (Transfer)',
  adjustment: 'Điều chỉnh tồn',
  count: 'Kiểm kê định kỳ',
  return_restock: 'Tái nhập hàng hoàn',
  return_damaged: 'Hàng hoàn hư hỏng',
  lost_goods: 'Hàng thất lạc',
  order_reserve: 'Giữ tồn cho đơn',
  order_pick: 'Lấy hàng ra Staging',
  order_dispatch: 'Xuất kho đơn hàng',
  order_release: 'Nhả giữ tồn',
  reserve: 'Giữ tồn thủ công',
  release: 'Nhả giữ thủ công',
};
function formatLedgerTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('vi-VN', { hour12: false, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function ledgerTable(rows) {
  return rows.length ? `<div class="ledger-list">${rows.map(row => {
    const label = LEDGER_KIND_LABELS[row.kind] || row.kind.replaceAll('_', ' ');
    const delta = Number(row.onHandDelta);
    const resDelta = Number(row.reservedDelta || 0);
    const deltaText = delta !== 0
      ? `${delta > 0 ? '+' : ''}${fmt(delta)} ${esc(row.unit || '')}`
      : (resDelta !== 0 ? `Giữ ${resDelta > 0 ? '+' : ''}${fmt(resDelta)} ${esc(row.unit || '')}` : `0 ${esc(row.unit || '')}`);
    return `<div class="activity-row"><span>${icon(row.kind === 'receipt' || row.kind === 'return_restock' || row.kind === 'opening_balance' ? 'download' : 'inventory')}</span><div><strong>${esc(label)} · ${esc(row.skuCode)}</strong><p>${esc(row.reason || 'Giao dịch kho')} · ${esc(row.locationCode || row.reference || '')}${row.actor ? ` · ${esc(row.actor)}` : ''}</p><small class="cell-sub">🕒 ${esc(formatLedgerTime(row.createdAt))}</small></div><small>${deltaText}</small></div>`;
  }).join('')}</div>` : `<div class="empty-state">Không có bút toán sổ cái nào khớp bộ lọc.</div>`;
}
function warehousePage() {
  const row = activeFloorWarehouse();
  if (!row) return `<section class="card server-details"><h2>No warehouse assigned</h2></section>`;
  const signoffCard = FEATURES.shiftSignoff && canManage(row.id) ? `<section class="card"><div class="card-heading"><h2>Shift sign-off</h2></div><div class="settings-body"><form data-shift-preview data-warehouse="${esc(row.id)}" class="catalog-form"><label>Date<input type="date" name="shiftDate" value="${day()}" required></label><label>Shift<input name="shiftCode" value="DAY" maxlength="40" required></label><label>Phase<select name="phase"><option value="opening">Opening</option><option value="closing">Closing</option></select></label><button class="button secondary" type="submit">Preview</button></form><div data-shift-result></div></div></section>` : '';
  return `<div class="wh-pill-bar">${warehouses().map(item => `<button data-select-floor-warehouse="${esc(item.id)}" class="wh-pill ${item.id === row.id ? 'selected' : ''}">${icon('warehouse')}<span>${esc(item.name)}</span><small>${esc(item.id.toUpperCase())}</small></button>`).join('')}</div><div id="warehouse-catalog"></div>${signoffCard}`;
}
function shipmentsPage() {
  const q = state.search.toLowerCase();
  const processingStatuses = ['allocated', 'picking', 'picked', 'packed'];
  const statusList = [...processingStatuses, 'dispatched'];
  const all = allOrders()
    .flatMap(order => order.shipments.map(shipment => ({ ...shipment, order })))
    .filter(row => statusList.includes(row.status));
  const processingCount = statusCount(all, processingStatuses);
  const dispatchedCount = statusCount(all, ['dispatched']);
  const activeTab = ['all', 'processing', 'dispatched'].includes(state.tab) ? state.tab : 'all';
  const rows = all.filter(row => {
    const matchesTab = activeTab === 'all'
      || (activeTab === 'processing' ? processingStatuses.includes(row.status) : row.status === activeTab);
    return matchesTab && (!q || `${row.id} ${row.order.code} ${row.carrier} ${row.trackingReference}`.toLowerCase().includes(q));
  });
  const dispatched = rows.filter(row => row.status === 'dispatched');
  const canReturn = canWrite();
  const retAll = state.data.returns.filter(row => state.warehouse === 'all' || row.warehouseId === state.warehouse);
  const pendingApproval = retAll.filter(r => r.status === 'pending_approval');
  const awaitingStaffQc = retAll.filter(r => r.kind !== 'lost' && (r.status === 'received' || r.status === 'rejected'));
  const completedLedger = retAll.filter(r => r.status === 'inspected' || r.status === 'rejected');
  const approvedCount = retAll.filter(r => r.status === 'inspected').length;
  const lostCount = retAll.filter(r => r.kind === 'lost').length;
  const pendingCount = pendingApproval.length;
  const active = state.shipTab === 'returns' ? 'returns' : 'tracking';
  const defaultRetTab = pendingCount > 0 ? 'pending' : 'all';
  const retFilter = ['pending', 'staff_qc', 'ledger', 'all'].includes(state.returnTab) ? state.returnTab : defaultRetTab;
  const retRows = retFilter === 'pending' ? pendingApproval
    : retFilter === 'staff_qc' ? awaitingStaffQc
    : retFilter === 'ledger' ? completedLedger
    : retAll;
  const pdaWh = state.warehouse !== 'all' ? state.warehouse : (activeFloorWarehouse()?.id || 'hcm');

  let body = '';
  if (active === 'tracking') {
    const actions = dispatched.length ? `<button class="button secondary small" type="button" data-print-handover>Handover manifest</button>` : '';
    const shipTabs = [
      ['all', 'All', all.length],
      ['processing', 'Processing', processingCount],
      ['dispatched', 'dispatched', dispatchedCount],
    ];
    body = `${tabs(shipTabs, activeTab)}${searchBar('Search shipment, order, carrier or tracking…', actions)}<div class="table-scroll"><table><thead><tr><th>Shipment</th><th>Order / Customer</th><th>Pkgs</th><th>Carrier</th><th>Tracking</th><th>Status</th><th></th></tr></thead><tbody>${rows.length ? rows.map(row => `<tr><td><strong>${esc(row.id.slice(0, 8).toUpperCase())}</strong></td><td><button class="order-cell" data-order="${esc(row.order.id)}"><span><strong>${esc(row.order.code)}</strong><small>${esc(maskPhone(row.order.customerName))}</small></span></button></td><td>${row.packageCount || '—'}</td><td>${esc(row.carrier || '—')}</td><td>${esc(row.trackingReference || '—')}</td><td>${badge(row.status)}</td><td><button class="button secondary small" data-order="${esc(row.order.id)}">Open</button></td></tr>`).join('') : `<tr><td colspan="7"><div class="empty-state">No shipments found.</div></td></tr>`}</tbody></table></div>`;
  } else {
    const retSubTabs = tabs([
      ['pending', 'Pending approval', pendingApproval.length, pendingApproval.length ? 'amber' : ''],
      ['staff_qc', 'Awaiting Staff QC', awaitingStaffQc.length],
      ['ledger', 'Approved ledger', completedLedger.length],
      ['all', 'All', retAll.length],
    ], retFilter, 'data-return-tab');
    const canReportLost = canManage() || (state.warehouse === 'all' && (state.user?.warehouses || []).some(w => w.role === 'manager'));
    const retHeaderNote = `<div class="table-tools compact-tools"><div><strong>Hoàn / Hủy, Thất lạc &amp; Duyệt QC</strong><small class="cell-sub">Nhân viên kiểm QC đơn hoàn / đơn hủy trên PDA · Hàng thất lạc chuyển thẳng cho Quản lý xử lý &amp; duyệt ghi sổ cái</small></div><div class="inventory-actions">${canReportLost ? `<button class="button danger small" type="button" data-new-return="lost">+ Báo hàng thất lạc</button>` : ''}<a class="button secondary small" href="/staff/?mode=returns&warehouse=${encodeURIComponent(pdaWh)}">${icon('arrow')}PDA Nhân viên: Hoàn / Hủy &amp; QC</a></div></div>`;
    const formatQcLines = r => r.lines.map(l => {
      if (r.status === 'received') return `<strong>${esc(l.skuCode)}</strong> ×${fmt(l.receivedQty)} <span class="muted">(not graded yet)</span>`;
      const parts = [];
      if (Number(l.restockQty) > 0) parts.push(`+${fmt(l.restockQty)} ATP${l.destinationLocationCode ? ` → ${esc(l.destinationLocationCode)}` : ''}`);
      if (Number(l.damagedQty) > 0) parts.push(`${fmt(l.damagedQty)} dmg`);
      if (Number(l.lostQty) > 0) parts.push(`${fmt(l.lostQty)} lost`);
      return `<strong>${esc(l.skuCode)}</strong> (${fmt(l.receivedQty)}): ${parts.join(' · ') || '0'}`;
    }).join('<br>');

    if (retFilter === 'ledger') {
      const ledgerRows = completedLedger.slice().sort((a, b) => new Date(b.reviewedAt || b.inspectedAt || b.createdAt) - new Date(a.reviewedAt || a.inspectedAt || a.createdAt));
      body = `${retSubTabs}${retHeaderNote}${ledgerRows.length ? `<div class="table-scroll"><table class="returns-table"><thead><tr><th>Ledger TX / Time</th><th>Case / Type</th><th>Reason &amp; Notes</th><th>Completed outcome</th><th>Audit trail</th></tr></thead><tbody>${ledgerRows.map(r => {
        const isLost = r.kind === 'lost';
        const isCancelled = r.kind === 'cancelled';
        const isRejected = r.status === 'rejected';
        const typePill = isLost ? statusPill('Hàng thất lạc', 'red') : isCancelled ? statusPill('Đơn hủy', 'amber') : statusPill('Đơn hoàn', 'blue');
        const txLabel = r.restockTransactionId ? `TX-${r.restockTransactionId.slice(0, 8).toUpperCase()}` : (isRejected ? 'No posting' : 'Recorded');
        const txKindPill = isRejected
          ? statusPill('Rejected', 'red')
          : statusPill((r.ledgerTransactionKind || (isLost ? 'lost_goods' : 'return_restock')).replaceAll('_', ' '), r.ledgerTransactionKind === 'return_restock' ? 'green' : 'amber');
        const qcNotes = [...new Set(r.lines.map(l => l.qcNote).filter(Boolean))].join('; ');
        const reasonCell = `<strong>${esc(r.reason || 'No reason provided')}</strong>${qcNotes ? `<small class="cell-sub">QC: ${esc(qcNotes)}</small>` : ''}${r.reviewNote ? `<small class="cell-sub">Manager: ${esc(r.reviewNote)}</small>` : ''}`;
        const postedAt = r.ledgerPostedAt || r.reviewedAt || r.inspectedAt || r.createdAt;
        const trail = `<span>QC: ${esc(r.inspectedBy || r.createdBy || '—')}</span><small class="cell-sub">${isRejected ? 'Rejected by' : 'Approved by'}: ${esc(r.reviewedBy || r.inspectedBy || '—')}</small>`;
        return `<tr><td><code class="tx-code">${esc(txLabel)}</code><div>${txKindPill}</div><small class="cell-sub">${new Date(postedAt).toLocaleString()}</small></td><td><strong>${esc(r.code)}</strong><div>${typePill}</div><small class="cell-sub">${esc(r.warehouseId.toUpperCase())}${r.carrier ? ` · ${esc(r.carrier)}` : ''}</small></td><td>${reasonCell}</td><td>${formatQcLines(r)}</td><td>${trail}</td></tr>`;
      }).join('')}</tbody></table></div>` : `<div class="empty-state">No approved return or lost-goods ledger entries yet.</div>`}`;
    } else {
      const emptyText = retFilter === 'pending'
        ? 'No Staff QC cases waiting for Manager approval.'
        : retFilter === 'staff_qc'
        ? 'No cases waiting for Staff QC on PDA.'
        : 'No returns or lost goods recorded.';
      body = `${retSubTabs}${retHeaderNote}${retRows.length ? `<div class="table-scroll"><table class="returns-table"><thead><tr><th>Case / Type</th><th>Reason &amp; QC note</th><th>SKU &amp; QC grading</th><th>Status</th><th>Decision</th></tr></thead><tbody>${retRows.map(r => {
        const isLost = r.kind === 'lost';
        const isCancelled = r.kind === 'cancelled';
        const typePill = isLost ? statusPill('Hàng thất lạc', 'red') : isCancelled ? statusPill('Đơn hủy', 'amber') : statusPill('Đơn hoàn', 'blue');
        const statePill = r.status === 'pending_approval'
          ? statusPill('Pending approval', 'amber')
          : r.status === 'inspected'
          ? statusPill('Approved & posted', 'green')
          : r.status === 'rejected'
          ? statusPill('Rejected', 'red')
          : statusPill('Awaiting Staff QC', 'neutral');
        const qcNotes = [...new Set(r.lines.map(l => l.qcNote).filter(Boolean))].join('; ');
        const reasonCell = `<strong>${esc(r.reason || 'No reason provided')}</strong>${qcNotes ? `<small class="cell-sub">QC: ${esc(qcNotes)}</small>` : ''}<small class="cell-sub">Staff: ${esc(r.inspectedBy || r.createdBy || '—')}${r.reviewNote ? ` · Note: ${esc(r.reviewNote)}` : ''}</small>`;
        let actionCell = `<small class="muted">Staff QC in progress</small>`;
        if (r.status === 'pending_approval' && canManage(r.warehouseId)) {
          actionCell = `<div class="row-actions"><button class="button primary small" type="button" data-review-return="${esc(r.id)}" data-return-wh="${esc(r.warehouseId)}" data-return-approve="1">Approve</button><button class="button danger small" type="button" data-review-return="${esc(r.id)}" data-return-wh="${esc(r.warehouseId)}" data-return-approve="0">Reject</button></div>`;
        } else if (r.status === 'inspected') {
          actionCell = `<code class="tx-code">${esc(r.restockTransactionId ? `TX-${r.restockTransactionId.slice(0, 8).toUpperCase()}` : 'Posted')}</code><small class="cell-sub">${esc(r.reviewedBy || r.inspectedBy || '—')}</small>`;
        } else if (r.status === 'rejected') {
          actionCell = `<small class="muted">Returned to Staff PDA</small>`;
        }
        return `<tr><td><strong>${esc(r.code)}</strong><div>${typePill}</div><small class="cell-sub">${esc(r.warehouseId.toUpperCase())}${r.carrier ? ` · ${esc(r.carrier)}` : ''}${r.trackingReference ? ` · ${esc(r.trackingReference)}` : ''}</small></td><td>${reasonCell}</td><td>${formatQcLines(r)}</td><td>${statePill}</td><td>${actionCell}</td></tr>`;
      }).join('')}</tbody></table></div>` : `<div class="empty-state">${emptyText}</div>`}`;
    }
  }

  return `<section class="metric-grid">${metric('Waybills', fmt(all.length), '', 'truck', 'lilac')}${metric('Processing', fmt(processingCount), '', 'box', 'blue')}${metric('Dispatched', fmt(dispatchedCount), '', 'arrow', 'sand')}${metric('Returns & lost', fmt(retAll.length), `${pendingCount} pending approval · ${approvedCount} ledger (${lostCount} lost)`, pendingCount ? 'alert' : 'check', pendingCount ? 'sand' : 'mint')}</section><section class="card"><div class="subtab-bar">${tabs([['tracking', 'Waybills', all.length], ['returns', 'Returns & lost', pendingCount || retAll.length, pendingCount ? 'amber' : '']], active, 'data-ship-tab')}</div>${body}</section>`;
}
function megaSaleBody() {
  const canSim = canManage() && state.warehouse !== 'all';
  const res = state.megaSaleResult && state.megaSaleResult.warehouseId === state.warehouse ? state.megaSaleResult : null;
  const form = canSim ? `<form class="catalog-form compact-form" data-mega-sale-form><label>Orders<input type="number" name="orderCount" min="10" max="500" value="100" required></label><label>Duplicates (%)<input type="number" name="duplicatePercent" min="0" max="60" value="20" required></label><label>Max qty / line<input type="number" name="maxQtyPerOrder" min="1" max="10" value="3" required></label><button class="button primary" type="submit">Run simulation</button><span class="subtle-pill">Dry-run · Safe</span></form>` : `<div class="empty-state">Select a warehouse above to run Mega Sale simulation.</div>`;
  const output = res ? `<div class="sim-output"><div class="stock-summary"><div><strong>${res.allocatedOrders} / ${res.uniqueOrders}</strong><span>Allocated</span></div><div><strong>${res.backorderOrders} (${res.backlogRatePercent}%)</strong><span>Backorder</span></div><div><strong>${res.duplicateWebhooksBlocked}</strong><span>Duplicates blocked</span></div><div><strong>${res.oversellCount} / ${res.deadlockCount}</strong><span>Oversell / Deadlock</span></div></div><p class="table-footnote">${res.incomingWebhookEvents} events · ${res.elapsedMs} ms · p95 ${res.p95LockMs} ms · ${res.allocationRaceEvents} race contests</p><div class="table-scroll"><table><thead><tr><th>SKU</th><th>Initial ATP</th><th>Demanded</th><th>Allocated</th><th>Backorder</th><th>Left ATP</th><th>Risk</th><th>Restock</th></tr></thead><tbody>${res.skuRisks.map(r => `<tr><td><strong>${esc(r.skuCode)}</strong><small class="cell-sub">${esc(r.skuName)}</small></td><td>${fmt(r.initialAtp)} ${esc(r.unit)}</td><td>${fmt(r.demandedQty)}</td><td>${fmt(r.allocatedQty)}</td><td>${fmt(r.backorderQty)}</td><td>${fmt(r.remainingAtp)}</td><td>${statusPill(r.stockoutRisk, r.stockoutRisk === 'HIGH' ? 'red' : r.stockoutRisk === 'MEDIUM' ? 'amber' : 'green')}</td><td>${Number(r.recommendedPreSaleRestock) > 0 ? `+${fmt(r.recommendedPreSaleRestock)} ${esc(r.unit)}` : '—'}</td></tr>`).join('')}</tbody></table></div></div>` : '';
  return `${form}${output}`;
}
function syncJobsTable(rows) {
  return rows.length ? `<div class="table-scroll"><table><thead><tr><th>Platform</th><th>Kind</th><th>Target</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Time</th></tr></thead><tbody>${rows.slice(0, 25).map(j => `<tr><td><strong>${esc(j.platform.toUpperCase())}</strong></td><td>${esc(j.kind.toUpperCase())}</td><td>${esc(j.skuCode || j.orderCode || '—')}</td><td>${statusPill(j.status, j.status === 'succeeded' ? 'green' : j.status === 'failed' ? 'red' : 'amber')}</td><td>${j.attemptCount}/${j.maxAttempts}</td><td>${esc(j.lastError || '—')}</td><td>${new Date(j.createdAt).toLocaleTimeString()}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-state">No outbox sync jobs queued.</div>`;
}
function reportsPage() {
  const orders = allOrders(), summary = allSummaries(), ledger = state.data.ledger;
  const signoffs = state.data.signoffs, abc = state.data.abcSlotting, chRec = state.data.channelReconciliation, syncJobs = state.data.syncJobs || [];
  const hm = state.data.healthMetrics;
  const canRunSync = canManage() && state.warehouse !== 'all';
  const pendingJobs = syncJobs.filter(j => j.status === 'pending').length;
  const markers = (state.data.cancellationMarkers || []).filter(m => state.warehouse === 'all' || m.warehouseId === state.warehouse);
  const healthPill = FEATURES.observabilityHealth && hm
    ? `<span class="badge ${hm.alert ? 'red' : 'green'} health-pill"><i></i>5xx: ${hm.errorRatePercent ?? 0}% (${hm.alert ? 'Alert' : 'Healthy'})</span>`
    : '';

  const subTabs = [
    ['channels', 'Channels & Sync', pendingJobs || chRec.length, pendingJobs ? 'amber' : ''],
    ['abc', 'ABC Slotting', abc.length],
    ...(FEATURES.megaSaleSimulator ? [['megasale', 'Mega Sale Test']] : []),
    ['ledger', 'Audit Ledger', ledger.length],
  ];
  const active = subTabs.some(([id]) => id === state.reportTab) ? state.reportTab : 'channels';

  let body = '';
  if (active === 'channels') {
    const chActions = canRunSync
      ? `<button class="button primary small" type="button" data-run-channel-sync>Sync retry</button>`
      : `<span class="muted">Select a warehouse above to manage channels.</span>`;
    const chTable = chRec.length ? `<div class="table-scroll"><table><thead><tr><th>Channel</th><th>Channel SKU</th><th>Master SKU</th><th>Warehouse ATP</th><th>Channel stock</th><th>Delta</th><th>Status</th></tr></thead><tbody>${chRec.map(row => `<tr><td><strong>${esc(row.platform.toUpperCase())}</strong><small class="cell-sub">${esc(row.shopName)}</small></td><td>${esc(row.channelSku)}</td><td>${esc(row.masterSkuCode)}</td><td>${fmt(row.warehouseAtp)} ${esc(row.unit)}</td><td>${fmt(row.channelStock)}</td><td>${fmt(row.delta)}</td><td>${statusPill(row.matched ? 'Matched' : 'Drift', row.matched ? 'green' : 'red')}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-state">No channel SKU mappings yet.</div>`;
    const markerNote = markers.length ? `<div class="table-footnote">Cancel markers: ${markers.slice(0, 5).map(m => `${esc(m.platform.toUpperCase())}:${esc(m.externalOrderId)} (${m.consumedAt ? 'Consumed' : 'Armed'})`).join(' · ')}</div>` : '';
    const outboxBlock = FEATURES.webhookSimulatorAndOutbox ? `<div class="subpane-head bordered-top"><h3>Outbox queue</h3><div class="inventory-actions">${canRunSync ? `<label class="checkbox-field compact-check"><input type="checkbox" data-toggle-fail-sync ${state.simulateSyncFail ? 'checked' : ''}> Simulate error</label><button class="button secondary small" type="button" data-fast-forward-sync>Fast-forward retry</button>` : ''}</div></div>${syncJobsTable(syncJobs)}${markerNote}` : '';
    body = `<div class="table-tools compact-tools"><strong>ATP reconciliation</strong><div class="inventory-actions">${chActions}</div></div>${chTable}${outboxBlock}`;
  } else if (active === 'abc') {
    const canManageAny = canManage() || warehouses().some(w => canManage(w.id));
    const activeAbc = abc.filter(row => Number(row.outboundQty) > 0 || row.currentBinCode);
    const displayAbc = (state.warehouse === 'all' && activeAbc.length ? activeAbc : abc)
      .slice()
      .sort((a, b) => Number(b.outboundQty) - Number(a.outboundQty) || (b.needsRelocation ? 1 : 0) - (a.needsRelocation ? 1 : 0) || a.skuCode.localeCompare(b.skuCode));
    const relocCount = displayAbc.filter(row => row.needsRelocation).length;
    const conflictCount = displayAbc.filter(row => row.movableSegregationConflict).length;
    const countA = displayAbc.filter(row => row.abcClass === 'A').length;
    const countB = displayAbc.filter(row => row.abcClass === 'B').length;
    const countC = displayAbc.filter(row => row.abcClass === 'C').length;
    const schedList = state.data.abcSchedules || [];
    const primaryWhId = state.warehouse !== 'all' ? state.warehouse : (activeFloorWarehouse()?.id || schedList[0]?.warehouseId);
    const sched = schedList.find(s => s.warehouseId === primaryWhId) || schedList[0] || { enabled: true, dayOfWeek: 6, hour: 2, nextRunAt: null, lastRunAt: null, lastRunMode: '' };
    const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const hours = [0, 1, 2, 3, 4, 6, 22, 23];
    const hourOpts = [...new Set([...hours, Number(sched.hour ?? 2)])].sort((a, b) => a - b);
    const nextRunLabel = sched.enabled && sched.nextRunAt
      ? new Date(sched.nextRunAt).toLocaleString(undefined, { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    const lastRunLabel = sched.lastRunAt
      ? new Date(sched.lastRunAt).toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    const manualBtn = canManageAny
      ? `<button class="button ${relocCount ? 'primary' : 'secondary'} small" type="button" data-optimize-all-abc>${relocCount ? `Manual optimize (${relocCount})` : 'Manual optimize'}</button>`
      : '';
    const segPill = conflictCount > 0
      ? `<span class="seg-pill seg-danger">Segregation conflicts: ${conflictCount}</span>`
      : `<span class="seg-pill seg-ok">Segregation: Safe</span>`;
    const abcTools = `<div class="table-tools compact-tools"><div class="abc-summary-pills"><strong>ABC Slotting</strong><span class="abc-tag abc-a">A: ${countA}</span><span class="abc-tag abc-b">B: ${countB}</span><span class="abc-tag abc-c">C: ${countC}</span>${segPill}</div><div class="inventory-actions">${manualBtn}<button class="button secondary small" type="button" data-view="warehouse">Open floor map</button></div></div>`;
    const schedBar = `<div class="abc-schedule-bar" data-abc-schedule-bar>
      <div class="abc-sched-left">
        <label class="checkbox-field compact-check abc-auto-toggle"><input type="checkbox" data-abc-sched-field="enabled" ${sched.enabled ? 'checked' : ''} ${canManageAny ? '' : 'disabled'}><strong>Auto weekly slotting</strong></label>
        <select class="abc-sched-select" data-abc-sched-field="dayOfWeek" aria-label="Weekly optimization day" ${canManageAny && sched.enabled ? '' : 'disabled'}>${dayNames.map((name, idx) => `<option value="${idx}" ${Number(sched.dayOfWeek) === idx ? 'selected' : ''}>${name}</option>`).join('')}</select>
        <select class="abc-sched-select" data-abc-sched-field="hour" aria-label="Weekly optimization hour" ${canManageAny && sched.enabled ? '' : 'disabled'}>${hourOpts.map(h => `<option value="${h}" ${Number(sched.hour) === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select>
      </div>
      <div class="abc-sched-meta">
        ${sched.enabled ? `<span class="abc-auto-pill on"><i></i>Scheduled</span><small>Next: ${esc(nextRunLabel)}</small>` : `<span class="abc-auto-pill off">Paused</span>`}
        ${lastRunLabel ? `<small>· Last (${esc(sched.lastRunMode === 'scheduled' ? 'Auto' : 'Manual')}): ${esc(lastRunLabel)}</small>` : ''}
      </div>
    </div>`;
    body = `${abcTools}${schedBar}${displayAbc.length ? `<div class="table-scroll"><table class="abc-table"><thead><tr><th>SKU</th><th>WH</th><th>Demand (90d)</th><th>Orders</th><th>Share</th><th>Class</th><th>Current → Optimal bin</th><th>Action</th></tr></thead><tbody>${displayAbc.slice(0, 40).map(row => {
      const sgKey = row.storageGroup || 'general';
      const sgLabel = row.storageGroupLabel || 'General';
      const slotCell = row.recommendedBinCode
        ? (row.needsRelocation
          ? `<strong>${esc(row.currentBinCode || '—')} → ${esc(row.recommendedBinCode)}</strong><small class="cell-sub ${row.movableSegregationConflict ? 'slot-conflict' : ''}">${esc(row.movableSegregationConflict && row.segregationWarning ? row.segregationWarning : row.recommendedZone)}</small>`
          : (row.currentBinCode
            ? `<strong>${esc(row.currentBinCode)}</strong><small class="cell-sub slot-ok">Optimal bin</small>`
            : `<strong>${esc(row.recommendedBinCode)}</strong><small class="cell-sub">${esc(row.recommendedZone)}</small>`))
        : (row.segregationWarning
          ? `<strong class="slot-conflict">—</strong><small class="cell-sub slot-conflict">${esc(row.segregationWarning)}</small>`
          : esc(row.recommendedZone));
      const actCell = row.needsRelocation && canManage(row.warehouseId)
        ? `<button class="button primary small" type="button" data-optimize-abc-sku="${row.skuId}" data-abc-wh="${esc(row.warehouseId)}">Optimize</button>`
        : (!row.recommendedBinCode && row.segregationWarning
          ? statusPill('Needs zone', 'amber')
          : (row.currentBinCode ? statusPill('Optimal', 'green') : `<small class="muted">—</small>`));
      return `<tr><td><div class="sku-head"><strong>${esc(row.skuCode)}</strong><span class="sg-tag sg-${esc(sgKey)}">${esc(sgLabel)}</span></div><small class="cell-sub">${esc(row.skuName)}</small></td><td><span class="warehouse-code">${esc(row.warehouseId.toUpperCase())}</span></td><td>${fmt(row.outboundQty)} ${esc(row.unit)}</td><td>${row.dispatchCount}</td><td>${row.sharePercent}%</td><td>${statusPill(`Class ${row.abcClass || 'C'}`, row.abcClass === 'A' ? 'green' : row.abcClass === 'B' ? 'blue' : 'amber')}</td><td>${slotCell}</td><td>${actCell}</td></tr>`;
    }).join('')}</tbody></table></div>` : `<div class="empty-state">No SKUs for ABC classification.</div>`}`;
  } else if (active === 'megasale') {
    body = megaSaleBody();
  } else {
    const signoffBlock = FEATURES.shiftSignoff ? `<div class="subpane-head bordered-top"><h3>Shift sign-offs</h3><button class="button secondary small" data-view="warehouse">Preview</button></div>${signoffTable(signoffs)}` : '';
    const newestLedger = ledger.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || b.id - a.id);
    const kindCounts = new Map();
    for (const row of newestLedger) kindCounts.set(row.kind, (kindCounts.get(row.kind) || 0) + 1);
    const filterKinds = [
      'transfer', 'return_restock', 'return_damaged', 'lost_goods',
      'receipt', 'opening_balance', 'count', 'adjustment',
      'order_reserve', 'order_pick', 'order_dispatch', 'order_release',
    ];
    for (const k of kindCounts.keys()) if (!filterKinds.includes(k)) filterKinds.push(k);
    const activeKind = state.ledgerKind || 'all';
    const filteredLedger = activeKind === 'all' ? newestLedger : newestLedger.filter(r => r.kind === activeKind);
    const livePill = state.ledgerLiveStatus === 'connected'
      ? `<span class="seg-pill seg-ok" data-ledger-live-pill>● Đang cập nhật real-time</span>`
      : `<span class="subtle-pill" data-ledger-live-pill>Đang kết nối real-time…</span>`;
    const filterBar = `<div class="table-tools compact-tools" style="flex-wrap:wrap;gap:8px;align-items:center">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <strong>Sổ cái tồn kho (${filteredLedger.length})</strong>
        ${livePill}
      </div>
      <div class="inventory-actions" style="flex-wrap:wrap">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600">Lọc loại giao dịch
          <select data-ledger-kind aria-label="Lọc loại giao dịch sổ cái" style="min-height:32px;padding:4px 8px;border-radius:8px">
            <option value="all" ${activeKind === 'all' ? 'selected' : ''}>Tất cả (${newestLedger.length})</option>
            ${filterKinds.map(k => `<option value="${esc(k)}" ${activeKind === k ? 'selected' : ''}>${esc(LEDGER_KIND_LABELS[k] || k)} (${kindCounts.get(k) || 0})</option>`).join('')}
          </select>
        </label>
      </div>
    </div>`;
    body = `${filterBar}${ledgerTable(filteredLedger.slice(0, 60))}${signoffBlock}`;
  }

  return `<section class="metric-grid">${metric('Orders', fmt(orders.length), '', 'orders', 'mint')}${metric('SKUs', fmt(summary.length), '', 'box', 'blue')}${metric('Ledger entries', fmt(ledger.length), '', 'chart', 'sand')}${FEATURES.shiftSignoff ? metric('Signed shifts', fmt(signoffs.length), '', 'check', 'lilac') : metric('Outbox jobs', fmt(syncJobs.length), pendingJobs ? `${pendingJobs} pending` : '', 'truck', 'lilac')}</section><section class="card"><div class="subtab-bar">${tabs(subTabs, active, 'data-report-tab')}${healthPill ? `<div class="subtab-actions">${healthPill}</div>` : ''}</div>${body}</section>`;
}
function signoffTable(rows) {
  return rows.length ? `<div class="table-scroll"><table><thead><tr><th>Date / shift</th><th>Phase</th><th>Signed by</th><th>Balance rows</th><th>Snapshot hash</th><th></th></tr></thead><tbody>${rows.map(row => `<tr><td>${esc(row.shiftDate)} · ${esc(row.shiftCode)}</td><td>${esc(row.phase)}</td><td>${esc(row.signedBy)}</td><td>${row.balanceCount}</td><td>${esc(row.snapshotHash.slice(0, 12))}…</td><td><button class="button secondary small" data-signoff-detail="${row.id}">View</button></td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-state">No shift snapshots have been signed.</div>`;
}
function render() {
  const focusId = document.activeElement?.id, cursor = document.activeElement?.selectionStart;
  shell();
  if (focusId) { const next = document.getElementById(focusId); if (next) { next.focus({ preventScroll: true }); if (typeof cursor === 'number') next.setSelectionRange?.(cursor, cursor); } }
  if (account.currentUser && state.view === 'warehouse') mountWarehouseCatalog();
}
function updateSidebarBadges() {
  const alerts = account.currentUser ? navAlertCounts() : {};
  for (const btn of app.querySelectorAll('.sidebar nav [data-view]')) {
    const keyName = btn.dataset.view;
    const count = alerts[keyName] || 0;
    let badgeEl = btn.querySelector('.nav-alert-badge');
    if (count > 0) {
      if (!badgeEl) {
        badgeEl = document.createElement('small');
        badgeEl.className = 'nav-alert-badge';
        btn.append(badgeEl);
      }
      badgeEl.title = `${count} pending`;
      badgeEl.textContent = count > 99 ? '99+' : String(count);
    } else if (badgeEl) {
      badgeEl.remove();
    }
  }
}
async function mountWarehouseCatalog() {
  const host = document.querySelector('#warehouse-catalog'); const wh = activeFloorWarehouse();
  if (!host || !wh) return;
  host.dataset.mountedWarehouse = wh.id;
  host.innerHTML = '<section class="card server-details"><p>Opening the live warehouse map…</p></section>';
  try { const detail = await account.warehouse(wh.id); if (host.isConnected && host.dataset.mountedWarehouse === wh.id) await mountCatalog(host, account, detail); }
  catch (error) { if (host.isConnected && host.dataset.mountedWarehouse === wh.id) host.innerHTML = `<section class="card server-details"><h2>Warehouse unavailable</h2><p>${esc(error.message)}</p></section>`; }
}
async function loadData() {
  if (!account.currentUser) return;
  const generation = ++state.generation; state.loading = true; state.error = '';
  const mountedFloorWh = document.querySelector('#warehouse-catalog')?.dataset.mountedWarehouse || '';
  const targetFloorWh = activeFloorWarehouse()?.id || '';
  if (state.view !== 'warehouse' || mountedFloorWh !== targetFloorWh) render();
  const prevData = state.data;
  const keepPrev = (whId, keyName) => (prevData[keyName] || []).filter(item => item.warehouseId === whId);
  try {
    const targets = selectedWarehouses();
    const results = await Promise.all(targets.map(async wh => {
      const base = apiPath(wh.id, '');
      const bundle = {
        warehouseId: wh.id,
        orders: [],
        summaries: [],
        balances: keepPrev(wh.id, 'balances'),
        locations: [],
        skus: [],
        units: [],
        bins: [],
        receipts: keepPrev(wh.id, 'receipts'),
        openingBatches: keepPrev(wh.id, 'openingBatches'),
        ledger: keepPrev(wh.id, 'ledger'),
        signoffs: keepPrev(wh.id, 'signoffs'),
        returns: [],
        abcSlotting: keepPrev(wh.id, 'abcSlotting'),
        abcSchedules: keepPrev(wh.id, 'abcSchedules'),
        channelReconciliation: [],
        syncJobs: [],
        heldOrders: [],
        cancellationMarkers: [],
        countProposals: [],
      };
      const [ordersRes, summaryRes, heldRes, countPropsRes, returnsRes, chRecRes, syncJobsRes] = await Promise.all([
        account.request(base + `orders?limit=100&offset=0`).catch(() => null),
        account.request(base + 'inventory/summary').catch(() => null),
        account.request(base + 'channels/held-orders').catch(() => null),
        account.request(base + 'inventory/count-proposals').catch(() => null),
        account.request(base + 'returns').catch(() => null),
        account.request(base + 'channels/reconciliation').catch(() => null),
        FEATURES.webhookSimulatorAndOutbox ? account.request(base + 'channels/sync-jobs').catch(() => null) : Promise.resolve({ items: [] }),
      ]);
      bundle.orders = ordersRes ? (ordersRes.items || []).map(item => ({ warehouseId: wh.id, ...item })) : keepPrev(wh.id, 'orders');
      bundle.summaries = summaryRes ? (summaryRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'summaries');
      bundle.heldOrders = heldRes ? (heldRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'heldOrders');
      bundle.cancellationMarkers = heldRes ? (heldRes.cancellationMarkers || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'cancellationMarkers');
      bundle.countProposals = countPropsRes ? (countPropsRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'countProposals');
      bundle.returns = returnsRes ? (returnsRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'returns');
      bundle.channelReconciliation = chRecRes ? (chRecRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'channelReconciliation');
      bundle.syncJobs = syncJobsRes ? (syncJobsRes.items || []).map(item => ({ ...item, warehouseId: wh.id })) : keepPrev(wh.id, 'syncJobs');
      if (state.view === 'inventory') {
        const [balances, locations, skus, bins, receipts, ledger] = await Promise.all([
          account.request(base + 'inventory/balances?limit=200&offset=0'), account.request(base + 'inventory/locations'),
          account.request(base + 'skus'), account.request(base + 'bins'), account.request(base + 'inventory/receipts?limit=100&offset=0'),
          account.request(base + 'inventory/ledger?limit=200&offset=0&order=desc'),
        ]);
        bundle.balances = balances.items.map(item => ({ ...item, warehouseId: wh.id, skuName: skus.items.find(sku => sku.id === item.skuId)?.name || '' }));
        bundle.locations = locations.items; bundle.skus = skus.items; bundle.bins = bins.items;
        bundle.receipts = receipts.items.map(item => ({ ...item, warehouseId: wh.id }));
        if (FEATURES.pilotOpeningStock && canManage(wh.id)) bundle.openingBatches = (await account.request(base + 'inventory/opening-balances')).items.map(item => ({ ...item, warehouseId: wh.id }));
        const locById = new Map(locations.items.map(item => [item.id, item]));
        const skuById = new Map(skus.items.map(item => [item.id, item]));
        const unitBySku = new Map(bundle.summaries.map(item => [item.skuId, item.unit]));
        bundle.ledger = ledger.items.map(item => ({ ...item, warehouseId: wh.id, locationCode: locById.get(item.locationId)?.code || '', skuCode: skuById.get(item.skuId)?.code || '', unit: unitBySku.get(item.skuId) || (typeof skuById.get(item.skuId)?.unit === 'string' ? skuById.get(item.skuId).unit : 'EA') }));
      }
      if (FEATURES.shiftSignoff && ['reports', 'warehouse'].includes(state.view) && canManage(wh.id)) {
        const signoffs = await account.request(base + 'shift-signoffs').catch(() => null);
        if (signoffs) bundle.signoffs = (signoffs.items || []).map(item => ({ ...item, warehouseId: wh.id }));
      }
      if (state.view === 'reports') {
        const [locations, skus, ledger, abc] = await Promise.all([
          account.request(base + 'inventory/locations'), account.request(base + 'skus'),
          account.request(base + 'inventory/ledger?limit=200&offset=0&order=desc'),
          account.request(base + 'inventory/abc-slotting').catch(() => null),
        ]);
        const locById = new Map(locations.items.map(item => [item.id, item])), skuById = new Map(skus.items.map(item => [item.id, item]));
        const unitBySku = new Map(bundle.summaries.map(item => [item.skuId, item.unit]));
        bundle.ledger = ledger.items.map(item => ({ ...item, warehouseId: wh.id, locationCode: locById.get(item.locationId)?.code || '', skuCode: skuById.get(item.skuId)?.code || '', unit: unitBySku.get(item.skuId) || (typeof skuById.get(item.skuId)?.unit === 'string' ? skuById.get(item.skuId).unit : 'EA') }));
        if (abc) {
          bundle.abcSlotting = (abc.items || []).map(item => ({ ...item, warehouseId: wh.id }));
          if (abc.schedule) bundle.abcSchedules = [{ ...abc.schedule, warehouseId: wh.id }];
        }
      }
      return bundle;
    }));
    if (generation !== state.generation || !account.currentUser) return;
    state.data = emptyData();
    for (const result of results) for (const keyName of Object.keys(state.data)) if (Array.isArray(state.data[keyName])) state.data[keyName].push(...(result[keyName] || []));
    state.data.healthMetrics = prevData.healthMetrics;
    if (state.view === 'reports' && FEATURES.observabilityHealth && canManage()) {
      const hm = await account.request('operations/metrics').catch(() => null);
      if (hm) state.data.healthMetrics = hm;
    }
    state.data.skus = [...new Map(state.data.skus.map(row => [row.id, row])).values()];
    state.data.units = [...new Map(state.data.units.map(row => [row.id, row])).values()];
    state.loading = false;
    const currentMounted = document.querySelector('#warehouse-catalog')?.dataset.mountedWarehouse || '';
    const nextFloorWh = activeFloorWarehouse()?.id || '';
    if (state.view === 'warehouse' && currentMounted && currentMounted === nextFloorWh) {
      updateSidebarBadges();
    } else {
      render();
    }
  } catch (error) {
    if (generation !== state.generation) return;
    state.loading = false; state.error = error.message; render();
  }
}
async function orderForm() {
  if (!account.currentUser) { authUI.open(); return; }
  const picks = warehouses().filter(row => canWrite(row.id));
  const wh = state.warehouse === 'all' ? picks[0] : picks.find(row => row.id === state.warehouse);
  if (!wh) return toast('Select an assigned warehouse first.', true);
  if (!canWrite(wh.id)) return toast('Order creation requires manager access to this warehouse.', true);
  let skuRows;
  try { skuRows = (await account.request(apiPath(wh.id, 'skus'))).items; }
  catch (error) { return toast(error.message, true); }
  if (!skuRows.length) return toast('Create at least one SKU before adding an order.', true);
  const whOptions = picks.map(row => `<option value="${esc(row.id)}" ${row.id === wh.id ? 'selected' : ''}>${esc(row.name)}</option>`).join('');
  const line = () => `<div class="form-row order-line"><label>SKU<select name="skuId" required>${skuRows.map(sku => `<option value="${sku.id}">${esc(sku.code)} · ${esc(sku.name)}</option>`).join('')}</select></label><label>Quantity<input type="number" name="quantity" min="0.000001" step="any" value="1" required></label><button type="button" class="icon-button" data-remove-line aria-label="Remove line">${icon('close')}</button></div>`;
  openOverlay(`${modalHeader('New order')}<form class="modal-form" data-create-order><div class="form-error" role="alert"></div><div class="form-row"><label>Order code<input name="code" required maxlength="80" value="SO-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}"></label><label>Warehouse<select name="warehouseId">${whOptions}</select></label></div><div class="form-row"><label>Customer<input name="customerName" required maxlength="150" placeholder="Customer name"></label><label>Ship to<input name="shipTo" required maxlength="500" placeholder="Delivery address"></label></div><div class="form-row"><label>Reference<input name="reference" maxlength="200" placeholder="Optional"></label><label>Priority<select name="priority"><option value="standard">Standard</option><option value="express">Express / SLA</option></select></label></div><div class="card-heading order-lines-heading"><h2>Order lines</h2><button class="button secondary small" type="button" data-add-order-line>Add line</button></div><div data-order-lines>${line()}</div>${FEATURES.partialAllocationOption ? '<label class="checkbox-field"><input name="allowPartial" type="checkbox"> Allow partial allocation</label>' : ''}<div class="form-error" data-form-error role="alert"></div><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Create order</button></div></form>`);
}
function orderDetail(id) {
  const row = allOrders().find(item => item.id === id); if (!row) return;
  const units = row.lines.reduce((sum, item) => sum + Number(item.quantity), 0);
  const activeShipment = [...row.shipments].reverse().find(item => ['allocated', 'picking', 'picked', 'packed'].includes(item.status));
  const dispatchPending = [...row.shipments].reverse().find(item => item.status === 'dispatched');
  const shipment = activeShipment || dispatchPending || row.shipments.at(-1);
  let next = '';
  if (canWrite(row.warehouseId)) {
    if (row.status === 'draft' || (row.status === 'partially_dispatched' && row.allowPartial && !activeShipment && !dispatchPending)) next = `<form data-order-action="allocate"><button class="button primary full" type="submit">${row.status === 'draft' ? 'Allocate stock' : 'Allocate remaining'} ${icon('arrow')}</button></form>`;
    else if (row.status === 'picked' && shipment) {
      const packLines = expectedPackLines(shipment);
      next = `<form data-order-action="pack" data-shipment="${esc(shipment.id)}"><div class="form-error" role="alert"></div>${packLines.map(line => `<div class="form-row" data-pack-line="${line.skuId}"><label>Verify ${esc(line.skuCode)}<input name="verifySku" autocomplete="off" autocapitalize="characters" required placeholder="${esc(line.skuCode)}"></label><label>Qty (${esc(line.quantity)})<input type="number" name="verifyQty" min="0.000001" step="any" required placeholder="${esc(line.quantity)}"></label></div>`).join('')}<label>Packages<input type="number" name="packageCount" min="1" value="1" required></label><button class="button primary full" type="submit">Confirm packing ${icon('arrow')}</button></form>`;
    }
    else if (row.status === 'packed' && shipment) next = `<form data-order-action="dispatch" data-shipment="${esc(shipment.id)}"><label>Carrier<input name="carrier" required maxlength="150"></label><label>Tracking<input name="trackingReference" required maxlength="200"></label><button class="button primary full" type="submit">Dispatch ${icon('arrow')}</button></form>`;
    else if (['dispatched', 'partially_dispatched'].includes(row.status) && shipment) next = `<form data-order-action="delivery" data-shipment="${esc(shipment.id)}"><label>Outcome<select name="outcome"><option value="delivered">Delivered</option><option value="failed">Delivery failed</option></select></label><label>Delivered to<input name="deliveredTo" maxlength="150"></label><label>Confirmation ref<input name="deliveryReference" maxlength="200"></label><label>Failure reason<input name="reason" maxlength="500"></label><button class="button primary full" type="submit">Save outcome</button></form>`;
    else if (['allocated', 'picking'].includes(row.status)) next = `<p class="form-note">Picking in progress.</p>`;
    if (canManage(row.warehouseId) && !['delivered', 'cancelled', 'partially_cancelled'].includes(row.status)) {
      const pickedDisposal = ['picked', 'packed'].includes(row.status)
        ? `<label>Return stock to<select name="disposal"><option value="restock">Restock bin (+ATP)</option><option value="qc_hold">QC Hold (exclude ATP)</option><option value="staging">Keep at staging</option></select></label>`
        : '';
      next += `<form data-order-action="cancel" class="danger-form">${pickedDisposal}<label>Cancel reason<input name="reason" maxlength="500" required></label><button class="button danger full" type="submit">Cancel order</button></form>`;
    }
  }
  openOverlay(`${modalHeader(row.code)}<div class="drawer-body"><div class="drawer-title"><div><h3>${esc(row.code)}</h3></div>${badge(row.status)}</div><div class="customer-block"><span class="customer-avatar">${esc(row.customerName.slice(0, 2).toUpperCase())}</span><div><strong>${esc(maskPhone(row.customerName))}</strong><small>${esc(maskAddress(row.shipTo))}</small></div><span class="subtle-pill">${row.allowPartial ? 'Partial' : 'All-or-None'}</span></div><h4>Order lines</h4>${row.lines.map(line => `<div class="line-item"><span class="product-avatar">${icon('box')}</span><div><strong>${esc(line.skuCode)}</strong><small>${fmt(line.quantity)} ${esc(line.unit)} · held ${fmt(line.reserved)} · sent ${fmt(line.dispatched)}</small></div></div>`).join('')}<dl class="detail-list"><div><dt>Warehouse</dt><dd>${esc(warehouseName(row.warehouseId))}</dd></div><div><dt>Reference</dt><dd>${esc(maskPhone(row.reference) || '—')}</dd></div><div><dt>Created</dt><dd>${new Date(row.createdAt).toLocaleString()}</dd></div><div><dt>Total</dt><dd>${fmt(units)} units</dd></div></dl><h4>Shipments</h4>${row.shipments.length ? row.shipments.map(item => `<div class="shipment-summary"><strong>${esc(item.id.slice(0, 8).toUpperCase())} · ${esc(item.status)}</strong><small>${esc(item.carrier || '—')} ${item.trackingReference ? '· ' + esc(item.trackingReference) : ''}</small>${['packed', 'dispatched', 'delivered', 'delivery_failed'].includes(item.status) ? ` <button class="button secondary small" type="button" data-print-label="${esc(item.id)}" data-order-id="${esc(row.id)}">Print label</button>` : ''}</div>`).join('') : '<p class="muted">No shipment yet.</p>'}</div><div class="drawer-footer order-actions" data-current-order="${esc(row.id)}">${next || '<span class="completed-note">Completed.</span>'}</div>`, 'drawer');
}
function inventoryForm(kind) {
  if (kind === 'policy') return openPolicyDecisionModal();
  const warehouse = selectedWarehouse();
  if (state.warehouse === 'all' || !warehouse) return toast('Choose one warehouse before recording a stock transaction.', true);
  if (!canWrite(warehouse.id)) return toast('Your warehouse role is read-only.', true);
  const skus = state.data.skus, locations = state.data.locations;
  const skuOption = skus.map(row => `<option value="${row.id}">${esc(row.code)} · ${esc(row.name)}</option>`).join('');
  const locOption = locations.filter(row => row.active).map(row => `<option value="${row.id}">${esc(row.code)} · ${esc(row.kind)}</option>`).join('');
  const receivingOption = locations.filter(row => row.active && row.kind === 'receiving').map(row => `<option value="${row.id}">${esc(row.code)} · receiving</option>`).join('');
  let content = '';
  if (kind === 'receipt') content = `<div class="form-row"><label>Receipt code<input name="code" maxlength="80" required></label><label>Supplier ref<input name="supplierReference" maxlength="200"></label></div><div class="card-heading order-lines-heading"><h2>Items</h2><button class="button secondary small" type="button" data-add-receipt-line>Add line</button></div><div data-receipt-lines><div class="form-row order-line"><label>SKU<select name="skuId">${skuOption}</select></label><label>Quantity<input type="number" name="quantity" min="0.000001" step="any" value="1" required></label><button type="button" class="icon-button" data-remove-line aria-label="Remove line">${icon('close')}</button></div></div><label>Receive into<select name="locationId" ${receivingOption ? 'required' : 'disabled'}>${receivingOption || '<option value="">No receiving location</option>'}</select></label>`;
  if (kind === 'transfer') content = `<label>SKU<select name="skuId" data-suggest-sku>${skuOption}</select></label><p class="form-note" data-putaway-hint>Checking optimal bin…</p><div class="form-row"><label>From<select name="sourceLocationId">${locOption}</select></label><label>To<select name="targetLocationId">${locOption}</select></label></div><div class="form-row"><label>Quantity<input type="number" name="quantity" min="0.000001" step="any" value="1" required></label><label>Reason<input name="reason" maxlength="500" required placeholder="Putaway, relocation…"></label></div><label>Reference<input name="reference" maxlength="200"></label>`;
  if (kind === 'adjustment') content = `<div class="form-row"><label>SKU<select name="skuId">${skuOption}</select></label><label>Location<select name="locationId">${locOption}</select></label></div><div class="form-row"><label>Qty delta<input type="number" name="delta" step="any" required placeholder="+ / -"></label><label>Reason<input name="reason" maxlength="500" required></label></div><label>Reference<input name="reference" maxlength="200"></label>`;
  if (kind === 'count') content = `<div class="form-row"><label>SKU<select name="skuId">${skuOption}</select></label><label>Location<select name="locationId">${locOption}</select></label></div><div class="form-row"><label>Counted qty<input type="number" name="countedQuantity" min="0" step="any" required></label><label>Reason<input name="reason" maxlength="500" required placeholder="Cycle count"></label></div><label>Reference<input name="reference" maxlength="200"></label>`;
  openOverlay(`${modalHeader(({ receipt: 'Receive stock', transfer: 'Transfer stock', adjustment: 'Adjust stock', count: 'Cycle count' })[kind], warehouse.name)}<form class="modal-form" data-stock-action="${kind}" data-warehouse="${esc(warehouse.id)}">${content}<div class="form-error" role="alert"></div><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">${kind === 'receipt' ? 'Post receipt' : 'Save'}</button></div></form>`);
  if (kind === 'transfer' && skus.length) updatePutawayHint(warehouse.id, skus[0].id);
}
function policyBasisLabel(basis) {
  if (basis === 'order_history') return 'From order velocity';
  if (basis === 'stock_baseline') return 'From stock baseline';
  return 'No history yet';
}
let activePolicyRecs = { warehouseId: '', items: [] };
function syncPolicyModalView(form, { forceRecommended = false } = {}) {
  const skuId = Number(form.elements.skuId?.value || 0);
  const item = activePolicyRecs.items.find(row => row.skuId === skuId);
  const recBox = form.querySelector('[data-policy-rec-box]');
  if (!item || !recBox) return;
  const rec = item.recommendation;
  const cur = item.currentPolicy;
  const abc = rec.abcClass || 'C';
  const atpDelta = Number(rec.projectedAtp) - Number(item.currentAtp);
  const deltaText = atpDelta === 0 ? '' : ` (${atpDelta > 0 ? '+' : ''}${fmt(atpDelta)})`;
  const slTag = rec.serviceLevelMode === 'abc' ? `SL ${rec.serviceLevel}% (ABC)` : `SL ${rec.serviceLevel}%`;
  recBox.innerHTML = `<div class="rec-box-head"><div><div class="rec-box-title"><strong>System recommendation</strong><span class="abc-tag abc-${esc(abc.toLowerCase())}">Class ${esc(abc)}</span></div><small>${esc(policyBasisLabel(rec.basis))} · ${fmt(rec.avgDailyDemand)}/day · ${rec.leadTimeDays}d · ${esc(slTag)}</small></div></div>
    <div class="rec-metrics">
      <div><span>Safety stock</span><strong>${fmt(rec.safetyStock)}</strong></div>
      <div><span>Reorder point</span><strong>${fmt(rec.reorderPoint)}</strong></div>
      <div><span>Target stock</span><strong>${fmt(rec.targetStock)}</strong></div>
      <div><span>Projected ATP</span><strong>${fmt(rec.projectedAtp)}${deltaText}</strong></div>
    </div>`;
  const bulkBtn = form.querySelector('[data-apply-modal-all]');
  if (bulkBtn) {
    const n = activePolicyRecs.items.filter(r => Number(r.recommendation.reorderPoint) > 0).length || activePolicyRecs.items.length;
    bulkBtn.textContent = `Apply to warehouse (${n} SKUs)`;
  }
  const useRec = forceRecommended || !cur.configured;
  form.elements.safetyStock.value = String(Number(useRec ? rec.safetyStock : cur.safetyStock));
  form.elements.reorderPoint.value = String(Number(useRec ? rec.reorderPoint : cur.reorderPoint));
  form.elements.targetStock.value = String(Number(useRec ? rec.targetStock : cur.targetStock));
  form.elements.leadTimeDays.value = String(useRec ? rec.leadTimeDays : (cur.leadTimeDays || rec.leadTimeDays));
}
async function refreshPolicyModalRecommendations(form, { forceRecommended = true } = {}) {
  const whId = form.elements.warehouseId?.value || form.dataset.warehouse;
  const lead = Number(form.elements.leadTimeDays?.value || 0);
  const sl = String(form.elements.serviceLevel?.value || '95');
  const qs = new URLSearchParams({ serviceLevel: sl });
  if (lead >= 1) qs.set('leadTimeDays', String(lead));
  try {
    const res = await account.request(apiPath(whId, `inventory/policies/recommendations?${qs}`));
    if (!form.isConnected) return;
    activePolicyRecs = { warehouseId: whId, items: res.items || [] };
    form.dataset.warehouse = whId;
    const prevSku = Number(form.elements.skuId?.value || 0);
    if (form.elements.skuId && activePolicyRecs.items.length) {
      form.elements.skuId.innerHTML = activePolicyRecs.items.map(row => `<option value="${row.skuId}" ${row.skuId === prevSku ? 'selected' : ''}>${esc(row.skuCode)} · ${esc(row.skuName)} (${esc(row.recommendation.abcClass || 'C')})</option>`).join('');
    }
    syncPolicyModalView(form, { forceRecommended });
  } catch (err) { toast(err.message, true); }
}
async function openPolicyDecisionModal({ warehouseId = null, skuId = null } = {}) {
  const picks = warehouses().filter(row => canManage(row.id));
  const wh = (warehouseId && picks.find(row => row.id === warehouseId))
    || (state.warehouse !== 'all' ? picks.find(row => row.id === state.warehouse) : null)
    || picks.find(row => row.id === activeFloorWarehouse()?.id)
    || picks[0];
  if (!wh) return toast('Stock policy approval requires manager access.', true);
  const defaultSl = skuId ? '95' : 'abc';
  let res;
  try { res = await account.request(apiPath(wh.id, `inventory/policies/recommendations?serviceLevel=${defaultSl}`)); }
  catch (err) { return toast(err.message, true); }
  const items = res.items || [];
  if (!items.length) return toast('Create at least one SKU first.', true);
  activePolicyRecs = { warehouseId: wh.id, items };
  const chosenSku = (skuId && items.find(row => row.skuId === Number(skuId))) || items.find(row => row.recommendation.policyDiffers) || items[0];
  const eligibleCount = items.filter(r => Number(r.recommendation.reorderPoint) > 0).length || items.length;
  const whField = state.warehouse === 'all' && !warehouseId
    ? `<label>Warehouse<select name="warehouseId" data-policy-wh required>${picks.map(row => `<option value="${esc(row.id)}" ${row.id === wh.id ? 'selected' : ''}>${esc(row.name)} (${esc(row.id.toUpperCase())})</option>`).join('')}</select></label>`
    : `<input type="hidden" name="warehouseId" value="${esc(wh.id)}">`;
  openOverlay(`${modalHeader('Stock policy decision', state.warehouse === 'all' && !warehouseId ? 'Review system-proposed Safety, ROP, Target & ATP' : `${wh.name} · System-proposed values`)}<form class="modal-form" data-stock-action="policy" data-warehouse="${esc(wh.id)}">${whField}<label>SKU<select name="skuId" data-policy-sku>${items.map(row => `<option value="${row.skuId}" ${row.skuId === chosenSku.skuId ? 'selected' : ''}>${esc(row.skuCode)} · ${esc(row.skuName)} (${esc(row.recommendation.abcClass || 'C')})</option>`).join('')}</select></label><div class="form-row form-row-lead-sl"><label>Lead time (days)<input type="number" name="leadTimeDays" data-policy-param min="1" max="365" step="1" value="${chosenSku.currentPolicy.leadTimeDays || chosenSku.recommendation.leadTimeDays}" required></label><label>Service level<select name="serviceLevel" data-policy-param><option value="abc" ${defaultSl === 'abc' ? 'selected' : ''}>By ABC (A 99% · B 95% · C 90%)</option><option value="95" ${defaultSl === '95' ? 'selected' : ''}>95% (Z = 1.65) · Standard</option><option value="99">99% (Z = 2.33) · High</option><option value="90">90% (Z = 1.28) · Lean</option></select></label></div><div class="rec-box" data-policy-rec-box></div><details class="manual-override"><summary>Manual override (optional)</summary><div class="manual-override-body"><div class="form-row-3"><label>Safety buffer<input type="number" name="safetyStock" min="0" step="any" value="0" required></label><label>Reorder point<input type="number" name="reorderPoint" min="0" step="any" value="0" required></label><label>Target stock<input type="number" name="targetStock" min="0" step="any" value="0" required></label></div><div class="manual-override-foot"><span class="muted">Adjust only when overriding system proposal.</span><button class="button secondary small" type="button" data-use-rec>Reset to recommended</button></div></div></details><div class="form-error" role="alert"></div><div class="modal-footer modal-footer-split"><button class="button secondary" type="button" data-apply-modal-all>Apply to warehouse (${eligibleCount} SKUs)</button><div class="inventory-actions"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Approve SKU</button></div></div></form>`);
  const form = overlay.querySelector('form[data-stock-action="policy"]');
  if (form) syncPolicyModalView(form, { forceRecommended: false });
}
async function applyRecommendedPolicies({ warehouseId = null, skuIds = null, leadTimeDays = null, serviceLevel = 95 } = {}) {
  const targets = warehouseId
    ? warehouses().filter(row => row.id === warehouseId && canManage(row.id))
    : selectedWarehouses().filter(row => canManage(row.id));
  if (!targets.length) return toast('Manager access required to approve policies.', true);
  let totalApplied = 0;
  try {
    for (const wh of targets) {
      const payload = {
        serviceLevel,
        ...(leadTimeDays ? { leadTimeDays: Number(leadTimeDays) } : {}),
        ...(skuIds ? { skuIds } : {}),
      };
      const res = await account.request(apiPath(wh.id, 'inventory/policies/apply-recommendations'), { method: 'POST', data: payload });
      totalApplied += Number(res.appliedCount || 0);
    }
    state.atpSelected = [];
    await loadData();
    toast(totalApplied ? `Approved system stock policy for ${totalApplied} SKU(s).` : 'All SKUs already match system recommendations.');
  } catch (err) { toast(err.message, true); }
}
async function applySelectedPolicies() {
  const grouped = new Map();
  for (const keyItem of state.atpSelected) {
    const [whId, skuStr] = keyItem.split(':');
    const skuId = Number(skuStr);
    if (!whId || !skuId || !canManage(whId)) continue;
    if (!grouped.has(whId)) grouped.set(whId, []);
    grouped.get(whId).push(skuId);
  }
  if (!grouped.size) return toast('Select at least one SKU first.', true);
  let totalApplied = 0;
  try {
    for (const [whId, skuIds] of grouped.entries()) {
      const res = await account.request(apiPath(whId, 'inventory/policies/apply-recommendations'), {
        method: 'POST',
        data: { skuIds, serviceLevel: 95 },
      });
      totalApplied += Number(res.appliedCount || 0);
    }
    state.atpSelected = [];
    await loadData();
    toast(`Approved system stock policy for ${totalApplied} selected SKU(s).`);
  } catch (err) { toast(err.message, true); }
}
async function optimizeAbcSlotting({ warehouseId = null, skuIds = null } = {}) {
  const targets = warehouseId
    ? warehouses().filter(row => row.id === warehouseId && canManage(row.id))
    : selectedWarehouses().filter(row => canManage(row.id));
  if (!targets.length) return toast('Manager access required to optimize slotting.', true);
  let totalSkus = 0, totalTransfers = 0;
  try {
    for (const wh of targets) {
      const payload = skuIds ? { skuIds } : {};
      const res = await account.request(apiPath(wh.id, 'inventory/abc-slotting/optimize'), { method: 'POST', data: payload });
      totalSkus += Number(res.optimizedSkuCount || 0);
      totalTransfers += Number(res.transferCount || 0);
    }
    await loadData();
    toast(totalSkus
      ? `Optimized ${totalSkus} SKU(s) (${totalTransfers} bin transfers). Floor map updated!`
      : 'All movable stock is already in optimal ABC bins.');
  } catch (err) { toast(err.message, true); }
}
async function saveAbcSchedule({ enabled, dayOfWeek, hour }) {
  const targets = selectedWarehouses().filter(row => canManage(row.id));
  if (!targets.length) return toast('Manager access required to configure weekly slotting.', true);
  try {
    for (const wh of targets) {
      await account.request(apiPath(wh.id, 'inventory/abc-slotting/schedule'), {
        method: 'PUT',
        data: { enabled, dayOfWeek, hour },
      });
    }
    await loadData();
    toast(enabled ? 'Weekly automatic ABC slotting schedule saved.' : 'Weekly automatic ABC slotting paused.');
  } catch (err) { toast(err.message, true); }
}
async function updatePutawayHint(warehouseId, skuId) {
  const hint = overlay.querySelector('[data-putaway-hint]');
  if (!hint || !skuId) return;
  try {
    const res = await account.request(apiPath(warehouseId, `inventory/putaway-suggestions?skuId=${encodeURIComponent(skuId)}&limit=3`));
    if (!hint.isConnected) return;
    hint.textContent = res.items.length
      ? `Optimal put-away (Class ${res.abcClass} · ${res.storageGroupLabel || 'General'}): ${res.items.map(b => `${b.binCode} (${b.reason})`).join(' · ')}`
      : (res.segregationWarning || `Class ${res.abcClass} · No eligible storage bins registered yet.`);
  } catch { if (hint.isConnected) hint.textContent = ''; }
}
async function submitStock(form) {
  const data = Object.fromEntries(new FormData(form)); const kind = form.dataset.stockAction, warehouse = form.dataset.warehouse;
  const button = form.querySelector('[type=submit]'), error = form.querySelector('.form-error'); button.disabled = true;
  try {
    if (kind === 'receipt') {
      const lines = [...form.querySelectorAll('[data-receipt-lines] .order-line')].map(row => ({
        skuId: Number(row.querySelector('[name=skuId]').value),
        quantity: row.querySelector('[name=quantity]').value
      }));
      const receipt = await account.request(apiPath(warehouse, 'inventory/receipts'), { method: 'POST', data: { code: data.code, supplierReference: data.supplierReference || '', lines } });
      await account.request(apiPath(warehouse, `inventory/receipts/${receipt.id}/post`), { method: 'POST', data: { idempotencyKey: key(), locationId: Number(data.locationId) } });
    } else if (kind === 'policy') {
      const targetWh = data.warehouseId || warehouse;
      await account.request(apiPath(targetWh, 'inventory/policies'), {
        method: 'PUT',
        data: { skuId: Number(data.skuId), safetyStock: data.safetyStock, reorderPoint: data.reorderPoint, targetStock: data.targetStock, leadTimeDays: Number(data.leadTimeDays || 0) }
      });
    } else {
      const path = { transfer: 'transfers', adjustment: 'adjustments', count: 'counts' }[kind];
      const payload = { ...data, idempotencyKey: requestKey(form) };
      for (const field of ['skuId', 'locationId', 'sourceLocationId', 'targetLocationId']) if (payload[field]) payload[field] = Number(payload[field]);
      if (kind === 'count') {
        const balance = state.data.balances.find(row => row.warehouseId === warehouse && row.skuId === Number(data.skuId) && row.location.id === Number(data.locationId));
        payload.expectedRevision = balance?.revision ?? 0;
      }
      await account.request(apiPath(warehouse, `inventory/${path}`), { method: 'POST', data: payload });
    }
    closeOverlay(); await loadData(); toast('Inventory transaction saved to the backend.');
  } catch (err) { error.textContent = err.message; error.classList.add('visible'); if (err.code !== 'NETWORK' && err.code !== 'RESPONSE') delete form.dataset.requestKey; button.disabled = false; }
}
async function postReceipt(id) {
  const receipt = state.data.receipts.find(row => row.id === id); if (!receipt) return;
  const warehouse = warehouses().find(row => row.id === receipt.warehouseId);
  try {
    const locs = (await account.request(apiPath(warehouse.id, 'inventory/locations'))).items.filter(row => row.active && row.kind === 'receiving');
    if (!locs.length) return toast('Create an active receiving location before posting this receipt.', true);
    await account.request(apiPath(warehouse.id, `inventory/receipts/${id}/post`), { method: 'POST', data: { idempotencyKey: key(), locationId: locs[0].id } });
    await loadData(); toast('Receipt posted into ' + locs[0].code + '.');
  } catch (error) { toast(error.message, true); }
}
async function submitOrderAction(form) {
  const orderId = form.dataset.orderId || overlay.querySelector('[data-order-id]')?.dataset.orderId;
  const drawerOrder = overlay.querySelector('[data-current-order]')?.dataset.currentOrder;
  const code = overlay.querySelector('.drawer-title h3')?.textContent;
  const current = allOrders().find(row => row.id === (orderId || drawerOrder || code)) || allOrders().find(row => row.code === code);
  if (!current) { toast('Could not identify this order. Reload and open it again.', true); return; }
  const warehouse = current.warehouseId, shipment = form.dataset.shipment, action = form.dataset.orderAction;
  const data = Object.fromEntries(new FormData(form));
  const payload = { ...data, idempotencyKey: requestKey(form), expectedRevision: current.revision };
  delete payload.packageCount; if (data.packageCount) payload.packageCount = Number(data.packageCount);
  if (action === 'pack') {
    const packShipment = current.shipments.find(item => item.id === shipment);
    const entries = [...form.querySelectorAll('[data-pack-line]')].map(node => ({
      skuId: Number(node.dataset.packLine),
      skuCode: node.querySelector('[name=verifySku]')?.value || '',
      quantity: node.querySelector('[name=verifyQty]')?.value || ''
    }));
    try {
      payload.lines = verifyPackSubmission(packShipment, entries);
      delete payload.verifySku;
      delete payload.verifyQty;
      scanAudio.play('success');
    } catch (err) {
      scanAudio.play('error');
      const box = form.querySelector('.form-error');
      if (box) { box.textContent = err.message; box.classList.add('visible'); }
      else toast(err.message, true);
      return;
    }
  }
  if (action === 'allocate') { /* order allocation accepts the order's outstanding lines by default */ }
  if (action === 'delivery') {
    if (data.outcome === 'delivered') payload.deliveryReference = data.deliveryReference;
    else payload.reason = data.reason;
  }
  const button = form.querySelector('[type=submit]'); button.disabled = true;
  try {
    const suffix = action === 'allocate' || action === 'cancel' ? `orders/${current.id}/${action}` : `orders/${current.id}/shipments/${shipment}/${action}`;
    await account.request(apiPath(warehouse, suffix), { method: 'POST', data: payload });
    closeOverlay(); await loadData(); toast('Order workflow updated.');
  } catch (error) { const box = form.querySelector('.form-error'); if (box) { box.textContent = error.message; box.classList.add('visible'); } else toast(error.message, true); if (error.code !== 'NETWORK' && error.code !== 'RESPONSE') delete form.dataset.requestKey; button.disabled = false; }
}
async function createOrder(form) {
  const values = Object.fromEntries(new FormData(form));
  const lines = [...form.querySelectorAll('.order-line')].map(row => ({ skuId: Number(row.querySelector('[name=skuId]').value), quantity: row.querySelector('[name=quantity]').value }));
  const warehouse = values.warehouseId; const button = form.querySelector('[type=submit]'), error = form.querySelector('.form-error'); button.disabled = true;
  try {
    const result = await account.request(apiPath(warehouse, 'orders'), { method: 'POST', data: { idempotencyKey: requestKey(form), code: values.code, customerName: values.customerName, shipTo: values.shipTo, reference: values.reference || '', priority: values.priority || 'standard', allowPartial: Boolean(form.elements.allowPartial?.checked), lines } });
    closeOverlay(); state.warehouse = warehouse; state.view = 'orders'; await loadData(); if (result.order) orderDetail(result.order.id); toast('Draft order created. Allocate stock when ready.');
  } catch (err) { error.textContent = err.message; error.classList.add('visible'); if (err.code !== 'NETWORK' && err.code !== 'RESPONSE') delete form.dataset.requestKey; button.disabled = false; }
}
async function exportRows() {
  const source = (state.view === 'orders' ? visibleOrders() : state.view === 'inventory' ? visibleBalances() : state.view === 'shipments' ? shipmentsForExport() : state.view === 'reports' ? state.data.ledger : allOrders()).map(row => ({
    ...row,
    ...(row.customerName !== undefined ? { customerName: maskPhone(row.customerName) } : {}),
    ...(row.customer !== undefined ? { customer: maskPhone(row.customer) } : {}),
    ...(row.shipTo !== undefined ? { shipTo: maskAddress(row.shipTo) } : {}),
    ...(row.reference !== undefined ? { reference: maskPhone(row.reference) } : {})
  }));
  const columns = source.length ? [...new Set(source.flatMap(row => Object.keys(row).filter(keyName => typeof row[keyName] !== 'object')))] : ['No records'];
  const csv = [columns, ...source.map(row => columns.map(col => row[col] ?? ''))].map(row => row.map(value => `"${String(value).replaceAll('"', '""')}"`).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = `oms-wms-${state.view}-${day()}.csv`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); toast(`Exported ${source.length} server records.`);
}
function shipmentsForExport() { return allOrders().flatMap(order => order.shipments.map(shipment => ({ ...shipment, orderCode: order.code, customer: order.customerName, warehouse: order.warehouseId }))); }

app.addEventListener('click', async event => {
  const target = event.target.closest('button,a,[data-close],[data-close-nav]'); if (!target) return;
  if (target.matches('[data-close]')) return closeOverlay();
  if (target.matches('[data-close-nav]')) { document.body.classList.remove('nav-open'); return; }
  if (target.matches('[data-menu]')) { document.body.classList.toggle('nav-open'); return; }
  if (target.dataset.jumpBinInventory) {
    state.view = 'inventory';
    state.invTab = 'balances';
    state.search = target.dataset.jumpBinInventory;
    await loadData();
    return;
  }
  if (target.dataset.jumpView) {
    state.view = target.dataset.jumpView;
    state.tab = target.dataset.jumpOrderTab || 'all';
    state.search = '';
    if (state.view === 'inventory' && target.dataset.jumpSub) state.invTab = target.dataset.jumpSub;
    if (state.view === 'inventory' && target.dataset.jumpAtp) state.atpFilter = target.dataset.jumpAtp;
    if (state.view === 'shipments' && target.dataset.jumpSub) state.shipTab = target.dataset.jumpSub;
    if (state.view === 'shipments' && target.dataset.jumpRet) state.returnTab = target.dataset.jumpRet;
    if (state.view === 'reports' && target.dataset.jumpSub) state.reportTab = target.dataset.jumpSub;
    document.body.classList.remove('nav-open');
    await loadData();
    return;
  }
  if (target.dataset.view) { state.view = target.dataset.view; state.tab = 'all'; state.search = ''; document.body.classList.remove('nav-open'); await loadData(); return; }
  if (target.matches('[data-login]')) return authUI.open();
  if (target.matches('[data-invitation]')) return authUI.open('invitation');
  if (target.matches('[data-open-import-orders]')) return openImportOrdersModal();
  if (target.matches('[data-open-demo-reset]')) return openDemoResetModal();
  if (target.matches('[data-export]')) return exportRows();
  if (target.matches('[data-reload]')) { await loadData(); return; }
  if (target.dataset.order) return orderDetail(target.dataset.order);
  if (target.dataset.tab) { state.tab = target.dataset.tab; state.search = ''; render(); return; }
  if (target.dataset.invTab) { state.invTab = target.dataset.invTab; state.search = ''; render(); return; }
  if (target.dataset.atpFilter) { state.atpFilter = target.dataset.atpFilter; render(); return; }
  if (target.matches('[data-clear-atp-sel]')) { state.atpSelected = []; render(); return; }
  if (target.dataset.shipTab) { state.shipTab = target.dataset.shipTab; state.tab = 'all'; state.search = ''; render(); return; }
  if (target.dataset.returnTab) { state.returnTab = target.dataset.returnTab; render(); return; }
  if (target.dataset.reportTab) { state.reportTab = target.dataset.reportTab; render(); return; }
  if (target.dataset.ledgerKindBtn) { state.ledgerKind = target.dataset.ledgerKindBtn; render(); return; }
  if (target.dataset.stockForm) return inventoryForm(target.dataset.stockForm);
  if (target.matches('[data-apply-all-recs]')) return applyRecommendedPolicies();
  if (target.matches('[data-apply-selected-recs]')) return applySelectedPolicies();
  if (target.dataset.applyRecSku) return applyRecommendedPolicies({ warehouseId: target.dataset.recWh, skuIds: [Number(target.dataset.applyRecSku)] });
  if (target.dataset.reviewPolicySku) return openPolicyDecisionModal({ warehouseId: target.dataset.recWh, skuId: Number(target.dataset.reviewPolicySku) });
  if (target.matches('[data-optimize-all-abc]')) return optimizeAbcSlotting();
  if (target.dataset.optimizeAbcSku) return optimizeAbcSlotting({ warehouseId: target.dataset.abcWh, skuIds: [Number(target.dataset.optimizeAbcSku)] });
  if (target.dataset.removeLine) { if (target.closest('.order-line')?.parentElement.querySelectorAll('.order-line').length > 1) target.closest('.order-line').remove(); return; }
  if (target.matches('[data-add-order-line]')) { const parent = overlay.querySelector('[data-order-lines]'); const first = parent?.querySelector('.order-line'); if (first) { const clone = first.cloneNode(true); clone.querySelector('[name=quantity]').value = '1'; parent.append(clone); } return; }
  if (target.dataset.postReceipt) return postReceipt(target.dataset.postReceipt);
  if (target.dataset.selectFloorWarehouse) {
    state.floorWarehouse = target.dataset.selectFloorWarehouse;
    state.search = '';
    if (state.warehouse !== 'all') {
      state.warehouse = state.floorWarehouse;
      await loadData();
    } else {
      render();
    }
    return;
  }
  if (target.dataset.selectWarehouse) { state.warehouse = target.dataset.selectWarehouse; state.floorWarehouse = state.warehouse; state.search = ''; await loadData(); return; }
  if (target.dataset.reconcileOpening) return openOpeningReconcile(Number(target.dataset.reconcileOpening), target.dataset.warehouse);
  if (target.dataset.cancelOpening) {
    try { await account.request(apiPath(target.dataset.warehouse, `inventory/opening-balances/${target.dataset.cancelOpening}/cancel`), { method: 'POST', data: {} }); await loadData(); toast('Opening stock batch cancelled.'); }
    catch (error) { toast(error.message, true); }
    return;
  }
  if (target.dataset.postOpening) {
    if (!confirm('Post this reconciled opening stock into the warehouse ledger? This can only be done once on a clean warehouse.')) return;
    try { await account.request(apiPath(target.dataset.warehouse, `inventory/opening-balances/${target.dataset.postOpening}/post`), { method: 'POST', data: {} }); await loadData(); toast('Reconciled opening stock posted.'); }
    catch (error) { toast(error.message, true); }
    return;
  }
  if (target.matches('[data-new-channel]')) return openChannelForm();
  if (target.matches('[data-new-sku-map]')) return openSkuMapForm();
  if (target.dataset.mapHeldSku !== undefined) {
    return openSkuMapForm({
      warehouseId: target.dataset.mapHeldWh,
      accountId: target.dataset.mapHeldAccount,
      channelSku: target.dataset.mapHeldSku,
    });
  }
  if (target.matches('[data-sample-csv]')) return downloadSampleOrdersCsv();
  if (target.dataset.reviewProposal) {
    const approve = target.dataset.proposalApprove === '1';
    try {
      await account.request(apiPath(target.dataset.proposalWh, `inventory/count-proposals/${target.dataset.reviewProposal}/review`), { method: 'POST', data: { approve } });
      await loadData();
      toast(approve ? 'Count variance approved and posted to stock ledger.' : 'Count variance rejected; stock unchanged.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (target.matches('[data-run-channel-sync], [data-fast-forward-sync]')) {
    if (state.warehouse === 'all') return toast('Choose one warehouse first.', true);
    const fastForward = target.matches('[data-fast-forward-sync]');
    try {
      const res = await account.request(apiPath(state.warehouse, 'channels/sync/run'), {
        method: 'POST',
        data: { simulateFailure: state.simulateSyncFail, fastForward },
      });
      await loadData();
      toast(`Channel sync: ${res.succeeded} succeeded, ${res.retrying} retrying, ${res.failed} failed, ${res.rateLimited} deferred.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (target.matches('[data-reconcile]')) {
    if (state.warehouse === 'all') return toast('Choose one warehouse before reconciling.', true);
    try { const result = await account.request(apiPath(state.warehouse, 'inventory/reconcile')); const output = document.querySelector('[data-reconcile-result]'); if (output) { output.hidden = false; output.textContent = result.consistent ? `Ledger consistent across ${result.checkedBalances} balances.` : `${result.mismatches.length} mismatch(es) found.`; } }
    catch (error) { toast(error.message, true); }
    return;
  }
  if (target.matches('[data-print-handover]')) return printHandoverManifest();
  if (target.dataset.reviewReturn) {
    const approve = target.dataset.returnApprove === '1';
    const returnId = target.dataset.reviewReturn;
    const whId = target.dataset.returnWh;
    if (!approve) return openReturnRejectModal(returnId, whId);
    try {
      await account.request(apiPath(whId, `returns/${returnId}/review`), {
        method: 'POST',
        data: { approve: true, idempotencyKey: key() },
      });
      await loadData();
      toast('Approved and posted to stock ledger.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (target.dataset.newReturn !== undefined) return openReturnForm(target.dataset.newReturn || 'return');
  if (target.dataset.qcReturn) return openReturnQcForm(target.dataset.qcReturn, target.dataset.warehouse);
  if (target.matches('[data-release-expired]')) {
    if (state.warehouse === 'all') return toast('Select one warehouse first.', true);
    try {
      const res = await account.request(apiPath(state.warehouse, 'orders/release-expired'), { method: 'POST', data: {} });
      await loadData();
      toast(`Released ${res.releasedCount} expired hold(s).`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (target.dataset.signoffDetail) {
    const row = state.data.signoffs.find(item => String(item.id) === target.dataset.signoffDetail); if (!row) return;
    openOverlay(`${modalHeader('Shift snapshot', `${row.shiftDate} · ${row.shiftCode} · ${row.phase}`)}<div class="drawer-body"><dl class="detail-list"><div><dt>Signed by</dt><dd>${esc(row.signedBy)}</dd></div><div><dt>Signed at</dt><dd>${new Date(row.signedAt).toLocaleString()}</dd></div><div><dt>Balance rows</dt><dd>${row.balanceCount}</dd></div><div><dt>Snapshot SHA-256</dt><dd>${esc(row.snapshotHash)}</dd></div></dl><h4>SKU totals</h4>${row.skuTotals.map(item => `<div class="line-item"><strong>${esc(item.skuCode)}</strong><span>${fmt(item.onHand)} on hand · ${fmt(item.reserved)} reserved</span></div>`).join('')}</div>`, 'drawer'); return;
  }
});
app.addEventListener('change', async event => {
  if (event.target.id === 'warehouse-select') { state.warehouse = event.target.value; if (state.warehouse !== 'all') state.floorWarehouse = state.warehouse; state.search = ''; state.atpSelected = []; await loadData(); return; }
  if (event.target.matches('[data-atp-select-all]')) {
    const visibleKeys = [...app.querySelectorAll('[data-atp-check]')].map(el => el.dataset.atpCheck);
    const next = new Set(state.atpSelected);
    if (event.target.checked) visibleKeys.forEach(k => next.add(k));
    else visibleKeys.forEach(k => next.delete(k));
    state.atpSelected = [...next];
    render();
    return;
  }
  if (event.target.matches('[data-atp-check]')) {
    const keyItem = event.target.dataset.atpCheck;
    const next = new Set(state.atpSelected);
    if (event.target.checked) next.add(keyItem);
    else next.delete(keyItem);
    state.atpSelected = [...next];
    render();
    return;
  }
  if (event.target.matches('[data-abc-sched-field]')) {
    const bar = event.target.closest('[data-abc-schedule-bar]');
    if (!bar) return;
    const enabled = Boolean(bar.querySelector('[data-abc-sched-field="enabled"]')?.checked);
    const dayOfWeek = Number(bar.querySelector('[data-abc-sched-field="dayOfWeek"]')?.value ?? 6);
    const hour = Number(bar.querySelector('[data-abc-sched-field="hour"]')?.value ?? 2);
    await saveAbcSchedule({ enabled, dayOfWeek, hour });
    return;
  }
  if (event.target.matches('[data-toggle-fail-sync]')) {
    state.simulateSyncFail = event.target.checked;
    toast(state.simulateSyncFail ? 'Simulated channel network failure ON (next sync will retry 1s→16s).' : 'Simulated channel network failure OFF.');
    return;
  }
  if (event.target.matches('[data-import-orders]')) {
    const file = event.target.files[0]; event.target.value = '';
    if (!file || state.warehouse === 'all') return;
    const data = new FormData(); data.append('file', file);
    try {
      const res = await account.request(apiPath(state.warehouse, 'orders/import-csv'), { method: 'POST', data });
      await loadData();
      toast(`Imported ${res.importedCount} order(s) (${res.replayedCount} already present).`);
    } catch (error) { toast(error.message, true); }
  }
});
app.addEventListener('input', event => {
  if (event.target.id === 'record-search') { state.search = event.target.value; render(); }
});
app.addEventListener('submit', async event => {
  const form = event.target;
  if (form.matches('[data-create-order]')) { event.preventDefault(); return createOrder(form); }
  if (form.matches('[data-stock-action]')) { event.preventDefault(); return submitStock(form); }
  if (form.matches('[data-order-action]')) { event.preventDefault(); return submitOrderAction(form); }
  if (form.matches('[data-opening-upload]')) { event.preventDefault(); return uploadOpeningBalance(form); }
  if (form.matches('[data-opening-reconcile]')) { event.preventDefault(); return submitOpeningReconcile(form); }
  if (form.matches('[data-shift-preview]')) { event.preventDefault(); return previewSignoff(form); }
  if (form.matches('[data-mega-sale-form]')) { event.preventDefault(); return submitMegaSale(form); }
});
overlay.addEventListener('submit', async event => {
  const form = event.target;
  if (form.matches('[data-create-order]')) { event.preventDefault(); return createOrder(form); }
  if (form.matches('[data-stock-action]')) { event.preventDefault(); return submitStock(form); }
  if (form.matches('[data-order-action]')) { event.preventDefault(); return submitOrderAction(form); }
  if (form.matches('[data-opening-reconcile]')) { event.preventDefault(); return submitOpeningReconcile(form); }
  if (form.matches('[data-create-return]')) { event.preventDefault(); return submitReturnCreate(form); }
  if (form.matches('[data-inspect-return]')) { event.preventDefault(); return submitReturnQc(form); }
  if (form.matches('[data-reject-return-form]')) { event.preventDefault(); return submitReturnReject(form); }
  if (form.matches('[data-create-channel]')) { event.preventDefault(); return submitChannelCreate(form); }
  if (form.matches('[data-create-sku-map]')) { event.preventDefault(); return submitSkuMapCreate(form); }
  if (form.matches('[data-import-orders-form]')) { event.preventDefault(); return submitImportOrders(form); }
  if (form.matches('[data-demo-reset-form]')) { event.preventDefault(); return submitDemoReset(form); }
});
overlay.addEventListener('change', async event => {
  if (event.target.matches('[data-suggest-sku]')) {
    const form = event.target.closest('form');
    if (form?.dataset.warehouse) updatePutawayHint(form.dataset.warehouse, event.target.value);
  }
  if (event.target.matches('[data-policy-sku]')) {
    const form = event.target.closest('form');
    if (form) syncPolicyModalView(form, { forceRecommended: false });
  }
  if (event.target.matches('[data-policy-wh]')) {
    const form = event.target.closest('form');
    if (form) await refreshPolicyModalRecommendations(form, { forceRecommended: false });
  }
  if (event.target.matches('[data-policy-param]')) {
    const form = event.target.closest('form');
    if (form) await refreshPolicyModalRecommendations(form, { forceRecommended: true });
  }
  if (event.target.matches('[data-return-wh]')) {
    const form = event.target.closest('form');
    const skuSelect = form?.querySelector('[name=skuId]');
    if (!skuSelect) return;
    try {
      const skuRows = (await account.request(apiPath(event.target.value, 'skus'))).items;
      skuSelect.innerHTML = skuRows.map(s => `<option value="${s.id}">${esc(s.code)} · ${esc(s.name)}</option>`).join('');
    } catch {}
  }
});
overlay.addEventListener('click', event => {
  const target = event.target.closest('button,[data-close]');
  if (!target) return;
  if (target.matches('[data-close]')) return closeOverlay();
  if (target.matches('[data-remove-line]')) {
    const lineRow = target.closest('.order-line');
    if (lineRow?.parentElement.querySelectorAll('.order-line').length > 1) lineRow.remove();
    return;
  }
  if (target.matches('[data-add-order-line]')) {
    const parent = overlay.querySelector('[data-order-lines]');
    const first = parent?.querySelector('.order-line');
    if (first) { const clone = first.cloneNode(true); clone.querySelector('[name=quantity]').value = '1'; parent.append(clone); }
    return;
  }
  if (target.matches('[data-add-receipt-line]')) {
    const parent = overlay.querySelector('[data-receipt-lines]');
    const first = parent?.querySelector('.order-line');
    if (first) { const clone = first.cloneNode(true); clone.querySelector('[name=quantity]').value = '1'; parent.append(clone); }
    return;
  }
  if (target.matches('[data-sample-csv]')) return downloadSampleOrdersCsv(overlay.querySelector('[data-import-orders-form] [name=warehouseId]')?.value);
  if (target.matches('[data-use-rec]')) {
    const form = target.closest('form');
    if (form) syncPolicyModalView(form, { forceRecommended: true });
    return;
  }
  if (target.matches('[data-apply-modal-all]')) {
    const form = target.closest('form');
    if (!form) return;
    const whId = form.elements.warehouseId?.value || form.dataset.warehouse;
    const leadTimeDays = Number(form.elements.leadTimeDays?.value || 5);
    const serviceLevel = String(form.elements.serviceLevel?.value || 'abc');
    target.disabled = true;
    closeOverlay();
    applyRecommendedPolicies({ warehouseId: whId, leadTimeDays, serviceLevel });
    return;
  }
  if (target.dataset.printLabel) printShippingLabel(target.dataset.orderId, target.dataset.printLabel);
});
overlay.addEventListener('keydown', event => { if (event.key !== 'Tab') return; const nodes = [...overlay.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href]')]; if (!nodes.length) return; if (event.shiftKey && document.activeElement === nodes[0]) { event.preventDefault(); nodes.at(-1).focus(); } else if (!event.shiftKey && document.activeElement === nodes.at(-1)) { event.preventDefault(); nodes[0].focus(); } });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && overlay.childElementCount) closeOverlay(); });

function openChannelForm() {
  const wh = selectedWarehouse();
  if (state.warehouse === 'all' || !wh) return toast('Select one warehouse first.', true);
  openOverlay(`${modalHeader('Connect marketplace channel', `Warehouse · ${wh.name}`)}<form class="modal-form" data-create-channel data-warehouse="${esc(wh.id)}"><div class="form-error" role="alert"></div><div class="form-row"><label>Platform<select name="platform"><option value="tiktok">TikTok Shop</option><option value="shopee">Shopee</option><option value="lazada">Lazada</option></select></label><label>Shop ID<input name="shopId" required maxlength="120" placeholder="SHOP-001"></label></div><label>Shop name<input name="shopName" required maxlength="150" placeholder="Flagship store"></label><div class="form-row"><label>Outbound API endpoint (optional)<input name="apiEndpoint" type="url" maxlength="300" placeholder="https://…"></label><label>API rate limit / min<input name="rateLimitPerMinute" type="number" min="1" max="10000" value="60" required></label></div><label class="checkbox-field"><input name="autoAllocate" type="checkbox"> Auto-allocate incoming webhook orders</label><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Create channel</button></div></form>`);
}
async function submitChannelCreate(form) {
  const values = Object.fromEntries(new FormData(form));
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  button.disabled = true;
  try {
    const res = await account.request(apiPath(form.dataset.warehouse, 'channels/accounts'), {
      method: 'POST',
      data: {
        platform: values.platform, shopId: values.shopId, shopName: values.shopName,
        apiEndpoint: values.apiEndpoint || '', rateLimitPerMinute: Number(values.rateLimitPerMinute || 60),
        autoAllocate: form.elements.autoAllocate.checked
      }
    });
    await loadData();
    openOverlay(`${modalHeader('Channel connected', 'Save this HMAC webhook secret now — it is only shown once.')}<div class="settings-body"><dl class="detail-list"><div><dt>Platform</dt><dd>${esc(res.platform.toUpperCase())} · ${esc(res.shopName)}</dd></div><div><dt>Webhook URL</dt><dd><code>${esc(location.origin + res.webhookPath)}</code></dd></div><div><dt>HMAC secret</dt><dd><code>${esc(res.webhookSecret)}</code></dd></div></dl><div class="modal-footer"><button class="button primary" type="button" data-close>Done</button></div></div>`);
  } catch (err) { box.textContent = err.message; box.classList.add('visible'); button.disabled = false; }
}
async function openSkuMapForm(prefill = {}) {
  const wh = prefill.warehouseId
    ? warehouses().find(row => row.id === prefill.warehouseId)
    : (state.warehouse === 'all' ? null : selectedWarehouse());
  if (!wh) return toast('Select one warehouse first.', true);
  let accounts, skus;
  try {
    [accounts, skus] = await Promise.all([
      account.request(apiPath(wh.id, 'channels/accounts')),
      account.request(apiPath(wh.id, 'skus'))
    ]);
  } catch (err) { return toast(err.message, true); }
  if (!accounts.items.length) return toast('Connect a marketplace channel first.', true);
  if (!skus.items.length) return toast('Create at least one Master SKU first.', true);
  openOverlay(`${modalHeader('Map channel SKU to Master SKU', `Warehouse · ${wh.name}`)}<form class="modal-form" data-create-sku-map data-warehouse="${esc(wh.id)}"><div class="form-error" role="alert"></div><label>Channel account<select name="accountId" required>${accounts.items.map(a => `<option value="${esc(a.id)}" ${prefill.accountId === a.id ? 'selected' : ''}>${esc(a.platform.toUpperCase())} · ${esc(a.shopName)}</option>`).join('')}</select></label><div class="form-row"><label>Channel SKU code<input name="channelSku" required maxlength="120" placeholder="TT-SKU-001" value="${esc(prefill.channelSku || '')}"></label><label>Master SKU<select name="masterSkuId" required>${skus.items.map(s => `<option value="${s.id}">${esc(s.code)} · ${esc(s.name)}</option>`).join('')}</select></label></div><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Save mapping</button></div></form>`);
}
async function submitSkuMapCreate(form) {
  const values = Object.fromEntries(new FormData(form));
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  button.disabled = true;
  try {
    const res = await account.request(apiPath(form.dataset.warehouse, 'channels/sku-mappings'), {
      method: 'POST',
      data: { accountId: values.accountId, channelSku: values.channelSku, masterSkuId: Number(values.masterSkuId) }
    });
    closeOverlay(); await loadData();
    toast(res.releasedHeldCount ? `Mapping saved & auto-released ${res.releasedHeldCount} held order(s)!` : 'Channel SKU mapping saved.');
  } catch (err) { box.textContent = err.message; box.classList.add('visible'); button.disabled = false; }
}
async function submitMegaSale(form) {
  if (state.warehouse === 'all') return toast('Select one warehouse first.', true);
  const values = Object.fromEntries(new FormData(form));
  const button = form.querySelector('[type=submit]');
  button.disabled = true;
  try {
    state.megaSaleResult = await account.request(apiPath(state.warehouse, 'operations/mega-sale-simulate'), {
      method: 'POST',
      data: {
        orderCount: Number(values.orderCount || 100),
        duplicatePercent: Number(values.duplicatePercent || 20),
        maxQtyPerOrder: Number(values.maxQtyPerOrder || 3),
      },
    });
    render();
    toast(`Mega Sale simulation done: ${state.megaSaleResult.allocatedOrders} allocated, ${state.megaSaleResult.duplicateWebhooksBlocked} duplicates blocked, 0 oversell.`);
  } catch (err) { toast(err.message, true); button.disabled = false; }
}
function openImportOrdersModal() {
  const picks = warehouses().filter(row => canWrite(row.id));
  const wh = state.warehouse === 'all' ? picks[0] : picks.find(row => row.id === state.warehouse);
  if (!wh) return toast('Select an assigned warehouse first.', true);
  const whOptions = picks.map(row => `<option value="${esc(row.id)}" ${row.id === wh.id ? 'selected' : ''}>${esc(row.name)} (${esc(row.id.toUpperCase())})</option>`).join('');
  openOverlay(`${modalHeader('Import orders (XLSX / CSV)')}<form class="modal-form" data-import-orders-form><div class="form-error" role="alert"></div><label>Warehouse<select name="warehouseId" required>${whOptions}</select></label><label>File (.xlsx, .csv)<input name="file" type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" required></label><div class="modal-footer modal-footer-split"><button class="button secondary small" type="button" data-sample-csv>${icon('download')}Sample CSV</button><div class="inventory-actions"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Import</button></div></div></form>`);
}
function openDemoResetModal() {
  openOverlay(`${modalHeader('Reset toàn bộ dữ liệu demo về 0', 'Đưa OMS–WMS và Mock Sales Channels về trạng thái sạch trước khi demo')}<form class="modal-form" data-demo-reset-form><div class="form-error" role="alert"></div><div class="reset-summary-box"><strong>Sẽ xóa sạch về 0:</strong><ul><li>Toàn bộ đơn hàng, vận đơn, phiếu lấy/đóng gói, hoàn hàng, đơn hủy &amp; hàng thất lạc.</li><li>Toàn bộ tồn kho (On hand / Reserved / ATP = 0), sổ cái, kiểm kê &amp; chốt ca.</li><li>Sơ đồ kho HCM trở về mặc định (27 ô mở P01–P03, xóa phân lớp ABC).</li><li>Đồng bộ reset luôn <strong>Mock Sales Channels</strong> (nhật ký sự kiện, đơn đã gửi, bộ đếm &amp; chế độ lỗi → OFF).</li></ul></div><p class="reset-keep-note"><strong>Giữ nguyên cấu hình gốc:</strong> 17 SKU thời trang (<code>SKU-001</code>…<code>SKU-017</code>), 3 tài khoản nhân viên kho (Minh, Lan, Huy), kết nối 3 sàn &amp; 51 ánh xạ SKU.</p><label class="checkbox-field"><input type="checkbox" name="seedOpeningStock"><span>Tự nạp lại sẵn tồn đầu kỳ mẫu (300 EA × 17 SKU thời trang = 5.100 EA)</span></label><div class="modal-footer"><button class="button secondary" type="button" data-close>Hủy</button><button class="button danger-solid" type="submit">${icon('refresh')}Reset ngay về 0</button></div></form>`);
}
async function submitDemoReset(form) {
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  const seedOpeningStock = Boolean(form.elements.seedOpeningStock?.checked);
  button.disabled = true;
  button.textContent = 'Đang reset…';
  try {
    const res = await account.request('operations/demo-reset', {
      method: 'POST',
      data: { seedOpeningStock, qtyPerSku: 300, resetMockChannels: true },
    });
    state.megaSaleResult = null;
    state.webhookResult = null;
    state.atpSelected = [];
    state.ledgerKind = 'all';
    state.tab = 'all';
    state.invTab = 'balances';
    state.atpFilter = 'all';
    state.shipTab = 'tracking';
    state.returnTab = 'all';
    state.search = '';
    state.view = 'overview';
    closeOverlay();
    await loadData();
    const mockNote = res.mockChannelsReset ? ' + Mock Sales Channels' : '';
    if (res.seedOpeningStock && res.seedInfo) {
      toast(`Đã reset sạch${mockNote} và nạp sẵn ${fmt(res.seedInfo.totalUnits)} EA (${res.seedInfo.seededSkus} SKU thời trang).`);
    } else {
      toast(`Đã reset toàn bộ OMS–WMS${mockNote} về 0.`);
    }
  } catch (err) {
    box.textContent = err.message || 'Không thể reset dữ liệu demo.';
    box.classList.add('visible');
    button.disabled = false;
    button.innerHTML = `${icon('refresh')}Reset ngay về 0`;
  }
}
async function submitImportOrders(form) {
  const warehouseId = form.elements.warehouseId.value;
  const file = form.elements.file.files?.[0];
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  if (!file || !warehouseId) return;
  button.disabled = true;
  const data = new FormData();
  data.append('file', file);
  data.append('autoAllocate', '1');
  try {
    const res = await account.request(apiPath(warehouseId, 'orders/import-csv'), { method: 'POST', data });
    closeOverlay();
    if (state.warehouse !== 'all') state.warehouse = warehouseId;
    await loadData();
    toast(`Imported ${res.importedCount} order(s) (${res.replayedCount} already present).`);
  } catch (err) {
    box.textContent = err.message;
    box.classList.add('visible');
    button.disabled = false;
  }
}
async function downloadSampleOrdersCsv(warehouseId = null) {
  const wh = (warehouseId && warehouses().find(w => w.id === warehouseId)) || selectedWarehouse();
  let skus = [];
  if (wh) {
    try { skus = (await account.request(apiPath(wh.id, 'skus'))).items; } catch {}
  }
  const s1 = skus[0]?.code || 'SKU-001';
  const s2 = skus[1]?.code || s1;
  const tag = new Date().toISOString().slice(11, 19).replaceAll(':', '');
  const csv = [
    'order_code,customer_name,ship_to,sku_code,quantity,priority',
    `POS-${tag}-1,Nguyen Van An 0901234567,"15 Ba Thang Hai, Q.10, TP.HCM",${s1},2,express`,
    `POS-${tag}-2,Tran Thi Binh 0912345678,"50 Nguyen Hue, Q.1, TP.HCM",${s1},1,standard`,
    `POS-${tag}-2,Tran Thi Binh 0912345678,"50 Nguyen Hue, Q.1, TP.HCM",${s2},1,standard`,
  ].join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = 'oms-sample-orders.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Downloaded sample orders CSV.');
}
async function openReturnRejectModal(returnId, warehouseId) {
  const ret = state.data.returns.find(r => r.id === returnId);
  if (!ret) return;
  openOverlay(`${modalHeader('Reject Staff QC', `${ret.code} · Return to Staff PDA for re-inspection`)}<form class="modal-form" data-reject-return-form data-warehouse="${esc(warehouseId)}" data-return-id="${esc(returnId)}"><div class="form-error" role="alert"></div><label>Rejection note for Staff<input name="note" required maxlength="500" placeholder="Recheck physical count, attach clearer damage reason…"></label><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button danger" type="submit">Reject &amp; send back to Staff</button></div></form>`);
}
async function submitReturnReject(form) {
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  button.disabled = true;
  try {
    await account.request(apiPath(form.dataset.warehouse, `returns/${form.dataset.returnId}/review`), {
      method: 'POST',
      data: { approve: false, note: form.elements.note?.value || '' },
    });
    closeOverlay();
    await loadData();
    toast('QC rejected and sent back to Staff PDA.');
  } catch (err) { box.textContent = err.message; box.classList.add('visible'); button.disabled = false; }
}
async function openReturnForm(kind = 'return') {
  const isLost = kind === 'lost';
  const picks = warehouses().filter(row => canWrite(row.id));
  const wh = state.warehouse === 'all' ? (activeFloorWarehouse() || picks[0]) : picks.find(row => row.id === state.warehouse);
  if (!wh) return toast('Select one warehouse first.', true);
  let skuRows;
  try { skuRows = (await account.request(apiPath(wh.id, 'skus'))).items; }
  catch (error) { return toast(error.message, true); }
  if (!skuRows.length) return toast('Create at least one SKU first.', true);
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const whField = state.warehouse === 'all'
    ? `<label>Warehouse<select name="warehouseId" data-return-wh required>${picks.map(row => `<option value="${esc(row.id)}" ${row.id === wh.id ? 'selected' : ''}>${esc(row.name)} (${esc(row.id.toUpperCase())})</option>`).join('')}</select></label>`
    : `<input type="hidden" name="warehouseId" value="${esc(wh.id)}">`;
  openOverlay(`${modalHeader(isLost ? 'Lost goods report' : 'Record 3PL return', state.warehouse === 'all' ? '' : `Warehouse · ${wh.name}`)}<form class="modal-form" data-create-return data-warehouse="${esc(wh.id)}"><input type="hidden" name="kind" value="${isLost ? 'lost' : 'return'}"><div class="form-error" role="alert"></div>${whField}<div class="form-row"><label>Return code<input name="code" required maxlength="80" value="${isLost ? 'LOST' : 'RMA'}-${stamp}"></label><label>3PL Carrier<input name="carrier" maxlength="150" placeholder="GHN, GHTK…"></label></div><label>Return tracking reference<input name="trackingReference" maxlength="200"></label><label>Reason<input name="reason" maxlength="500" placeholder="${isLost ? 'Lost in transit, missing parcel…' : 'Delivery failed, customer refused…'}"></label><div class="form-row"><label>SKU<select name="skuId" required>${skuRows.map(s => `<option value="${s.id}">${esc(s.code)} · ${esc(s.name)}</option>`).join('')}</select></label><label>${isLost ? 'Lost quantity' : 'Returned quantity'}<input type="number" name="quantity" min="0.000001" step="any" value="1" required></label></div><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">${isLost ? 'Submit lost report' : 'Record return'}</button></div></form>`);
}
async function submitReturnCreate(form) {
  const values = Object.fromEntries(new FormData(form));
  const whId = values.warehouseId || form.dataset.warehouse;
  const isLost = values.kind === 'lost';
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  button.disabled = true;
  try {
    await account.request(apiPath(whId, 'returns'), {
      method: 'POST',
      data: { code: values.code, kind: isLost ? 'lost' : 'return', carrier: values.carrier || '', trackingReference: values.trackingReference || '', reason: values.reason || '', lines: [{ skuId: Number(values.skuId), quantity: values.quantity }] }
    });
    closeOverlay();
    state.shipTab = 'returns';
    if (isLost) state.returnTab = 'pending';
    await loadData();
    toast(isLost ? 'Đã ghi nhận hàng thất lạc và chuyển thẳng sang mục Chờ duyệt của Quản lý.' : 'Đã ghi nhận đơn hoàn 3PL.');
  } catch (err) { box.textContent = err.message; box.classList.add('visible'); button.disabled = false; }
}
async function openReturnQcForm(returnId, warehouseId) {
  const ret = state.data.returns.find(r => r.id === returnId);
  if (!ret) return;
  const isLost = ret.kind === 'lost';
  let locations;
  try { locations = (await account.request(apiPath(warehouseId, 'inventory/locations'))).items.filter(l => l.active && ['bin', 'receiving'].includes(l.kind)); }
  catch (err) { return toast(err.message, true); }
  const locOptions = locations.map(l => `<option value="${l.id}">${esc(l.code)} · ${esc(l.kind)}</option>`).join('');
  openOverlay(`${modalHeader(isLost ? 'Resolve lost goods case' : 'Return QC inspection', `${ret.code} · Restock ATP, Damaged, or Lost`)}<form class="modal-form" data-inspect-return data-warehouse="${esc(warehouseId)}" data-return-id="${esc(returnId)}"><div class="form-error" role="alert"></div>${ret.lines.map(l => { const qtyVal = String(Number(l.receivedQty)); return `<div data-qc-line="${l.skuId}"><h4>${esc(l.skuCode)} · ${fmt(l.receivedQty)} ${esc(l.unit)}</h4><div class="form-row-3"><label>Restock (ATP)<input type="number" name="restockQty" min="0" step="any" value="${isLost ? '0' : esc(qtyVal)}" required></label><label>Damaged<input type="number" name="damagedQty" min="0" step="any" value="0" required></label><label>Lost / missing<input type="number" name="lostQty" min="0" step="any" value="${isLost ? esc(qtyVal) : '0'}" required></label></div><label>Restock destination<select name="destinationLocationId">${locOptions || '<option value="">No bin/receiving location</option>'}</select></label><label>QC note<input name="qcNote" maxlength="500" placeholder="Condition notes"></label></div>`; }).join('')}<div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">${isLost ? 'Resolve case' : 'Complete QC'}</button></div></form>`);
}
async function submitReturnQc(form) {
  const button = form.querySelector('[type=submit]'), box = form.querySelector('.form-error');
  button.disabled = true;
  const lines = [...form.querySelectorAll('[data-qc-line]')].map(node => ({
    skuId: Number(node.dataset.qcLine),
    restockQty: node.querySelector('[name=restockQty]').value,
    damagedQty: node.querySelector('[name=damagedQty]').value,
    lostQty: node.querySelector('[name=lostQty]')?.value || '0',
    destinationLocationId: Number(node.querySelector('[name=destinationLocationId]').value) || null,
    qcNote: node.querySelector('[name=qcNote]').value || ''
  }));
  try {
    await account.request(apiPath(form.dataset.warehouse, `returns/${form.dataset.returnId}/qc`), {
      method: 'POST',
      data: { idempotencyKey: requestKey(form), lines }
    });
    closeOverlay(); await loadData(); toast('Inspection saved and inventory updated.');
  } catch (err) { box.textContent = err.message; box.classList.add('visible'); if (err.code !== 'NETWORK' && err.code !== 'RESPONSE') delete form.dataset.requestKey; button.disabled = false; }
}
async function openPrintDocument(html) {
  const win = window.open('', '_blank', 'width=840,height=720');
  if (!win) { toast('Allow pop-ups to print labels or manifests.', true); return; }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
}
async function printShippingLabel(orderId, shipmentId) {
  const order = allOrders().find(item => item.id === orderId);
  const shipment = order?.shipments.find(item => item.id === shipmentId);
  if (!order || !shipment) return;
  let documentData = null;
  if (shipment.documentId) {
    try { documentData = await account.request(apiPath(order.warehouseId, `dispatch-documents/${shipment.documentId}`)); }
    catch (error) { toast(error.message, true); return; }
  }
  openPrintDocument(renderShippingLabelHtml({ order, shipment, documentData, warehouseName: warehouseName(order.warehouseId) }));
}
function printHandoverManifest() {
  const q = state.search.toLowerCase();
  const dispatched = allOrders()
    .flatMap(order => order.shipments.map(shipment => ({ ...shipment, order })))
    .filter(row => row.status === 'dispatched' && (!q || `${row.id} ${row.order.code} ${row.carrier} ${row.trackingReference}`.toLowerCase().includes(q)));
  if (!dispatched.length) return toast('No dispatched shipments available for handover.', true);
  const label = state.warehouse === 'all' ? 'All assigned warehouses' : warehouseName(state.warehouse);
  openPrintDocument(renderHandoverManifestHtml({ shipments: dispatched, warehouseLabel: label }));
}
async function previewSignoff(form) {
  const warehouse = warehouses().find(row => row.id === form.dataset.warehouse) || activeFloorWarehouse();
  if (!warehouse) return toast('Select one warehouse before signing a shift.', true);
  if (!canManage(warehouse.id)) return toast('Only a warehouse manager can sign a shift snapshot.', true);
  const values = Object.fromEntries(new FormData(form)); const host = form.parentElement.querySelector('[data-shift-result]');
  try {
    const query = new URLSearchParams(values); const preview = await account.request(apiPath(warehouse.id, `shift-signoffs/preview?${query}`));
    host.innerHTML = `<section class="shift-preview"><p><strong>${preview.balanceCount}</strong> balance rows · <strong>${preview.skuTotals.length}</strong> SKUs · Ledger cursor ${preview.ledgerCursor}</p><div class="table-scroll"><table><thead><tr><th>SKU</th><th>On hand</th><th>Reserved</th></tr></thead><tbody>${preview.skuTotals.map(row => `<tr><td>${esc(row.skuCode)} · ${esc(row.unit)}</td><td>${fmt(row.onHand)}</td><td>${fmt(row.reserved)}</td></tr>`).join('')}</tbody></table></div><form data-signoff-confirm data-warehouse="${esc(warehouse.id)}"><input type="hidden" name="shiftDate" value="${esc(values.shiftDate)}"><input type="hidden" name="shiftCode" value="${esc(preview.shiftCode)}"><input type="hidden" name="phase" value="${esc(values.phase)}"><input type="hidden" name="expectedSnapshotHash" value="${esc(preview.snapshotHash)}"><label class="checkbox-field"><input type="checkbox" name="confirmed" required> I reviewed and confirm this exact balance snapshot.</label><label>Note<input name="note" maxlength="500"></label><button class="button primary" type="submit">Sign ${esc(values.phase)} snapshot</button></form></section>`;
  } catch (error) { host.innerHTML = `<p class="form-error visible">${esc(error.message)}</p>`; }
}
async function uploadOpeningBalance(form) {
  const button = form.querySelector('[type=submit]'); button.disabled = true;
  try {
    const data = new FormData(form);
    await account.request(apiPath(form.dataset.warehouse, 'inventory/opening-balances'), { method: 'POST', data });
    await loadData(); toast('Opening CSV staged. Compare its source hash, row count and SKU totals before reconciling.');
  } catch (error) { toast(error.message, true); button.disabled = false; }
}
async function openOpeningReconcile(batchId, warehouse) {
  try {
    const batch = await account.request(apiPath(warehouse, `inventory/opening-balances/${batchId}`));
    const totals = batch.skuTotals.map(row => `<div class="opening-total-line"><strong>${esc(row.skuCode)} · ${esc(row.unit)}</strong><input name="quantity" type="number" min="0" step="any" required aria-label="Independent quantity for ${esc(row.skuCode)}"><input type="hidden" name="skuCode" value="${esc(row.skuCode)}"></div>`).join('');
    openOverlay(`${modalHeader('Reconcile opening stock', `Batch ${batch.code} · ${batch.lineCount} staged rows`)}<form class="modal-form opening-reconcile-form" data-opening-reconcile data-warehouse="${esc(warehouse)}" data-batch="${batchId}"><p class="form-note">Enter the independently checked source-file SHA-256, row count and SKU totals from your signed source report. These must be verified outside this upload.</p><label>Independent source SHA-256<input name="expectedSourceSha256" minlength="64" maxlength="64" required autocomplete="off"></label><label>Independently checked CSV row count<input name="expectedLineCount" type="number" min="1" step="1" required></label><h4>Independent totals by SKU</h4>${totals}<div class="form-error" role="alert"></div><div class="modal-footer"><button class="button secondary" type="button" data-close>Cancel</button><button class="button primary" type="submit">Reconcile batch</button></div></form>`, 'modal');
  } catch (error) { toast(error.message, true); }
}
async function submitOpeningReconcile(form) {
  const button = form.querySelector('[type=submit]'); button.disabled = true;
  const totals = [...form.querySelectorAll('.opening-total-line')].map(row => ({ skuCode: row.querySelector('[name=skuCode]').value, quantity: row.querySelector('[name=quantity]').value }));
  const data = { expectedSourceSha256: form.elements.expectedSourceSha256.value.trim(), expectedLineCount: Number(form.elements.expectedLineCount.value), skuTotals: totals };
  try {
    await account.request(apiPath(form.dataset.warehouse, `inventory/opening-balances/${form.dataset.batch}/reconcile`), { method: 'POST', data });
    closeOverlay(); await loadData(); toast('Opening stock reconciled against your independent totals.');
  } catch (error) { const box = form.querySelector('.form-error'); box.textContent = error.message; box.classList.add('visible'); button.disabled = false; }
}
document.addEventListener('submit', async event => {
  const form = event.target;
  if (form.matches('[data-signoff-confirm]')) {
    event.preventDefault(); const values = Object.fromEntries(new FormData(form)); values.confirmed = form.elements.confirmed.checked; values.idempotencyKey = requestKey(form);
    const button = form.querySelector('[type=submit]'); button.disabled = true;
    try { await account.request(apiPath(form.dataset.warehouse, 'shift-signoffs'), { method: 'POST', data: values }); await loadData(); toast('Shift snapshot signed and saved.'); }
    catch (error) { toast(error.message, true); if (error.code !== 'NETWORK' && error.code !== 'RESPONSE') delete form.dataset.requestKey; button.disabled = false; }
  }
});

function updateLiveStatusPill() {
  const pill = document.querySelector('[data-ledger-live-pill]');
  if (!pill) return;
  if (state.ledgerLiveStatus === 'connected') {
    pill.className = 'seg-pill seg-ok';
    pill.textContent = '● Đang cập nhật real-time';
  } else {
    pill.className = 'subtle-pill';
    pill.textContent = 'Đang kết nối real-time…';
  }
}

function isUserInteractingWithForm() {
  const el = document.activeElement;
  if (document.body.classList.contains('overlay-open')) return true;
  return Boolean(el && el.matches?.('select,input,textarea'));
}

function ensureLiveWatch() {
  const user = account.currentUser;
  const targetWh = activeFloorWarehouse()?.id || '';
  if (!user || !targetWh) {
    stopLiveWatch?.(); stopLiveWatch = null; liveWatchedWh = ''; liveWatchedUser = ''; liveSeenConnected = false;
    return;
  }
  const uid = String(user.id);
  if (stopLiveWatch && liveWatchedWh === targetWh && liveWatchedUser === uid) return;
  stopLiveWatch?.();
  liveWatchedWh = targetWh;
  liveWatchedUser = uid;
  liveSeenConnected = false;
  stopLiveWatch = watchWarehouse({
    warehouseId: targetWh,
    userId: uid,
    after: 0,
    onChange: () => {
      if (!liveSeenConnected) return;
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = setTimeout(() => {
        if (!account.currentUser || state.loading) return;
        if (isUserInteractingWithForm()) { liveNeedsRefresh = true; return; }
        liveNeedsRefresh = false;
        const scrollY = window.scrollY;
        loadData().then(() => window.scrollTo({ top: scrollY }));
      }, 400);
    },
    onStatus: status => {
      if (status === 'connected') liveSeenConnected = true;
      if (state.ledgerLiveStatus === status) return;
      state.ledgerLiveStatus = status;
      updateLiveStatusPill();
    },
    onAccessLost: () => {
      stopLiveWatch?.(); stopLiveWatch = null; liveWatchedWh = ''; liveSeenConnected = false;
    },
  });
}

document.addEventListener('focusout', () => {
  if (!liveNeedsRefresh) return;
  setTimeout(() => {
    if (liveNeedsRefresh && !isUserInteractingWithForm() && account.currentUser && !state.loading) {
      liveNeedsRefresh = false;
      const scrollY = window.scrollY;
      loadData().then(() => window.scrollTo({ top: scrollY }));
    }
  }, 150);
});

account.subscribe(user => {
  if (redirectOperatorToScanner(user)) return;
  const nextId = user?.id || null;
  if (nextId !== lastUserId) { state.generation++; state.data = emptyData(); state.error = ''; state.warehouse = 'all'; state.floorWarehouse = null; state.search = ''; lastUserId = nextId; }
  render(); if (user) { loadData(); ensureLiveWatch(); } else { stopLiveWatch?.(); stopLiveWatch = null; liveWatchedWh = ''; }
});
app.addEventListener('change', event => {
  if (event.target.matches('[data-ledger-kind]')) {
    state.ledgerKind = event.target.value || 'all';
    render();
  }
});
document.title = 'OMS-WMS — Operations overview';
render();
account.initialize(error => { state.error = error.message; render(); }).then(() => { if (account.currentUser && state.generation === 0) { loadData(); ensureLiveWatch(); } }).catch(() => {});

