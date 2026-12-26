import test from 'node:test';
import assert from 'node:assert/strict';
import { seedState } from '../src/data.js';
import { createOrder, transitionOrder, filterRecords, toCSV, readState, saveState, escapeHTML } from '../src/store.js';

const fields = { customer: 'New customer', destination: 'Hanoi', warehouse: 'hcm', product: 'SKU-1001', quantity: '3', priority: 'Express', carrier: 'GHN Express' };

test('creating an order reserves available stock and calculates its value', () => {
  const state = seedState(), product = state.products[0], before = product.reserved;
  const order = createOrder(state, fields);
  assert.equal(order.status, 'Pending');
  assert.equal(order.value, product.price * 3);
  assert.equal(product.reserved, before + 3);
  assert.equal(state.orders[0].id, order.id);
  assert.equal(createOrder(state, fields).id, 'ORD-10484');
});
test('invalid quantities, warehouse mismatches and shortages leave state unchanged', () => {
  const state = seedState(), original = structuredClone(state);
  for (const changes of [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.1 }, { quantity: 999999 }, { warehouse: 'han' }, { customer: '  ' }, { destination: '' }, { product: 'missing' }]) {
    assert.throws(() => createOrder(state, { ...fields, ...changes }));
    assert.deepEqual(state, original);
  }
});
test('order fulfillment consumes stock once and links a delivered shipment', () => {
  const state = seedState(), stock = state.products[0].stock, reserved = state.products[0].reserved;
  const order = createOrder(state, fields);
  for (const status of ['Processing', 'Ready to ship', 'In transit', 'Delivered']) assert.equal(transitionOrder(state, order.id).status, status);
  assert.equal(state.products[0].stock, stock - 3);
  assert.equal(state.products[0].reserved, reserved);
  assert.equal(state.shipments.filter(row => row.order === order.id).length, 1);
  assert.equal(state.shipments[0].status, 'Delivered');
  transitionOrder(state, order.id);
  assert.equal(state.products[0].stock, stock - 3);
});
test('dispatch does not create shipments when reservation is insufficient', () => {
  const state = seedState(), order = createOrder(state, fields);
  transitionOrder(state, order.id); transitionOrder(state, order.id);
  state.products[0].reserved = 0;
  const previous = structuredClone(state);
  assert.throws(() => transitionOrder(state, order.id), /insufficient/);
  assert.deepEqual(state, previous);
});
test('warehouse, status and case-insensitive search filters combine', () => {
  const state = seedState();
  const rows = filterRecords(state.orders, { warehouse: 'hcm', status: 'Pending', search: 'nova' });
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.warehouse === 'hcm' && row.status === 'Pending' && row.customer.toLowerCase().includes('nova')));
  assert.equal(filterRecords(state.orders, { search: 'no-such-record' }).length, 0);
});
test('storage round trip restores changes and invalid content falls back safely', () => {
  let stored = null;
  const storage = { getItem: () => stored, setItem: (_, value) => { stored = value; } };
  const state = seedState(); createOrder(state, fields);
  assert.equal(saveState(storage, state), true);
  assert.equal(readState(storage).orders[0].customer, fields.customer);
  stored = '{broken'; assert.equal(readState(storage).orders.length, 184);
  assert.equal(saveState({ setItem: () => { throw new Error('full'); } }, state), false);
});
test('CSV safely quotes commas, quotes and spreadsheet formula prefixes', () => {
  const csv = toCSV([{ name: 'Maison, "Home"' }, { name: '=HYPERLINK("bad")' }], [{ key: 'name', label: 'Customer' }]);
  assert.ok(csv.includes('"Maison, ""Home"""'));
  assert.ok(csv.includes('"\'=HYPERLINK'));
});
test('user-provided values are escaped before rendering in HTML', () => {
  assert.equal(escapeHTML('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
});
