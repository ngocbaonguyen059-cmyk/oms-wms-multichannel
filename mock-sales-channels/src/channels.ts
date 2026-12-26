import type { ChannelId } from './contract.js';

export interface ChannelSku {
  channelSku: string;
  masterSku: string | null; // null = deliberately unmapped SKU for demoing mapping errors
  name: string;
  unitPrice: number;
  mapped: boolean;
}

export interface ChannelDefinition {
  id: ChannelId;
  name: string;
  platformLabel: string;
  webhookSecret: string;
  catalog: ChannelSku[];
}

const BASE_PRODUCTS: Array<{ masterSku: string; name: string; unitPrice: number }> = [
  { masterSku: 'SKU-001', name: 'Basic Cotton T-Shirt (White)', unitPrice: 149000 },
  { masterSku: 'SKU-002', name: 'Oversized Graphic Tee (Black)', unitPrice: 189000 },
  { masterSku: 'SKU-003', name: 'Pique Classic Polo Shirt (Navy)', unitPrice: 259000 },
  { masterSku: 'SKU-004', name: 'Oxford Long-Sleeve Button Shirt', unitPrice: 329000 },
  { masterSku: 'SKU-005', name: 'Slim-Fit Indigo Denim Jeans', unitPrice: 449000 },
  { masterSku: 'SKU-006', name: 'Straight-Leg Chino Trousers', unitPrice: 379000 },
  { masterSku: 'SKU-007', name: 'High-Waist Pleated Midi Skirt', unitPrice: 299000 },
  { masterSku: 'SKU-008', name: 'Heavyweight Fleece Zip Hoodie', unitPrice: 419000 },
  { masterSku: 'SKU-009', name: 'Vintage Wash Denim Jacket', unitPrice: 549000 },
  { masterSku: 'SKU-010', name: 'Lightweight Nylon Windbreaker', unitPrice: 389000 },
  { masterSku: 'SKU-011', name: 'Cotton Chino Casual Shorts', unitPrice: 219000 },
  { masterSku: 'SKU-012', name: 'Floral Wrap Midi Dress', unitPrice: 469000 },
  { masterSku: 'SKU-013', name: 'Soft Knit Button Cardigan', unitPrice: 349000 },
  { masterSku: 'SKU-014', name: 'Tailored Wide-Leg Trousers', unitPrice: 399000 },
  { masterSku: 'SKU-015', name: 'Cotton Fleece Jogger Pants', unitPrice: 279000 },
  { masterSku: 'SKU-016', name: 'Ribbed Knit Cropped Top', unitPrice: 179000 },
  { masterSku: 'SKU-017', name: 'Linen Relaxed Shirt Dress', unitPrice: 489000 },
];

function buildCatalog(prefix: string, priceDelta: number): ChannelSku[] {
  const mapped: ChannelSku[] = BASE_PRODUCTS.map((item, idx) => ({
    channelSku: `${prefix}-${String(idx + 1).padStart(3, '0')}`,
    masterSku: item.masterSku,
    name: item.name,
    unitPrice: item.unitPrice + priceDelta,
    mapped: true,
  }));

  // 3 deliberately unmapped fashion SKUs per channel so mapping errors can be demoed reliably
  const unmapped: ChannelSku[] = [
    {
      channelSku: `${prefix}-UNMAP-01`,
      masterSku: null,
      name: 'Unmapped Limited Bomber Jacket #1 (Deliberate Error)',
      unitPrice: 599000,
      mapped: false,
    },
    {
      channelSku: `${prefix}-UNMAP-02`,
      masterSku: null,
      name: 'Unmapped Seasonal Knit Sweater #2 (Deliberate Error)',
      unitPrice: 369000,
      mapped: false,
    },
    {
      channelSku: `${prefix}-UNMAP-03`,
      masterSku: null,
      name: 'Unmapped Legacy Linen Pants #3 (Deliberate Error)',
      unitPrice: 319000,
      mapped: false,
    },
  ];

  return [...mapped, ...unmapped]; // 20 SKUs total per channel
}

export const CHANNELS: Record<ChannelId, ChannelDefinition> = {
  A: {
    id: 'A',
    name: 'Channel A',
    platformLabel: 'Shopee Sim',
    webhookSecret: 'demo-secret-channel-a-2026',
    catalog: buildCatalog('CH-A', 0),
  },
  B: {
    id: 'B',
    name: 'Channel B',
    platformLabel: 'Lazada Sim',
    webhookSecret: 'demo-secret-channel-b-2026',
    catalog: buildCatalog('CH-B', 5000),
  },
  C: {
    id: 'C',
    name: 'Channel C',
    platformLabel: 'TikTok Shop Sim',
    webhookSecret: 'demo-secret-channel-c-2026',
    catalog: buildCatalog('CH-C', -5000),
  },
};

export const CHANNEL_IDS: ChannelId[] = ['A', 'B', 'C'];

export function isValidChannelId(value: unknown): value is ChannelId {
  return value === 'A' || value === 'B' || value === 'C';
}

export function getMappedSkus(channelId: ChannelId): ChannelSku[] {
  return CHANNELS[channelId].catalog.filter((sku) => sku.mapped);
}

export function getUnmappedSkus(channelId: ChannelId): ChannelSku[] {
  return CHANNELS[channelId].catalog.filter((sku) => !sku.mapped);
}

export function getAllMasterSkus(): string[] {
  return BASE_PRODUCTS.map((p) => p.masterSku);
}
