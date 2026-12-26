import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedPackLines, verifyPackSubmission } from '../src/pack-verify.js';

const shipment = {
  id: 'ship-1',
  allocations: [
    { skuId: 10, skuCode: 'SKU-WATER', quantity: '2.500000' },
    { skuId: 10, skuCode: 'SKU-WATER', quantity: '1.250000' },
    { skuId: 20, skuCode: 'SKU-MASK', quantity: '5.000000' }
  ]
};

test('aggregates multi-bin picked allocations by SKU with exact decimal strings', () => {
  const lines = expectedPackLines(shipment);
  assert.deepEqual(lines.map(({ skuId, skuCode, quantity }) => ({ skuId, skuCode, quantity })), [
    { skuId: 10, skuCode: 'SKU-WATER', quantity: '3.75' },
    { skuId: 20, skuCode: 'SKU-MASK', quantity: '5' }
  ]);
});

test('accepts verified packing when SKU codes and exact quantities match', () => {
  const verified = verifyPackSubmission(shipment, [
    { skuId: 10, skuCode: 'sku-water', quantity: '3.750' },
    { skuId: 20, skuCode: 'SKU-MASK', quantity: '5' }
  ]);
  assert.deepEqual(verified, [
    { skuId: 10, quantity: '3.75' },
    { skuId: 20, quantity: '5' }
  ]);
});

test('rejects mismatched SKU, short quantity, or missing lines', () => {
  assert.throws(() => verifyPackSubmission(shipment, [
    { skuId: 10, skuCode: 'WRONG', quantity: '3.75' },
    { skuId: 20, skuCode: 'SKU-MASK', quantity: '5' }
  ]), /SKU-WATER/);

  assert.throws(() => verifyPackSubmission(shipment, [
    { skuId: 10, skuCode: 'SKU-WATER', quantity: '3' },
    { skuId: 20, skuCode: 'SKU-MASK', quantity: '5' }
  ]), /Short packing/);

  assert.throws(() => verifyPackSubmission(shipment, [
    { skuId: 10, skuCode: 'SKU-WATER', quantity: '3.75' }
  ]), /Verify every picked SKU line/);
});
