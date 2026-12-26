import { maskAddress, maskPhone } from './pii-mask.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

const CODE39 = {
  '0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw','5':'wnnwwnnnn',
  '6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn','A':'wnnnnwnnw','B':'nnwnnwnnw',
  'C':'wnwnnwnnn','D':'nnnnwwnnw','E':'wnnnwwnnn','F':'nnwnwwnnn','G':'nnnnnwwnw','H':'wnnnnwwnn',
  'I':'nnwnnwwnn','J':'nnnnwwwnn','K':'wnnnnnnww','L':'nnwnnnnww','M':'wnwnnnnwn','N':'nnnnwnnww',
  'O':'wnnnwnnwn','P':'nnwnwnnwn','Q':'nnnnnnwww','R':'wnnnnnwwn','S':'nnwnnnwwn','T':'nnnnwnwwn',
  'U':'wwnnnnnnw','V':'nwwnnnnnw','W':'wwwnnnnnn','X':'nwnnwnnnw','Y':'wwnnwnnnn','Z':'nwwnwnnnn',
  '-':'nwnnnnwnw','.':'wwnnnnwnn',' ':'nwwnnnwnn','*':'nwnnwnwnn','$':'nwnwnwnnn','/':'nwnwnnnwn',
  '+':'nwnnnwnwn','%':'nnnwnwnwn'
};

export function renderBarcodeSvg(code) {
  const normalized = String(code || '').trim().toUpperCase().replace(/[^0-9A-Z.\- $/+%]/g, '') || '0';
  const full = `*${normalized}*`;
  let x = 0;
  const bars = [];
  for (const ch of full) {
    const pattern = CODE39[ch] || CODE39['-'];
    for (let i = 0; i < pattern.length; i++) {
      const width = pattern[i] === 'w' ? 3 : 1;
      if (i % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${width}" height="36" fill="#111"/>`);
      x += width;
    }
    x += 1;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.max(1, x)} 36" width="220" height="36" role="img" aria-label="Barcode ${esc(normalized)}">${bars.join('')}</svg>`;
}

export function renderShippingLabelHtml({ order, shipment, documentData = null, warehouseName = '' }) {
  const snap = documentData?.snapshot || {};
  const carrier = snap.carrier || shipment.carrier || 'Carrier pending';
  const tracking = snap.trackingReference || shipment.trackingReference || shipment.id.slice(0, 8).toUpperCase();
  const docNumber = documentData?.number || shipment.documentNumber || 'PRE-DISPATCH';
  const packageCount = Math.max(1, Number(snap.packageCount || shipment.packageCount || 1));
  const lines = snap.lines || (shipment.allocations || []).map(a => ({ skuCode: a.skuCode, quantity: a.quantity, unit: '' }));
  const recipient = maskPhone(snap.customerName || order.customerName);
  const shipTo = maskAddress(snap.shipTo || order.shipTo);
  const origin = warehouseName || snap.warehouseId || order.warehouseId;

  const pages = Array.from({ length: packageCount }, (_, index) => `
    <section class="label-sheet">
      <header class="label-header">
        <div><strong>${esc(carrier)}</strong><small>${esc(docNumber)}</small></div>
        <div class="pkg-box">PKG ${index + 1} / ${packageCount}</div>
      </header>
      <div class="barcode-block">
        ${renderBarcodeSvg(tracking)}
        <div class="tracking-code">${esc(tracking)}</div>
      </div>
      <dl class="meta">
        <div><dt>Order</dt><dd>${esc(order.code)}</dd></div>
        <div><dt>From</dt><dd>${esc(origin)}</dd></div>
        <div><dt>Recipient</dt><dd>${esc(recipient)}</dd></div>
        <div><dt>Destination</dt><dd>${esc(shipTo)}</dd></div>
      </dl>
      <table>
        <thead><tr><th>SKU</th><th>Qty</th></tr></thead>
        <tbody>${lines.map(l => `<tr><td>${esc(l.skuCode)}</td><td>${esc(l.quantity)} ${esc(l.unit || '')}</td></tr>`).join('')}</tbody>
      </table>
    </section>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shipping label · ${esc(order.code)}</title>
    <style>
      body{font-family:system-ui,sans-serif;margin:16px;color:#111}
      .label-sheet{width:380px;border:2px solid #111;padding:14px;margin:0 auto 20px;page-break-after:always}
      .label-header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #111;padding-bottom:8px;margin-bottom:10px}
      .label-header small{display:block;color:#444}
      .pkg-box{border:1px solid #111;padding:4px 8px;font-weight:700}
      .barcode-block{text-align:center;margin:10px 0}
      .tracking-code{font-family:monospace;font-size:13px;letter-spacing:1px;margin-top:4px}
      .meta{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0;font-size:12px}
      .meta dt{font-weight:700;color:#444}
      .meta dd{margin:2px 0 0}
      table{width:100%;border-collapse:collapse;font-size:12px;margin-top:8px}
      th,td{border-top:1px solid #ccc;padding:4px 0;text-align:left}
      @media print{body{margin:0}.no-print{display:none}}
    </style></head><body>
    <div class="no-print" style="text-align:center;margin-bottom:12px"><button onclick="window.print()">Print label</button></div>
    ${pages}</body></html>`;
}

export function renderHandoverManifestHtml({ shipments, warehouseLabel = 'All assigned warehouses', generatedAt = new Date().toISOString() }) {
  const totalPackages = shipments.reduce((sum, item) => sum + Math.max(1, Number(item.packageCount || 1)), 0);
  const rows = shipments.map((item, idx) => `<tr>
    <td>${idx + 1}</td>
    <td>${esc(item.order.code)}</td>
    <td>${esc(item.documentNumber || item.id.slice(0, 8).toUpperCase())}</td>
    <td>${esc(item.carrier || '—')}</td>
    <td>${esc(item.trackingReference || '—')}</td>
    <td>${Math.max(1, Number(item.packageCount || 1))}</td>
    <td>${esc(maskPhone(item.order.customerName))}</td>
    <td>${esc(maskAddress(item.order.shipTo))}</td>
    <td>${item.dispatchedAt ? esc(new Date(item.dispatchedAt).toLocaleString()) : '—'}</td>
  </tr>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Carrier handover manifest</title>
    <style>
      body{font-family:system-ui,sans-serif;margin:24px;color:#111}
      h1{margin:0 0 4px;font-size:20px}
      .sub{color:#444;margin:0 0 16px;font-size:13px}
      table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:24px}
      th,td{border:1px solid #999;padding:6px 8px;text-align:left}
      th{background:#f3f5f6}
      .signatures{display:grid;grid-template-columns:1fr 1fr;gap:32px;margin-top:32px}
      .sig-box{border-top:1px solid #111;padding-top:8px;font-size:12px}
      @media print{.no-print{display:none}}
    </style></head><body>
    <div class="no-print" style="margin-bottom:12px"><button onclick="window.print()">Print handover manifest</button></div>
    <h1>Carrier Handover Manifest</h1>
    <p class="sub">${esc(warehouseLabel)} · ${shipments.length} shipments · ${totalPackages} packages · Generated ${esc(new Date(generatedAt).toLocaleString())}</p>
    <table><thead><tr><th>#</th><th>Order</th><th>Dispatch Doc</th><th>Carrier</th><th>Tracking</th><th>Packages</th><th>Recipient</th><th>Destination</th><th>Dispatched at</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="9">No dispatched shipments in scope.</td></tr>'}</tbody></table>
    <div class="signatures">
      <div class="sig-box">Warehouse dispatcher signature &amp; timestamp</div>
      <div class="sig-box">Carrier driver signature &amp; ID</div>
    </div></body></html>`;
}
