import { createServerAccount } from './server-auth.js';
import { mountServerAccount } from './server-account-ui.js';
import { icon } from './icons.js';
import { mountCatalog, mountWarehouseSetup } from './server-catalog.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const studio = location.pathname.includes('/warehouse-editor/');
const root = document.querySelector(studio ? '#editor' : '#app');
const selectedWarehouse = new URLSearchParams(location.search).get('warehouse');
const account = createServerAccount();
let warehouse = null, requestVersion = 0, ready = false;
root.innerHTML = `<aside class="sidebar"><a class="brand" href="/"><span class="brand-mark">${icon('box')}</span><span>OMS<span class="brand-divider">/</span>WMS<small>LOGISTICS WORKSPACE</small></span></a>
  <p class="nav-label">WORKSPACE</p><nav aria-label="Main navigation"><a class="nav-item ${studio ? '' : 'active'}" href="/">${icon('grid')}<span>My warehouses</span></a><a class="nav-item" href="/admin/" id="staff-admin" hidden>${icon('users')}<span>Staff & access</span></a></nav>
  <div class="sidebar-bottom"><p class="server-mode">Connected workspace</p><p class="server-phase">Operations workspace · live inventory & layouts</p></div></aside>
  <div class="main-shell"><header class="topbar"><div class="breadcrumb"><span>Workspace</span>${icon('right')}<strong>${studio ? 'Warehouse Studio' : 'My warehouses'}</strong></div><div class="topbar-actions" id="server-account"></div></header>
  <main class="server-main"><div id="server-message" role="status" aria-live="polite" hidden></div><div id="server-content"><p>Connecting to your workspace…</p></div></main></div>`;
document.title = studio ? 'Warehouse Studio — Workspace access' : 'OMS-WMS — My warehouses';
const content = root.querySelector('#server-content');
const message = root.querySelector('#server-message');
function showError(error) {
  message.textContent = error.message;
  message.hidden = false;
}
const authUI = mountServerAccount({host:root.querySelector('#server-account'), account, onError:showError});

function warehouseCard(row) {
  const href = '/warehouse-editor/index.html?warehouse=' + encodeURIComponent(row.id);
  return `<article class="card server-warehouse"><span class="warehouse-symbol">${icon('warehouse')}</span><div><span class="eyebrow">${escape(row.id)}</span><h2>${escape(row.name)}</h2><p>${escape(row.role)} access</p></div><a class="button secondary" href="${href}">Open warehouse ${icon('arrow')}</a></article>`;
}

function render() {
  const user = account.currentUser;
  root.querySelector('#staff-admin').hidden = !user?.isAdmin;
  if (user && !user.isAdmin && user.warehouses.length && user.warehouses.every(row => row.role === 'operator')) {
    content.innerHTML = '<section class="card server-welcome"><h1>Opening scanner workspace</h1><p>Your operator account uses the separate warehouse scanner app.</p></section>';
    location.replace('/staff/?warehouse=' + encodeURIComponent(user.warehouses[0].id));
    return;
  }
  if (!user) {
    content.innerHTML = `<section class="card server-welcome"><span class="warehouse-symbol">${icon('warehouse')}</span><h1>${studio ? 'Warehouse Studio' : 'Welcome to OMS-WMS'}</h1><p>Log in to open the warehouses assigned to your account.</p><div class="server-actions"><button class="button primary" data-login>Log in</button><button class="button secondary" data-invitation>Accept invitation</button></div><p class="server-help">Your administrator provides an invitation to join the workspace.</p></section>`;
    return;
  }
  if (!studio) {
    content.innerHTML = `<div class="page-heading"><div><div class="eyebrow">YOUR WORKSPACE</div><h1>My warehouses</h1><p>Welcome, ${escape(user.displayName)}. Open a warehouse to view your access.</p></div>${user.isAdmin ? '<a href="/admin/" class="button primary">Manage staff & access</a>' : ''}</div>
      <section class="server-grid" aria-label="Assigned warehouses">${user.warehouses.filter(row => user.isAdmin || row.role !== 'operator').map(warehouseCard).join('') || '<div class="card server-empty"><h2>Manager workspace access is not assigned</h2><p>Operator accounts open the separate warehouse scanner app. Ask an administrator to grant manager or read-only access if you need this workspace.</p></div>'}</section>
      <section class="card server-roadmap" id="warehouse-setup"><h2>Workspace setup</h2><p>Open a warehouse to manage catalogs and draft/published layouts.</p></section>`;
    if(user.isAdmin) mountWarehouseSetup(content.querySelector('#warehouse-setup'), account);
    return;
  }
  if (!warehouse) {
    content.innerHTML = '<section class="card server-empty"><h1>Warehouse Studio</h1><p>Select an assigned warehouse to continue.</p><a href="/" class="button secondary">Back to my warehouses</a></section>';
    return;
  }
  content.innerHTML = `<div class="page-heading"><div><div class="eyebrow">WAREHOUSE STUDIO · ${escape(warehouse.id)}</div><h1>${escape(warehouse.name)}</h1><p>Your role is ${escape(warehouse.role)}.</p></div><a class="button secondary" href="/">Back to my warehouses</a></div>
    <section class="card server-details"><h2>Warehouse access</h2><p>Your account can access this warehouse. Manage catalogs and publish warehouse plans below.</p>
    ${warehouse.role === 'manager' ? `<form id="warehouse-name-form"><label for="warehouse-name">Warehouse name</label><div class="server-name-row"><input id="warehouse-name" name="name" value="${escape(warehouse.name)}" maxlength="120" required><button class="button primary" type="submit">Save name</button></div><p class="auth-error" role="alert" hidden></p></form>` : '<p class="server-help">A warehouse manager can update warehouse details.</p>'}</section><div id="warehouse-catalog"></div>`;
  mountCatalog(content.querySelector('#warehouse-catalog'), account, warehouse);
}

async function loadWarehouse() {
  if (!studio || !selectedWarehouse || !account.currentUser) return;
  const sequence = ++requestVersion;
  try {
    const detail = await account.warehouse(selectedWarehouse);
    if (sequence !== requestVersion) return;
    if (!account.currentUser?.isAdmin && detail.role === 'operator') {
      location.replace('/staff/?warehouse=' + encodeURIComponent(detail.id));
      return;
    }
    warehouse = detail;
    render();
  } catch (error) {
    if (sequence !== requestVersion) return;
    warehouse = null;
    render();
    showError(error);
  }
}

account.subscribe(() => {
  requestVersion++;
  warehouse = null;
  message.hidden = true;
  render();
  loadWarehouse();
});
content.addEventListener('click', event => {
  if (event.target.closest('[data-login]')) authUI.open();
  if (event.target.closest('[data-invitation]')) authUI.open('invitation');
});
content.addEventListener('submit', async event => {
  if (event.target.id !== 'warehouse-name-form') return;
  event.preventDefault();
  const form = event.target, errorBox = form.querySelector('.auth-error');
  const name = form.elements.name.value.trim();
  if (!name) { errorBox.textContent = 'Enter a warehouse name.'; errorBox.hidden = false; return; }
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  const owner = account.currentUser?.id;
  try {
    await account.renameWarehouse(selectedWarehouse, name);
    if (account.currentUser?.id !== owner) return;
    await loadWarehouse();
    message.textContent = 'Warehouse name saved.';
    message.hidden = false;
  } catch (error) {
    if (form.isConnected) { errorBox.textContent = error.message; errorBox.hidden = false; }
    else showError(error);
    await account.refresh().catch(showError);
  } finally { submit.disabled = false; }
});
function acceptLink() {
  const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (!invite) return;
  history.replaceState(null, '', location.pathname + location.search);
  authUI.open('invitation', invite);
}
window.addEventListener('hashchange', acceptLink);
try { await account.initialize(showError); ready = true; }
catch (error) { render(); showError(error); }
if (ready) acceptLink();
