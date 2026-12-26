import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { validateConfirmation } from '../src/offline-queue.js';
import { verifyPackSubmission } from '../src/pack-verify.js';

test('NFR-02 client-side barcode and pack scan verification stay well under 200ms', () => {
  const task = {
    id: 42,
    binCode: 'Z1-01-R1-1-1',
    skuCode: 'SKU-ALPHA-01',
    quantity: '5.000000',
  };

  let maxPickMs = 0;
  for (let i = 0; i < 500; i += 1) {
    const start = performance.now();
    validateConfirmation(task, {
      binCode: 'z1-01-r1-1-1',
      skuCode: 'sku-alpha-01',
      quantity: '5',
      stagingCode: 'STAGE-01',
    });
    assert.throws(() => validateConfirmation(task, {
      binCode: 'WRONG-BIN',
      skuCode: 'sku-alpha-01',
      quantity: '5',
      stagingCode: 'STAGE-01',
    }));
    const elapsed = performance.now() - start;
    if (elapsed > maxPickMs) maxPickMs = elapsed;
  }
  assert.ok(maxPickMs < 200, `Pick barcode validation exceeded 200ms: ${maxPickMs.toFixed(2)}ms`);

  const shipment = {
    allocations: [
      { skuId: 1, skuCode: 'SKU-ALPHA-01', quantity: '3.000000' },
      { skuId: 2, skuCode: 'SKU-BETA-02', quantity: '2.500000' },
    ],
  };
  let maxPackMs = 0;
  for (let i = 0; i < 500; i += 1) {
    const start = performance.now();
    const verified = verifyPackSubmission(shipment, [
      { skuId: 1, skuCode: 'sku-alpha-01', quantity: '3' },
      { skuId: 2, skuCode: 'SKU-BETA-02', quantity: '2.5' },
    ]);
    assert.equal(verified.length, 2);
    assert.throws(() => verifyPackSubmission(shipment, [
      { skuId: 1, skuCode: 'WRONG-SKU', quantity: '3' },
      { skuId: 2, skuCode: 'SKU-BETA-02', quantity: '2.5' },
    ]));
    const elapsed = performance.now() - start;
    if (elapsed > maxPackMs) maxPackMs = elapsed;
  }
  assert.ok(maxPackMs < 200, `Pack barcode verification exceeded 200ms: ${maxPackMs.toFixed(2)}ms`);
});
