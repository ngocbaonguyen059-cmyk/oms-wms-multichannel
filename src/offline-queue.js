export function exactQuantity(value) {
  const match=String(value).trim().match(/^(\d{1,9})(?:\.(\d{1,6}))?$/);
  if(!match) throw new Error('Use a positive quantity with up to 6 decimal places.');
  return BigInt(match[1])*1000000n+BigInt((match[2]||'').padEnd(6,'0'));
}

export function validateConfirmation(task, fields) {
  if(fields.binCode.trim().toUpperCase()!==task.binCode.toUpperCase()) throw new Error('Scan the bin shown on this task.');
  if(fields.skuCode.trim().toUpperCase()!==task.skuCode.toUpperCase()) throw new Error('Scan the SKU shown on this task.');
  if(exactQuantity(fields.quantity)!==exactQuantity(task.quantity)) throw new Error('Quantity must match the task. Report a shortage to your manager.');
  if(!fields.stagingCode) throw new Error('Choose the staging location where you put the goods.');
}

export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

export function backoffDelayMs(retryCount, delays = RETRY_DELAYS_MS) {
  if (retryCount < 0 || retryCount >= delays.length) return null;
  return delays[retryCount];
}

export function createConfirmationQueue({
  store, userId, warehouseId, send, isOwner,
  onChange = () => {}, lock = fn => fn(), key = () => crypto.randomUUID(),
  now = () => Date.now(), delays = RETRY_DELAYS_MS
}) {
  const owner = String(userId);
  let flushing;
  const list = () => store.list(owner, warehouseId);

  return {
    list,
    async enqueue(task, fields) {
      if (!isOwner()) throw new Error('Your account or warehouse changed. Open the task again.');
      // IndexedDB read/write transaction keeps the first payload/key across tabs.
      const row = await store.addOnce({
        id: `${owner}:${warehouseId}:${task.id}`, userId: owner, warehouseId,
        taskId: task.id, task, createdAt: now(), state: 'pending', message: 'Waiting to sync',
        retryCount: 0, nextRetryAt: 0, retryExhausted: false,
        payload: { idempotencyKey: key(), expectedTaskRevision: task.revision, ...fields }
      });
      onChange();
      return row;
    },
    flush({ manual = false } = {}) {
      return flushing ||= lock(async () => {
        for (const current of await list()) {
          if (!isOwner()) break;
          let row = current;
          if (manual && row.state === 'blocked' && row.retryExhausted) {
            row = { ...row, state: 'pending', retryCount: 0, nextRetryAt: 0, retryExhausted: false, message: 'Retrying sync…' };
            await store.update(row);
            onChange();
          }
          if (row.state !== 'pending') continue;
          if (!manual && row.nextRetryAt && now() < row.nextRetryAt) continue;
          try {
            await send(row);
            await store.remove(row.id);
          } catch (error) {
            const transient = error.code === 'NETWORK' || error.code === 'CONFLICT' || error.status >= 500;
            if (!transient) {
              await store.update({ ...row, state: 'blocked', retryExhausted: false, message: error.message });
              onChange();
              continue;
            }
            const used = row.retryCount || 0;
            const delay = backoffDelayMs(used, delays);
            if (delay === null) {
              await store.update({
                ...row, state: 'blocked', retryExhausted: true, nextRetryAt: 0,
                message: `Automatic retry paused after ${delays.length} attempts. Check connection and tap Sync now.`
              });
              onChange();
              break;
            }
            const nextRetryAt = now() + delay;
            await store.update({
              ...row, state: 'pending', retryCount: used + 1, nextRetryAt, retryExhausted: false,
              message: `Retry ${used + 1}/${delays.length} scheduled in ${Math.round(delay / 1000)}s`
            });
            onChange();
            if ([401, 403].includes(error.status) || transient) break;
          }
          onChange();
        }
      }).finally(() => { flushing = null; });
    }
  };
}
