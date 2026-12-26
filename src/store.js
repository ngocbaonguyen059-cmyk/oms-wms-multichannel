import { seedState, warehouses } from './data.js';
export const STORAGE_KEY = 'oms-wms-demo-v1';
export const money = value => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
export const number = value => new Intl.NumberFormat('en-US').format(value);
export const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export function readState(storage) {
  try { const state = JSON.parse(storage.getItem(STORAGE_KEY)); if (state?.version === 1 && ['orders', 'products', 'shipments', 'activity', 'resolvedAlerts'].every(key => Array.isArray(state[key]))) return state; } catch {}
  return seedState();
}
export function saveState(storage, state) {
  try { storage.setItem(STORAGE_KEY, JSON.stringify(state)); return true; } catch { return false; }
}
export function filterRecords(records, { warehouse = 'all', search = '', status = 'all' } = {}) {
  const term = search.trim().toLowerCase();
  return records.filter(row => (warehouse === 'all' || row.warehouse === warehouse) && (status === 'all' || row.status === status) && (!term || Object.values(row).some(value => String(value).toLowerCase().includes(term))));
}
export function createOrder(state, fields) {
  const product = state.products.find(item => item.id === fields.product);
  const quantity = Number(fields.quantity);
  if (!fields.customer?.trim() || !fields.destination?.trim()) throw new Error('Enter a customer and delivery destination.');
  if (!warehouses.some(item => item.id === fields.warehouse)) throw new Error('Select a valid warehouse.');
  if (!product || product.warehouse !== fields.warehouse) throw new Error('Select a product from this warehouse.');
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('Quantity must be a positive whole number.');
  if (quantity > product.stock - product.reserved) throw new Error(`Only ${product.stock - product.reserved} units are available to reserve.`);
  const id = `ORD-${Math.max(10482, ...state.orders.map(row => Number(row.id.replace('ORD-', '')))) + 1}`;
  const order = { id, customer: fields.customer.trim(), destination: fields.destination.trim(), warehouse: fields.warehouse, product: product.id, quantity, value: quantity * product.price, status: 'Pending', priority: fields.priority === 'Express' ? 'Express' : 'Standard', date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()), carrier: fields.carrier || 'GHN Express' };
  state.orders.unshift(order);
  product.reserved += quantity;
  state.activity.unshift({ text: `New order ${id} created`, detail: `${order.customer} · ${quantity} units reserved`, time: 'Just now', type: 'orders' });
  return order;
}
export function transitionOrder(state, id) {
  const order = state.orders.find(item => item.id === id);
  if (!order) throw new Error('Order not found.');
  const next = { Pending: 'Processing', Processing: 'Ready to ship', 'Ready to ship': 'In transit', 'In transit': 'Delivered' }[order.status];
  if (!next) return order;
  if (next === 'In transit') {
    const product = state.products.find(item => item.id === order.product);
    if (!product || product.warehouse !== order.warehouse || product.reserved < order.quantity || product.stock < order.quantity) throw new Error('Reserved stock is insufficient for dispatch. Review this product before shipping.');
    product.stock -= order.quantity;
    product.reserved -= order.quantity;
    state.shipments.unshift({ id: `SHP-${Math.max(80042, ...state.shipments.map(row => Number(row.id.replace('SHP-', '')))) + 1}`, order: id, customer: order.customer, warehouse: order.warehouse, destination: order.destination, carrier: order.carrier, status: 'In transit', eta: 'Tomorrow, 16:00', progress: 25 });
  }
  if (next === 'Delivered') state.shipments.filter(item => item.order === id).forEach(item => { item.status = 'Delivered'; item.progress = 100; item.eta = 'Delivered today'; });
  order.status = next;
  state.activity.unshift({ text: `${id} moved to ${next.toLowerCase()}`, detail: order.customer, time: 'Just now', type: 'check' });
  return order;
}
export function toCSV(rows, columns) {
  const cell = value => { let text = String(value ?? ''); if (/^[=+@\-\t\r]/.test(text)) text = "'" + text; return `"${text.replaceAll('"', '""')}"`; };
  return [columns.map(column => cell(column.label)).join(','), ...rows.map(row => columns.map(column => cell(row[column.key])).join(','))].join('\r\n');
}
