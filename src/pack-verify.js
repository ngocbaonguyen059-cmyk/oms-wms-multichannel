import { exactQuantity } from './offline-queue.js';

function formatMillionths(value) {
  const whole = value / 1000000n;
  const frac = (value % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/**
 * Aggregate shipment allocations by SKU using exact 6-decimal integer arithmetic.
 */
export function expectedPackLines(shipment) {
  const grouped = new Map();
  for (const alloc of shipment?.allocations || []) {
    const qty = exactQuantity(alloc.quantity);
    const entry = grouped.get(alloc.skuId) || { skuId: alloc.skuId, skuCode: alloc.skuCode, units: 0n };
    entry.units += qty;
    grouped.set(alloc.skuId, entry);
  }
  return [...grouped.values()].map(entry => ({
    skuId: entry.skuId,
    skuCode: entry.skuCode,
    units: entry.units,
    quantity: formatMillionths(entry.units)
  }));
}

/**
 * Verify operator-confirmed SKU codes and quantities against picked allocations.
 */
export function verifyPackSubmission(shipment, submittedEntries) {
  const expected = expectedPackLines(shipment);
  if (!expected.length) throw new Error('No picked allocations are ready to pack.');
  if (!Array.isArray(submittedEntries) || submittedEntries.length !== expected.length) {
    throw new Error('Verify every picked SKU line before confirming packing.');
  }

  const bySkuId = new Map(expected.map(item => [Number(item.skuId), item]));
  const verified = [];
  const seen = new Set();

  for (const entry of submittedEntries) {
    const skuId = Number(entry.skuId);
    const target = bySkuId.get(skuId);
    if (!target || seen.has(skuId)) {
      throw new Error('Pack lines do not match the picked shipment SKUs.');
    }
    seen.add(skuId);
    if (String(entry.skuCode || '').trim().toUpperCase() !== target.skuCode.toUpperCase()) {
      throw new Error(`Scan or enter SKU ${target.skuCode} to verify this line.`);
    }
    let qty;
    try {
      qty = exactQuantity(entry.quantity);
    } catch {
      throw new Error(`Enter a valid verified quantity for ${target.skuCode}.`);
    }
    if (qty !== target.units) {
      throw new Error(`Verified quantity for ${target.skuCode} must equal ${target.quantity}. Short packing is not allowed.`);
    }
    verified.push({ skuId, quantity: target.quantity });
  }

  return verified;
}
