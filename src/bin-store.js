// Operational locations live separately from the drawing. Coordinates never identify stock.
export const BIN_PREFIX = 'oms-wms-bin-register-v1:';
export const BIN_STATES = {
  empty: { label: 'Empty', short: 'E', color: '#315a70', fill: '#f5fafc' },
  partial: { label: 'Partial', short: 'P', color: '#8a4a00', fill: '#ffda87' },
  full: { label: 'Full', short: 'F', color: '#fff', fill: '#176344' },
  reserved: { label: 'Reserved', short: 'R', color: '#fff', fill: '#5843a4' },
  blocked: { label: 'Blocked', short: 'B', color: '#fff', fill: '#ac3345' },
};
const collections = ['zones', 'aisles', 'racks', 'levels', 'positions'];
const MAX_POSITIONS = 50000;
const pad = value => String(value).padStart(2, '0');
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,240}$/.test(value);
const codeFor = bin => `L${pad(bin.levelNumber)}-B${pad(bin.bay)}-P${pad(bin.slot)}`;
export function binKey(warehouseId) {
  if (!['hcm', 'han', 'dan'].includes(warehouseId)) throw new Error('Unknown warehouse.');
  return BIN_PREFIX + warehouseId;
}
export function emptyRegister(warehouseId) {
  binKey(warehouseId);
  return { version: 1, warehouseId, zones: [], aisles: [], racks: [], levels: [], positions: [] };
}
export function checkBinValues(values) {
  if (!Object.hasOwn(BIN_STATES, values.status)) throw new Error('Choose a valid bin status.');
  const quantity = Number(values.quantity), sku = String(values.sku ?? '').trim();
  const receivedAt = String(values.receivedAt ?? ''), notes = String(values.notes ?? '').trim();
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1000000000) throw new Error('Quantity must be a whole number from 0 to 1,000,000,000.');
  if (sku.length > 100 || notes.length > 1000) throw new Error('SKU or notes are too long.');
  if (quantity > 0 && !sku) throw new Error('Enter an SKU for stock stored in this bin.');
  if (values.status === 'empty' && (quantity !== 0 || sku || receivedAt)) throw new Error('An Empty bin cannot contain stock. Clear SKU, quantity and received date, or choose another status.');
  if (['partial', 'full'].includes(values.status) && quantity === 0) throw new Error('Partial and Full bins need a positive quantity.');
  if (receivedAt && (!/^\d{4}-\d{2}-\d{2}$/.test(receivedAt) || !Number.isFinite(Date.parse(receivedAt)) || new Date(receivedAt).toISOString().slice(0,10) !== receivedAt)) throw new Error('Enter a valid received date.');
  return { status: values.status, sku, quantity, receivedAt, notes };
}
export function validateRegister(raw, warehouseId) {
  if (!raw || raw.version !== 1 || raw.warehouseId !== warehouseId || collections.some(key => !Array.isArray(raw[key]))) throw new Error('Saved bin data is not valid. It has not been replaced.');
  if (raw.positions.length > MAX_POSITIONS || collections.some(key => raw[key].length > MAX_POSITIONS)) throw new Error('This local register supports up to 50,000 locations.');
  const allIds = new Set();
  for (const key of collections) for (const record of raw[key]) {
    if (!record || !validId(record.id) || allIds.has(record.id)) throw new Error('Location IDs must be unique.');
    allIds.add(record.id);
  }
  const indexes = Object.fromEntries(collections.map(key => [key, new Map(raw[key].map(record => [record.id, record]))]));
  const unique = new Set();
  for (const z of raw.zones) if (!validId(z.floorId) || typeof z.code !== 'string' || typeof z.name !== 'string') throw new Error('Invalid zone record.');
  for (const a of raw.aisles) if (!indexes.zones.has(a.zoneId) || !/^[A-Z0-9-]{1,20}$/.test(a.code)) throw new Error('Invalid aisle record.');
  for (const r of raw.racks) if (!indexes.aisles.has(r.aisleId) || !validId(r.drawingId) || !validId(r.floorId) || typeof r.code !== 'string' || !Number.isSafeInteger(r.revision) || r.revision < 0) throw new Error('Invalid rack record.');
  for (const l of raw.levels) if (!indexes.racks.has(l.rackId) || !Number.isInteger(l.number) || l.number < 1 || l.number > 20) throw new Error('Invalid level record.');
  for (const p of raw.positions) {
    if (!indexes.levels.has(p.levelId) || !Number.isInteger(p.bay) || p.bay < 1 || p.bay > 50 || !Number.isInteger(p.slot) || p.slot < 1 || p.slot > 20 || !Number.isSafeInteger(p.revision) || p.revision < 0) throw new Error('Invalid position record.');
    const slot = `${p.levelId}:${p.bay}:${p.slot}`;
    if (unique.has(slot)) throw new Error('Two positions cannot occupy the same level, bay and slot.');
    unique.add(slot);
    checkBinValues(p);
  }
  return structuredClone(raw);
}

export function reconcileRegister(previous, project, warehouseId) {
  const next = previous ? validateRegister(previous, warehouseId) : emptyRegister(warehouseId);
  const maps = Object.fromEntries(collections.map(key => [key, new Map(next[key].map(record => [record.id, record]))]));
  const ensure = (key, id, initial) => {
    if (!maps[key].has(id)) { const value = { id, ...initial }; maps[key].set(id, value); next[key].push(value); }
    return maps[key].get(id);
  };
  for (const key of collections) for (const record of next[key]) record.active = false;
  for (const z of next.zones) z.drawn = false;
  let positionCount = next.positions.length;
  for (const floor of project.floors) {
    const zones = floor.items.filter(item => item.type === 'zone');
    const unassignedId = `${warehouseId}:z:${floor.id}:unassigned`;
    ensure('zones', unassignedId, { floorId: floor.id, code: 'UNASSIGNED', name: 'Unassigned', drawingId: null }).active = true;
    for (const item of zones) Object.assign(ensure('zones', `${warehouseId}:z:${item.id}`, {}), { floorId: floor.id, code: item.code, name: item.name, drawingId: item.id, active: true, drawn: true });
    for (const item of floor.items.filter(item => item.type === 'rack')) {
      const rackId = `${warehouseId}:r:${item.id}`;
      // Use geometry only to suggest the initial assignment. Later movement never reassigns stock.
      const zone = zones.filter(z => item.x + item.width/2 >= z.x && item.x + item.width/2 <= z.x + z.width && item.y + item.height/2 >= z.y && item.y + item.height/2 <= z.y + z.height).sort((a,b) => a.width*a.height - b.width*b.height)[0];
      const zoneId = zone ? `${warehouseId}:z:${zone.id}` : unassignedId;
      const defaultAisle = `${zoneId}:a:01`;
      if (!maps.racks.has(rackId)) ensure('aisles', defaultAisle, { zoneId, code: '01' });
      const rack = ensure('racks', rackId, { aisleId: defaultAisle, revision: 0 });
      Object.assign(rack, { drawingId: item.id, floorId: floor.id, code: item.code, active: true });
      const aisle = maps.aisles.get(rack.aisleId);
      aisle.active = true; maps.zones.get(aisle.zoneId).active = true;
      for (let number=1; number<=item.levels; number++) {
        const levelId = `${rackId}:l:${number}`;
        ensure('levels', levelId, { rackId, number }).active = true;
        for (let bay=1; bay<=item.bays; bay++) for (let slot=1; slot<=item.bins; slot++) {
          const id = `${levelId}:b:${bay}:p:${slot}`;
          if (!maps.positions.has(id) && ++positionCount > MAX_POSITIONS) throw new Error('This local register supports up to 50,000 locations. Reduce the rack configuration before continuing.');
          ensure('positions', id, { levelId, bay, slot, status: 'empty', sku: '', quantity: 0, receivedAt: '', notes: '', revision: 0, updatedAt: null }).active = true;
        }
      }
    }
  }
  return next;
}
export function loadBinRegister(storage, warehouseId, project) {
  const key = binKey(warehouseId), raw = storage.getItem(key);
  const data = reconcileRegister(raw === null ? null : JSON.parse(raw), project, warehouseId);
  const next = JSON.stringify(data);
  if (raw !== next) {
    if (storage.getItem(key) !== raw) throw new Error('Bin data changed in another tab. Try again.');
    storage.setItem(key, next);
  }
  return { data, raw: next };
}
function persistRegister(storage, warehouseId, loaded) {
  const key = binKey(warehouseId);
  if (storage.getItem(key) !== loaded.raw) throw new Error('Bin data changed in another tab. Reload the current record.');
  storage.setItem(key, JSON.stringify(loaded.data));
}
export function saveBin(storage, warehouseId, project, id, values, expectedRevision) {
  const loaded = loadBinRegister(storage, warehouseId, project);
  const bin = loaded.data.positions.find(p => p.id === id);
  if (!bin?.active) throw new Error('This position is no longer in the current layout. Its record has been retained.');
  if (bin.revision !== expectedRevision) throw new Error('This bin was updated elsewhere. Reload its saved details before editing again.');
  Object.assign(bin, checkBinValues(values), { revision: bin.revision + 1, updatedAt: new Date().toISOString() });
  persistRegister(storage, warehouseId, loaded);
  return bin;
}
export function assignRack(storage, warehouseId, project, rackId, zoneId, aisleCode, expectedRevision) {
  const loaded = loadBinRegister(storage, warehouseId, project), data = loaded.data;
  const rack = data.racks.find(r => r.id === rackId), zone = data.zones.find(z => z.id === zoneId);
  if (!rack?.active || !zone?.active || zone.floorId !== rack.floorId) throw new Error('Choose a zone on this rack’s floor.');
  if (rack.revision !== expectedRevision) throw new Error('This rack assignment changed elsewhere. Reload the saved assignment.');
  const code = String(aisleCode).trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,20}$/.test(code)) throw new Error('Use 1–20 letters, numbers or hyphens for the aisle code.');
  const id = `${zone.id}:a:${code}`;
  if (!data.aisles.some(a => a.id === id)) data.aisles.push({ id, zoneId, code, active: true });
  rack.aisleId = id; rack.revision++;
  persistRegister(storage, warehouseId, loaded);
}
export function locationRows(data) {
  const indexes = Object.fromEntries(['zones','aisles','racks','levels'].map(key => [key, new Map(data[key].map(record => [record.id, record]))]));
  return data.positions.map(bin => {
    const level = indexes.levels.get(bin.levelId), rack = indexes.racks.get(level.rackId), aisle = indexes.aisles.get(rack.aisleId), zone = indexes.zones.get(aisle.zoneId);
    const row = { ...bin, levelNumber: level.number, rackId: rack.id, drawingId: rack.drawingId, rackCode: rack.code, floorId: rack.floorId, aisleId: aisle.id, aisleCode: aisle.code, zoneId: zone.id, zoneCode: zone.code, zoneName: zone.name };
    return { ...row, address: `${zone.code}/A${aisle.code}/${rack.code}/${codeFor(row)}`, shortAddress: codeFor(row) };
  });
}
export function filterBins(rows, { floorId, zoneId = 'all', status = 'all', level = 'all', query = '' } = {}) {
  const search = query.trim().toLowerCase();
  return rows.filter(p => p.active && (!floorId || p.floorId === floorId) && (zoneId === 'all' || p.zoneId === zoneId) && (status === 'all' || p.status === status) && (level === 'all' || p.levelNumber === Number(level)) && (!search || `${p.address} ${p.sku} ${p.id}`.toLowerCase().includes(search)));
}
export function occupancy(rows) {
  const counts = Object.fromEntries(Object.keys(BIN_STATES).map(key => [key, 0])), racks = new Map();
  for (const row of rows.filter(p => p.active)) { counts[row.status]++; racks.set(row.rackId, (racks.get(row.rackId) ?? true) && row.status === 'empty'); }
  const total = Object.values(counts).reduce((a,b) => a+b,0), emptyRacks = [...racks.values()].filter(Boolean).length;
  return { ...counts, total, racks: racks.size, emptyRacks, emptyPercent: total ? Math.round(counts.empty/total*1000)/10 : null, emptyRackPercent: racks.size ? Math.round(emptyRacks/racks.size*1000)/10 : null };
}

// Display coordinates are derived from the bin address and the current drawing only.
export function binRectangle(rack, bin) {
  let x=(bin.bay-1)/rack.bays, y=(bin.slot-1)/rack.bins, w=1/rack.bays, h=1/rack.bins;
  if (rack.rotation === 90) [x,y,w,h]=[1-y-h,x,h,w];
  else if (rack.rotation === 180) [x,y]=[1-x-w,1-y-h];
  else if (rack.rotation === 270) [x,y,w,h]=[y,1-x-w,h,w];
  return { x:x*rack.width, y:y*rack.height, width:w*rack.width, height:h*rack.height };
}
