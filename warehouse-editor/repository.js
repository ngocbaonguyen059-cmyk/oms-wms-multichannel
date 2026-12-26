import { warehouses } from '../src/data.js';
import { STORAGE_KEY, createProject, validateProject } from './model.js';

export const LAYOUT_PREFIX = 'oms-wms-warehouse-layout-v1:';
export const warehouseInfo = id => warehouses.find(warehouse => warehouse.id === id);
export function layoutKey(id) {
  if (!warehouseInfo(id)) throw new Error('Unknown warehouse.');
  return LAYOUT_PREFIX + id;
}
export function defaultLayout(id) {
  const warehouse = warehouseInfo(id);
  if (!warehouse) throw new Error('Unknown warehouse.');
  const [width, height] = { hcm: [60,40], han: [50,36], dan: [40,30] }[id];
  return createProject('standard', `${warehouse.name} warehouse`, width, height);
}
// The original standalone project belongs to the original Ho Chi Minh example.
// Keep that original key intact as a backup, and migrate only when no linked
// project exists. Each warehouse has its own key to avoid cross-site overwrites.
export function loadWarehouseLayout(storage, id) {
  const key = layoutKey(id);
  const raw = storage.getItem(key);
  if (raw !== null) return { project: validateProject(JSON.parse(raw)), raw, initialized: false };
  const legacy = id === 'hcm' ? storage.getItem(STORAGE_KEY) : null;
  const project = legacy ? validateProject(JSON.parse(legacy)) : defaultLayout(id);
  const next = JSON.stringify(project);
  storage.setItem(key, next);
  return { project, raw: next, initialized: true };
}
export function saveWarehouseLayout(storage, id, project, expectedRaw) {
  const key = layoutKey(id);
  // A second editor must reload before replacing a more recent saved layout.
  if (storage.getItem(key) !== expectedRaw) throw new Error('This warehouse layout changed in another tab. Reload the latest layout before saving.');
  const checked = validateProject(project);
  checked.updatedAt = new Date().toISOString();
  const raw = JSON.stringify(checked);
  storage.setItem(key, raw);
  return { project: checked, raw };
}
