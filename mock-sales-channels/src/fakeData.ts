import { CHANNELS, getMappedSkus, getUnmappedSkus, type ChannelSku } from './channels.js';
import type {
  BuyerInfo,
  ChannelId,
  OrderCreatedLine,
  OrderCreatedPayload,
  PaymentStatus,
  ReturnCreatedPayload,
  StockSnapshotPayload,
} from './contract.js';

const LAST_NAMES = ['Nguyễn', 'Trần', 'Lê', 'Phạm', 'Hoàng', 'Huỳnh', 'Võ', 'Phan', 'Vũ', 'Đặng', 'Bùi', 'Đỗ'];
const MIDDLE_NAMES = ['Văn', 'Thị', 'Minh', 'Hoàng', 'Gia', 'Ngọc', 'Thanh', 'Quốc', 'Bảo', 'Thảo'];
const FIRST_NAMES = ['An', 'Bình', 'Châu', 'Dũng', 'Huy', 'Khang', 'Linh', 'Mai', 'Nam', 'Nhi', 'Phúc', 'Trang', 'Vy'];

const STREETS = [
  'Nguyễn Huệ', 'Lê Lợi', 'Hai Bà Trưng', 'Ba Tháng Hai', 'Sư Vạn Hạnh',
  'Cách Mạng Tháng Tám', 'Lý Thường Kiệt', 'Điện Biên Phủ', 'Kim Mã',
  'Phố Huế', 'Cầu Giấy', 'Trần Phú', 'Bạch Đằng', 'Nguyễn Văn Linh',
];

const DISTRICTS_AND_CITIES = [
  'Quận 1, TP. Hồ Chí Minh',
  'Quận 3, TP. Hồ Chí Minh',
  'Quận 10, TP. Hồ Chí Minh',
  'Quận Bình Thạnh, TP. Hồ Chí Minh',
  'TP. Thủ Đức, TP. Hồ Chí Minh',
  'Quận Ba Đình, Hà Nội',
  'Quận Cầu Giấy, Hà Nội',
  'Quận Đống Đa, Hà Nội',
  'Quận Hải Châu, Đà Nẵng',
  'Quận Sơn Trà, Đà Nẵng',
];

const PHONE_PREFIXES = ['090', '091', '093', '094', '096', '097', '098', '032', '035', '070', '083'];

const RETURN_REASONS = [
  'Wrong clothing size received',
  'Color differs slightly from photo',
  'Fabric stitching defect / loose seam',
  'Fit does not suit buyer (7-day return)',
];

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function generateVietnameseBuyer(): BuyerInfo {
  const name = `${pick(LAST_NAMES)} ${pick(MIDDLE_NAMES)} ${pick(FIRST_NAMES)}`;
  const phone = `${pick(PHONE_PREFIXES)}${String(randInt(1000000, 9999999))}`;
  const houseNo = randInt(1, 499);
  const address = `${houseNo} ${pick(STREETS)}, ${pick(DISTRICTS_AND_CITIES)}`;
  return { name, phone, address };
}

export interface BuildOrderOptions {
  channelId: ChannelId;
  externalOrderId: string;
  paymentStatus?: PaymentStatus;
  useUnmappedSku?: boolean;
  hugeQty?: number;
  lineCount?: number;
}

export function buildOrderCreatedPayload(opts: BuildOrderOptions): OrderCreatedPayload {
  const now = new Date();
  const paymentStatus: PaymentStatus = opts.paymentStatus ?? (Math.random() < 0.75 ? 'PAID' : 'PENDING');
  const pool: ChannelSku[] = opts.useUnmappedSku
    ? getUnmappedSkus(opts.channelId)
    : getMappedSkus(opts.channelId);

  const count = opts.useUnmappedSku || opts.hugeQty ? 1 : (opts.lineCount ?? randInt(1, 3));
  const chosen = new Set<string>();
  const lines: OrderCreatedLine[] = [];

  for (let i = 0; i < count && chosen.size < pool.length; i++) {
    let sku = pick(pool);
    while (chosen.has(sku.channelSku)) {
      sku = pick(pool);
    }
    chosen.add(sku.channelSku);
    lines.push({
      channelSku: sku.channelSku,
      qty: opts.hugeQty ?? randInt(1, 3),
      unitPrice: sku.unitPrice,
    });
  }

  const payload: OrderCreatedPayload = {
    externalOrderId: opts.externalOrderId,
    createdAt: now.toISOString(),
    paymentStatus,
    buyer: generateVietnameseBuyer(),
    lines,
  };

  if (paymentStatus === 'PENDING') {
    payload.paymentDeadline = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
  }

  return payload;
}

export function buildReturnPayload(
  channelId: ChannelId,
  externalOrderId: string,
  returnId: string,
  knownLines?: OrderCreatedLine[],
): ReturnCreatedPayload {
  const sourceLines =
    knownLines && knownLines.length > 0
      ? knownLines.slice(0, 2)
      : [
          {
            channelSku: pick(getMappedSkus(channelId)).channelSku,
            qty: 1,
            unitPrice: 150000,
          },
        ];

  return {
    externalOrderId,
    returnId,
    lines: sourceLines.map((l) => ({
      channelSku: l.channelSku,
      qty: Math.max(1, Math.min(l.qty, 2)),
      reason: pick(RETURN_REASONS),
    })),
  };
}

export function buildStockSnapshotPayload(channelId: ChannelId): StockSnapshotPayload {
  const catalog = CHANNELS[channelId].catalog;
  return {
    items: catalog
      .filter((s) => s.mapped)
      .map((s) => ({
        channelSku: s.channelSku,
        quantity: randInt(10, 120),
      })),
  };
}
