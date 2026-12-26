import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBarcodeSvg, renderHandoverManifestHtml, renderShippingLabelHtml } from '../src/dispatch-label.js';

test('renders escaped Code39 SVG barcode for tracking codes', () => {
  const svg = renderBarcodeSvg('TRK-001');
  assert.match(svg, /^<svg /);
  assert.match(svg, /aria-label="Barcode TRK-001"/);
  assert.match(svg, /<rect /);
});

test('renders multi-package shipping label with masked recipient PII and dispatch document number', () => {
  const html = renderShippingLabelHtml({
    warehouseName: 'Ho Chi Minh',
    order: { id: 'o1', warehouseId: 'hcm', code: 'SO-100', customerName: 'Lan 0912345678', shipTo: '123 Le Loi, District 1, HCMC' },
    shipment: { id: 'ship-12345678', packageCount: 2, carrier: 'GHN Express', trackingReference: 'GHN-9988', allocations: [] },
    documentData: {
      number: 'OUT-ABC123',
      snapshot: {
        carrier: 'GHN Express',
        trackingReference: 'GHN-9988',
        packageCount: 2,
        customerName: 'Lan 0912345678',
        shipTo: '123 Le Loi, District 1, HCMC',
        lines: [{ skuCode: 'SKU-01', quantity: '4.000000', unit: 'pcs' }]
      }
    }
  });

  assert.match(html, /PKG 1 \/ 2/);
  assert.match(html, /PKG 2 \/ 2/);
  assert.match(html, /OUT-ABC123/);
  assert.match(html, /GHN-9988/);
  assert.match(html, /Lan 091\*\*\*\*678/);
  assert.doesNotMatch(html, /0912345678/);
  assert.doesNotMatch(html, /123 Le Loi/);
});

test('renders carrier handover manifest with package totals and escaped user text', () => {
  const html = renderHandoverManifestHtml({
    warehouseLabel: 'Hanoi',
    shipments: [{
      id: 'ship-1',
      documentNumber: 'OUT-1',
      carrier: 'Viettel Post',
      trackingReference: 'VTP-77',
      packageCount: 3,
      dispatchedAt: '2026-12-17T07:00:00Z',
      order: { code: 'SO-200', customerName: '<script>0987654321</script>', shipTo: '55 Kim Ma, Ba Dinh, Hanoi' }
    }]
  });

  assert.match(html, /Carrier Handover Manifest/);
  assert.match(html, /1 shipments · 3 packages/);
  assert.match(html, /VTP-77/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /0987654321/);
});
