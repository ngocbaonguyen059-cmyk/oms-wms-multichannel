const state = {
  channelId: 'A',
  targetBaseUrl: '',
  mockTarget: true,
  events: [],
  orders: [],
  channelsState: [],
  bulkState: null,
  logFilter: 'ALL',
};

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function fmtTime(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function fmtGap(gapMs) {
  if (gapMs === null || gapMs === undefined) return '';
  if (gapMs < 1000) return ` (+${gapMs}ms)`;
  return ` (+${(gapMs / 1000).toFixed(1)}s)`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function currentTarget() {
  return $('#target-url').value.trim() || state.targetBaseUrl;
}

function setScenarioFeedback(text) {
  const el = $('#scenario-feedback');
  if (el) el.textContent = text;
}

function renderOrderPicker() {
  const select = $('#order-id-select');
  const current = select.value;
  const forChannel = state.orders.filter((o) => o.channelId === state.channelId);
  const list = forChannel.length ? forChannel : state.orders;
  select.innerHTML =
    '<option value="">-- Pick recent order --</option>' +
    list
      .slice(0, 50)
      .map((o) => `<option value="${esc(o.externalOrderId)}">${esc(o.externalOrderId)} (${esc(o.paymentStatus)})</option>`)
      .join('');
  if (current && list.some((o) => o.externalOrderId === current)) {
    select.value = current;
  } else if (list[0] && !$('#order-id-input').value.trim()) {
    $('#order-id-input').value = list[0].externalOrderId;
  }
}

function renderBulk() {
  const b = state.bulkState;
  if (!b) return;
  const pct = b.total > 0 ? Math.min(100, Math.round((b.sent / b.total) * 100)) : 0;
  $('#bulk-progress-fill').style.width = `${pct}%`;
  const statusLabel = b.running
    ? `Running (${b.sent} / ${b.total})`
    : b.stopped
      ? `Stopped (${b.sent} / ${b.total})`
      : b.finishedAt
        ? `Done (${b.sent} / ${b.total})`
        : `Idle (0 / ${b.total})`;
  $('#bulk-progress-text').textContent = statusLabel;
  $('#cnt-sent').textContent = String(b.sent);
  $('#cnt-accepted').textContent = String(b.accepted);
  $('#cnt-rejected').textContent = String(b.rejected);
  $('#cnt-alloc').textContent = String(b.allocationFailed);
  $('#cnt-failed').textContent = String(b.failed);
  $('#btn-bulk-start').disabled = b.running;
  $('#btn-bulk-stop').disabled = !b.running;
}

function rowTone(status) {
  if (status === 'ACCEPTED') return { row: 'row-accepted', tag: 'accepted' };
  if (status === 'REJECTED') return { row: 'row-rejected', tag: 'rejected' };
  return { row: 'row-failed', tag: 'failed' };
}

function renderEventLog() {
  const tbody = $('#event-log-body');
  const filtered = state.logFilter === 'ALL'
    ? state.events
    : state.events.filter((e) => e.channelId === state.logFilter);

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No events matching filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered
    .slice(0, 200)
    .map((e) => {
      const tone = rowTone(e.status);
      const httpLabel = e.httpStatus === null ? 'ERR' : String(e.httpStatus);
      return `<tr class="${tone.row}">
        <td>${esc(fmtTime(e.timestamp))}</td>
        <td><strong>Channel ${esc(e.channelId)}</strong></td>
        <td><code>${esc(e.event)}</code></td>
        <td><span class="status-tag ${tone.tag}">${esc(httpLabel)} · ${esc(e.status)}</span></td>
        <td>${esc(e.latencyMs)} ms</td>
        <td class="resp-cell">${esc(e.responseSummary)}</td>
      </tr>`;
    })
    .join('');
}

function renderChannelStates() {
  const host = $('#channel-state-grid');
  host.innerHTML = state.channelsState
    .map((ch) => {
      const modeActive = ch.failureMode !== 'OFF' ? 'mode-active' : '';
      const pushesHtml = ch.recentPushes.length
        ? `<ul class="push-list">${ch.recentPushes
            .map(
              (p) => `<li class="push-item ${p.outcome === 'OK' ? 'ok' : 'fail'}">
                <span><strong>${esc(p.endpoint)}</strong> #${p.attemptNumber}${esc(fmtGap(p.gapMs))} · ${esc(p.httpStatus)} — ${esc(p.summary)}</span>
                <span>${esc(fmtTime(p.timestamp))}</span>
              </li>`,
            )
            .join('')}</ul>`
        : '<div class="push-empty">No incoming pushes yet.</div>';

      return `<div class="channel-card">
        <div class="channel-card-head">
          <strong>${esc(ch.name)} (${esc(ch.platformLabel)})</strong>
          <span class="hint">${ch.skuCount} SKUs (${ch.unmappedSkuCount} unmapped)</span>
        </div>
        <div class="channel-meta">
          <span>Last push: <strong>${esc(fmtTime(ch.lastPushAt))}</strong></span>
          <span>Failures: <strong>${ch.failureCount}</strong></span>
        </div>
        <div class="mode-row">
          <label for="mode-${ch.id}">Failure mode</label>
          <select id="mode-${ch.id}" data-failure-mode="${ch.id}" class="${modeActive}">
            <option value="OFF" ${ch.failureMode === 'OFF' ? 'selected' : ''}>OFF (Normal)</option>
            <option value="ALWAYS_500" ${ch.failureMode === 'ALWAYS_500' ? 'selected' : ''}>ALWAYS_500</option>
            <option value="TIMEOUT" ${ch.failureMode === 'TIMEOUT' ? 'selected' : ''}>TIMEOUT (~10s)</option>
            <option value="RANDOM_50" ${ch.failureMode === 'RANDOM_50' ? 'selected' : ''}>RANDOM_50</option>
          </select>
        </div>
        ${pushesHtml}
      </div>`;
    })
    .join('');
}

function connectSse() {
  const pill = $('#sse-status');
  const source = new EventSource('/api/events/stream');

  source.addEventListener('connected', () => {
    pill.textContent = 'SSE Live';
    pill.className = 'pill pill-live';
  });

  source.addEventListener('event', (ev) => {
    const entry = JSON.parse(ev.data);
    state.events.unshift(entry);
    if (state.events.length > 500) state.events.length = 500;
    renderEventLog();
  });

  source.addEventListener('clear', () => {
    state.events = [];
    renderEventLog();
  });

  source.addEventListener('reset', (ev) => {
    const payload = JSON.parse(ev.data);
    state.events = [];
    state.orders = [];
    if (Array.isArray(payload.channelsState)) {
      state.channelsState = payload.channelsState;
    }
    const orderInput = $('#order-id-input');
    if (orderInput) orderInput.value = '';
    setScenarioFeedback('');
    renderOrderPicker();
    renderEventLog();
    renderChannelStates();
  });

  source.addEventListener('channelState', (ev) => {
    state.channelsState = JSON.parse(ev.data);
    renderChannelStates();
  });

  source.addEventListener('bulk', (ev) => {
    state.bulkState = JSON.parse(ev.data);
    renderBulk();
  });

  source.addEventListener('orders', (ev) => {
    state.orders = JSON.parse(ev.data);
    renderOrderPicker();
  });

  source.onerror = () => {
    pill.textContent = 'Reconnecting...';
    pill.className = 'pill pill-offline';
  };
}

function bindEvents() {
  // Channel picker ("Send as")
  $('#channel-picker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-channel]');
    if (!btn) return;
    state.channelId = btn.dataset.channel;
    document.querySelectorAll('#channel-picker .ch-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.channel === state.channelId);
    });
    renderOrderPicker();
  });

  // Order ID picker sync
  $('#order-id-select').addEventListener('change', (e) => {
    if (e.target.value) $('#order-id-input').value = e.target.value;
  });

  // Single events
  $('#btn-new-order').addEventListener('click', async () => {
    try {
      const res = await api('/api/send/order', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
          paymentStatus: $('#new-order-payment').value,
        }),
      });
      if (res.externalOrderId) $('#order-id-input').value = res.externalOrderId;
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-cancel-order').addEventListener('click', async () => {
    const externalOrderId = $('#order-id-input').value.trim();
    if (!externalOrderId) return alert('Enter or pick an Order ID first.');
    try {
      await api('/api/send/cancel', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
          externalOrderId,
        }),
      });
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-report-return').addEventListener('click', async () => {
    const externalOrderId = $('#order-id-input').value.trim();
    if (!externalOrderId) return alert('Enter or pick an Order ID first.');
    try {
      await api('/api/send/return', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
          externalOrderId,
        }),
      });
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-payment-status').addEventListener('click', async () => {
    const externalOrderId = $('#order-id-input').value.trim();
    if (!externalOrderId) return alert('Enter or pick an Order ID first.');
    try {
      await api('/api/send/payment', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
          externalOrderId,
          paymentStatus: $('#payment-update-status').value,
        }),
      });
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-stock-snapshot').addEventListener('click', async () => {
    try {
      await api('/api/send/stock-snapshot', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
        }),
      });
    } catch (err) {
      alert(err.message);
    }
  });

  // Bulk send
  $('#btn-bulk-start').addEventListener('click', async () => {
    try {
      const res = await api('/api/bulk/start', {
        method: 'POST',
        body: JSON.stringify({
          channelId: state.channelId,
          targetBaseUrl: currentTarget(),
          count: Number($('#bulk-count').value || 200),
          speed: $('#bulk-speed').value,
          skuMix: $('#bulk-mix').value,
        }),
      });
      state.bulkState = res.bulkState;
      renderBulk();
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-bulk-stop').addEventListener('click', async () => {
    try {
      const res = await api('/api/bulk/stop', { method: 'POST' });
      state.bulkState = res.bulkState;
      renderBulk();
    } catch (err) {
      alert(err.message);
    }
  });

  // Exception scenarios
  document.querySelectorAll('[data-scenario]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await api(`/api/scenarios/${btn.dataset.scenario}`, {
          method: 'POST',
          body: JSON.stringify({
            channelId: state.channelId,
            targetBaseUrl: currentTarget(),
          }),
        });
        setScenarioFeedback(res.summary);
      } catch (err) {
        setScenarioFeedback(`Error: ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  // Channel failure mode toggles
  $('#channel-state-grid').addEventListener('change', async (e) => {
    const sel = e.target.closest('[data-failure-mode]');
    if (!sel) return;
    try {
      await api(`/api/channels/${sel.dataset.failureMode}/failure-mode`, {
        method: 'PATCH',
        body: JSON.stringify({ failureMode: sel.value }),
      });
    } catch (err) {
      alert(err.message);
    }
  });

  // Log filter & clear
  $('#log-channel-filter').addEventListener('change', (e) => {
    state.logFilter = e.target.value;
    renderEventLog();
  });

  $('#btn-clear-log').addEventListener('click', async () => {
    await api('/api/events', { method: 'DELETE' });
  });

  // Optional mock target stock reset
  $('#reset-mock-btn').addEventListener('click', async () => {
    try {
      await api('/mock-target/reset', { method: 'POST' });
      setScenarioFeedback('Built-in mock target reset (stock restored to 500/SKU, order history cleared).');
    } catch (err) {
      alert(err.message);
    }
  });
}

async function init() {
  const data = await api('/api/bootstrap');
  state.targetBaseUrl = data.targetBaseUrl;
  state.mockTarget = data.mockTarget;
  state.events = data.events || [];
  state.orders = data.orders || [];
  state.channelsState = data.channelsState || [];
  state.bulkState = data.bulkState;

  $('#target-url').value = state.targetBaseUrl;
  const badge = $('#mock-target-badge');
  badge.textContent = state.mockTarget ? 'MOCK TARGET: ON' : 'EXTERNAL TARGET';
  $('#reset-mock-btn').hidden = !state.mockTarget;

  bindEvents();
  renderOrderPicker();
  renderBulk();
  renderChannelStates();
  renderEventLog();
  connectSse();
}

init().catch((err) => {
  console.error(err);
  alert(`Failed to initialize simulator UI: ${err.message}`);
});
