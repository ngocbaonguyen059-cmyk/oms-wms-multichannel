export const warehouses = [
  { id: 'hcm', name: 'Ho Chi Minh', code: 'HCM-01', address: 'Thu Duc Logistics Park', capacity: 2400, occupied: 1872, team: 24 },
  { id: 'han', name: 'Hanoi', code: 'HAN-02', address: 'Long Bien Distribution Center', capacity: 1800, occupied: 1170, team: 18 },
  { id: 'dan', name: 'Da Nang', code: 'DAN-03', address: 'Lien Chieu Fulfillment Hub', capacity: 1200, occupied: 648, team: 12 },
];
export const products = [
  ['SKU-1001', 'Wireless headphones', 'Electronics', 1240, 180, 86, 'A-01', 'hcm'],
  ['SKU-1002', 'Ceramic coffee set', 'Home & living', 32, 80, 42, 'B-04', 'hcm'],
  ['SKU-1003', 'Everyday canvas tote', 'Apparel', 2480, 200, 12, 'C-02', 'hcm'],
  ['SKU-1004', 'Portable power bank', 'Electronics', 460, 100, 35, 'A-02', 'han'],
  ['SKU-1005', 'Botanical hand soap', 'Personal care', 0, 150, 8, 'B-01', 'hcm'],
  ['SKU-1006', 'Insulated water bottle', 'Home & living', 810, 120, 24, 'C-03', 'dan'],
  ['SKU-1007', 'Running shoes · Cloud', 'Apparel', 68, 100, 95, 'D-02', 'han'],
  ['SKU-1008', 'Bamboo desk organizer', 'Home & living', 360, 60, 28, 'B-02', 'dan'],
  ['SKU-1009', 'USB-C charging cable', 'Electronics', 3200, 300, 9, 'A-03', 'hcm'],
  ['SKU-1010', 'Linen cushion cover', 'Home & living', 540, 100, 18, 'C-04', 'han'],
  ['SKU-1011', 'Vitamin C face serum', 'Personal care', 48, 80, 32, 'B-03', 'dan'],
  ['SKU-1012', 'Compact travel backpack', 'Apparel', 920, 100, 64, 'D-01', 'hcm'],
].map(([id, name, category, stock, reorder, price, location, warehouse]) => ({ id, name, category, stock, reorder, price, location, warehouse, reserved: Math.min(stock, Math.round(stock * .14)) }));
const clients = ['Lumière Home', 'Urban Market', 'The Green Edit', 'Nova Electronics', 'Maison & Co.', 'Everyday Essentials', 'Studio Basics', 'Lotus Retail'];
const cities = ['Ho Chi Minh City', 'Hanoi', 'Da Nang', 'Can Tho', 'Hai Phong', 'Nha Trang'];
const statuses = ['Processing', 'In transit', 'Delivered', 'Pending', 'Ready to ship', 'Delivered', 'Processing', 'Delivered', 'In transit', 'Ready to ship'];
const baseOrders = Array.from({ length: 184 }, (_, i) => {
  const product = products[i % products.length];
  const quantity = (i * 7 % 32) + 2;
  return { id: `ORD-${10482 - i}`, customer: clients[i % clients.length], destination: cities[(i * 3 + Math.floor(i / 5)) % cities.length], warehouse: product.warehouse,
    product: product.id, quantity, value: quantity * product.price, status: statuses[i % statuses.length], priority: i % 9 === 0 ? 'Express' : 'Standard',
    date: new Date(Date.UTC(2026, 10, 6 - [28, 64, 88, 120, 138, 164, 184].findIndex(limit => i < limit))).toISOString().slice(0, 10), carrier: ['GHN Express', 'Viettel Post', 'GHTK', 'DHL'][i % 4] };
});
export const shipmentSeed = Array.from({ length: 18 }, (_, i) => {
  const status = i === 3 || i === 11 ? 'Delayed' : ['In transit', 'Out for delivery', 'Delivered'][i % 3];
  const order = baseOrders.filter(item => item.status === (status === 'Delivered' ? 'Delivered' : 'In transit'))[i];
  return { id: `SHP-${80042 - i}`, order: order.id, customer: order.customer, warehouse: order.warehouse,
    destination: order.destination, carrier: order.carrier, status,
    eta: status === 'Delayed' ? 'Awaiting carrier update' : status === 'Delivered' ? 'Delivered today' : ['Today, 14:30', 'Today, 16:45', 'Tomorrow, 10:00'][i % 3],
    progress: status === 'Delivered' ? 100 : status === 'Delayed' ? 42 : i % 3 === 1 ? 82 : 48 };
});
export const alertSeed = [
  { id: 'a1', type: 'stock', title: '3 products below reorder point', text: 'Replenish popular items before your next order wave.', action: 'Review inventory', view: 'inventory', warehouse: 'all', color: 'amber' },
  { id: 'a2', type: 'delay', title: '2 shipments need a closer look', text: 'Carrier exceptions may affect today’s delivery promise.', action: 'Track shipments', view: 'shipments', warehouse: 'all', color: 'red' },
  { id: 'a3', type: 'pending', title: 'Orders are waiting for confirmation', text: 'Keep fulfillment moving by reviewing the pending queue.', action: 'Review orders', view: 'orders', warehouse: 'all', color: 'blue' },
];
export function seedState() {
  return { version: 1, orders: structuredClone(baseOrders), products: structuredClone(products), shipments: structuredClone(shipmentSeed), resolvedAlerts: [], activity: [
    { text: 'Warehouse team completed wave #WV-028', detail: '42 orders picked · HCM-01', time: '09:42', type: 'check' },
    { text: 'GHN Express collected the morning batch', detail: '18 parcels dispatched', time: '09:28', type: 'truck' },
    { text: 'Inbound shipment received at Hanoi', detail: '240 units · Purchase order PO-204', time: '09:15', type: 'box' },
  ] };
}
