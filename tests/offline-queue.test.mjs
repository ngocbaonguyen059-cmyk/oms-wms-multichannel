import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelayMs, createConfirmationQueue, exactQuantity, RETRY_DELAYS_MS, validateConfirmation } from '../src/offline-queue.js';

function memoryStore() {
  const rows = new Map();
  return {
    async addOnce(row) {
      if (!rows.has(row.id)) rows.set(row.id, structuredClone(row));
      return structuredClone(rows.get(row.id));
    },
    async list(userId, warehouseId) {
      return [...rows.values()]
        .filter(r => r.userId === String(userId) && r.warehouseId === warehouseId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(r => structuredClone(r));
    },
    async update(row) { rows.set(row.id, structuredClone(row)); },
    async remove(id) { rows.delete(id); }
  };
}

test('exponential backoff uses 5 delays from 1s to 16s and blocks after 5 failed retries', async () => {
  assert.deepEqual(RETRY_DELAYS_MS, [1000, 2000, 4000, 8000, 16000]);
  assert.equal(backoffDelayMs(5), null);

  let clock = 10000;
  let sendCount = 0;
  const store = memoryStore();
  const queue = createConfirmationQueue({
    store,
    userId: 7,
    warehouseId: 'hcm',
    now: () => clock,
    isOwner: () => true,
    key: () => 'idem-key-1234',
    send: async () => {
      sendCount++;
      const err = new Error('Offline');
      err.code = 'NETWORK';
      throw err;
    }
  });

  await queue.enqueue({ id: 1, revision: 1, binCode: 'B1', skuCode: 'S1', quantity: '1' }, {
    binCode: 'B1', skuCode: 'S1', quantity: '1', stagingCode: 'STAGE-01'
  });

  const expectedDelays = [1000, 2000, 4000, 8000, 16000];
  for (let i = 0; i < expectedDelays.length; i++) {
    await queue.flush();
    const [row] = await queue.list();
    assert.equal(row.state, 'pending');
    assert.equal(row.retryCount, i + 1);
    assert.equal(row.nextRetryAt, clock + expectedDelays[i]);

    // Flushing before nextRetryAt expires skips automatic retry.
    clock += expectedDelays[i] - 1;
    await queue.flush();
    assert.equal(sendCount, i + 1);

    clock += 1;
  }

  // 6th call (5th retry) exhausts the 5-retry budget and pauses as blocked.
  await queue.flush();
  const [exhausted] = await queue.list();
  assert.equal(sendCount, 6);
  assert.equal(exhausted.state, 'blocked');
  assert.equal(exhausted.retryExhausted, true);
});

test('manual Sync now retries paused items and clears queue when server accepts', async () => {
  let clock = 1000;
  let fail = true;
  const store = memoryStore();
  const queue = createConfirmationQueue({
    store,
    userId: 7,
    warehouseId: 'hcm',
    now: () => clock,
    isOwner: () => true,
    key: () => 'idem-key-5678',
    send: async () => {
      if (fail) {
        const err = new Error('Server 503');
        err.status = 503;
        throw err;
      }
    }
  });

  await queue.enqueue({ id: 2, revision: 1, binCode: 'B2', skuCode: 'S2', quantity: '2' }, {
    binCode: 'B2', skuCode: 'S2', quantity: '2', stagingCode: 'STAGE-01'
  });

  for (const delay of RETRY_DELAYS_MS) {
    await queue.flush();
    clock += delay;
  }
  await queue.flush();
  assert.equal((await queue.list())[0].state, 'blocked');

  fail = false;
  await queue.flush({ manual: true });
  assert.equal((await queue.list()).length, 0);
});

test('non-transient server errors block immediately without retrying', async () => {
  let sendCount = 0;
  const store = memoryStore();
  const queue = createConfirmationQueue({
    store,
    userId: 7,
    warehouseId: 'hcm',
    isOwner: () => true,
    key: () => 'idem-key-9999',
    send: async () => {
      sendCount++;
      const err = new Error('Task changed');
      err.code = 'TASK_CONFLICT';
      err.status = 409;
      throw err;
    }
  });

  await queue.enqueue({ id: 3, revision: 1, binCode: 'B3', skuCode: 'S3', quantity: '1' }, {
    binCode: 'B3', skuCode: 'S3', quantity: '1', stagingCode: 'STAGE-01'
  });

  await queue.flush();
  const [row] = await queue.list();
  assert.equal(sendCount, 1);
  assert.equal(row.state, 'blocked');
  assert.equal(row.retryExhausted, false);

  await queue.flush({ manual: true });
  assert.equal(sendCount, 1);
});

test('validateConfirmation enforces exact bin, SKU, quantity and staging', () => {
  const task = { binCode: 'A-01', skuCode: 'SKU-1', quantity: '2.500000' };
  assert.doesNotThrow(() => validateConfirmation(task, { binCode: 'a-01', skuCode: 'sku-1', quantity: '2.5', stagingCode: 'STAGE-01' }));
  assert.throws(() => validateConfirmation(task, { binCode: 'WRONG', skuCode: 'SKU-1', quantity: '2.5', stagingCode: 'STAGE-01' }), /bin/);
  assert.throws(() => validateConfirmation(task, { binCode: 'A-01', skuCode: 'WRONG', quantity: '2.5', stagingCode: 'STAGE-01' }), /SKU/);
  assert.throws(() => validateConfirmation(task, { binCode: 'A-01', skuCode: 'SKU-1', quantity: '2', stagingCode: 'STAGE-01' }), /Quantity/);
  assert.throws(() => validateConfirmation(task, { binCode: 'A-01', skuCode: 'SKU-1', quantity: '2.5', stagingCode: '' }), /staging/);
  assert.throws(() => exactQuantity('abc'), /positive quantity/);
});
