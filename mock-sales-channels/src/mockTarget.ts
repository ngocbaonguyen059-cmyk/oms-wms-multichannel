import express, { type Request, type Response, type Router } from 'express';
import { CHANNELS, getAllMasterSkus, isValidChannelId } from './channels.js';
import {
  WEBHOOK_HEADERS,
  type ChannelId,
  type MockTargetResponse,
  type OrderCreatedPayload,
  type OrderCancelledPayload,
  type PaymentUpdatedPayload,
  type ReturnCreatedPayload,
  type StockSnapshotPayload,
} from './contract.js';
import { verifyRawBodySignature } from './sender.js';

interface RawBodyRequest extends Request {
  rawBody?: string;
}

interface StoredMockOrder {
  externalOrderId: string;
  channelId: ChannelId;
  paymentStatus: string;
  cancelled: boolean;
  reservedLines: Array<{ masterSku: string; qty: number }>;
}

const INITIAL_STOCK_PER_SKU = 500;

export class MockTargetEngine {
  private stockByMasterSku = new Map<string, number>();
  private orders = new Map<string, StoredMockOrder>();
  private preCancelled = new Set<string>();
  private channelSkuToMaster = new Map<string, string>();

  constructor() {
    this.buildSkuIndex();
    this.reset();
  }

  private buildSkuIndex(): void {
    for (const ch of Object.values(CHANNELS)) {
      for (const sku of ch.catalog) {
        if (sku.mapped && sku.masterSku) {
          this.channelSkuToMaster.set(`${ch.id}:${sku.channelSku}`, sku.masterSku);
        }
      }
    }
  }

  public reset(): void {
    this.stockByMasterSku.clear();
    for (const masterSku of getAllMasterSkus()) {
      this.stockByMasterSku.set(masterSku, INITIAL_STOCK_PER_SKU);
    }
    this.orders.clear();
    this.preCancelled.clear();
  }

  public getState() {
    return {
      initialStockPerSku: INITIAL_STOCK_PER_SKU,
      stock: Object.fromEntries(this.stockByMasterSku.entries()),
      orderCount: this.orders.size,
      preCancelledCount: this.preCancelled.size,
    };
  }

  private lookupMasterSku(channelId: ChannelId, channelSku: string): string | null {
    return this.channelSkuToMaster.get(`${channelId}:${channelSku}`) ?? null;
  }

  private releaseOrderStock(order: StoredMockOrder): void {
    for (const line of order.reservedLines) {
      const current = this.stockByMasterSku.get(line.masterSku) ?? 0;
      this.stockByMasterSku.set(line.masterSku, current + line.qty);
    }
    order.reservedLines = [];
  }

  public handleWebhook(req: RawBodyRequest, res: Response): void {
    const channelHeader = req.header(WEBHOOK_HEADERS.channelId);
    const eventType = req.header(WEBHOOK_HEADERS.eventType);
    const signature = req.header(WEBHOOK_HEADERS.signature);
    const rawBody = req.rawBody ?? '';

    if (!isValidChannelId(channelHeader)) {
      const resp: MockTargetResponse = {
        status: 'REJECTED',
        reason: `Unknown or missing ${WEBHOOK_HEADERS.channelId}`,
      };
      res.status(400).json(resp);
      return;
    }

    const channel = CHANNELS[channelHeader];
    if (!verifyRawBodySignature(rawBody, channel.webhookSecret, signature)) {
      const resp: MockTargetResponse = {
        status: 'REJECTED',
        reason: 'Invalid HMAC signature',
      };
      res.status(401).json(resp);
      return;
    }

    if (!eventType) {
      res.status(400).json({ status: 'REJECTED', reason: `Missing ${WEBHOOK_HEADERS.eventType}` } satisfies MockTargetResponse);
      return;
    }

    const body = req.body as Record<string, unknown>;

    switch (eventType) {
      case 'order.created':
        this.handleOrderCreated(channelHeader, body as unknown as OrderCreatedPayload, res);
        return;
      case 'order.cancelled':
        this.handleOrderCancelled(channelHeader, body as unknown as OrderCancelledPayload, res);
        return;
      case 'return.created':
        this.handleReturnCreated(channelHeader, body as unknown as ReturnCreatedPayload, res);
        return;
      case 'payment.updated':
        this.handlePaymentUpdated(body as unknown as PaymentUpdatedPayload, res);
        return;
      case 'stock.snapshot':
        this.handleStockSnapshot(channelHeader, body as unknown as StockSnapshotPayload, res);
        return;
      default:
        res.status(400).json({ status: 'REJECTED', reason: `Unsupported event type: ${eventType}` } satisfies MockTargetResponse);
    }
  }

  private handleOrderCreated(channelId: ChannelId, payload: OrderCreatedPayload, res: Response): void {
    const extId = typeof payload?.externalOrderId === 'string' ? payload.externalOrderId.trim() : '';
    if (!extId || !Array.isArray(payload?.lines) || payload.lines.length === 0) {
      res.status(400).json({ status: 'REJECTED', reason: 'Missing externalOrderId or lines' } satisfies MockTargetResponse);
      return;
    }

    if (this.orders.has(extId)) {
      res.status(409).json({ status: 'REJECTED', reason: `Duplicate externalOrderId: ${extId}` } satisfies MockTargetResponse);
      return;
    }

    if (this.preCancelled.has(extId)) {
      res.status(409).json({ status: 'REJECTED', reason: `Order ${extId} was cancelled before arrival` } satisfies MockTargetResponse);
      return;
    }

    // 1. Validate SKU mappings first
    const resolved: Array<{ channelSku: string; masterSku: string; qty: number }> = [];
    for (const line of payload.lines) {
      const qty = Number(line.qty);
      if (!line.channelSku || !Number.isFinite(qty) || qty <= 0) {
        res.status(400).json({ status: 'REJECTED', reason: `Invalid line item for ${line.channelSku || 'unknown'}` } satisfies MockTargetResponse);
        return;
      }
      const masterSku = this.lookupMasterSku(channelId, line.channelSku);
      if (!masterSku) {
        res.status(422).json({ status: 'REJECTED', reason: `SKU not mapped: ${line.channelSku}` } satisfies MockTargetResponse);
        return;
      }
      resolved.push({ channelSku: line.channelSku, masterSku, qty });
    }

    // 2. All-or-none stock check across combined master SKUs
    const demandedByMaster = new Map<string, number>();
    for (const item of resolved) {
      demandedByMaster.set(item.masterSku, (demandedByMaster.get(item.masterSku) ?? 0) + item.qty);
    }

    for (const [masterSku, needed] of demandedByMaster.entries()) {
      const available = this.stockByMasterSku.get(masterSku) ?? 0;
      if (needed > available) {
        res.status(409).json({
          status: 'ALLOCATION_FAILED',
          reason: `Insufficient stock for ${masterSku} (requested ${needed}, available ${available})`,
        } satisfies MockTargetResponse);
        return;
      }
    }

    // 3. Deduct stock atomically and save order
    const reservedLines: Array<{ masterSku: string; qty: number }> = [];
    for (const [masterSku, needed] of demandedByMaster.entries()) {
      const available = this.stockByMasterSku.get(masterSku) ?? 0;
      this.stockByMasterSku.set(masterSku, available - needed);
      reservedLines.push({ masterSku, qty: needed });
    }

    this.orders.set(extId, {
      externalOrderId: extId,
      channelId,
      paymentStatus: payload.paymentStatus || 'PAID',
      cancelled: false,
      reservedLines,
    });

    res.status(200).json({
      status: 'ACCEPTED',
      reason: `Order ${extId} reserved (${reservedLines.length} SKU line${reservedLines.length > 1 ? 's' : ''})`,
    } satisfies MockTargetResponse);
  }

  private handleOrderCancelled(_channelId: ChannelId, payload: OrderCancelledPayload, res: Response): void {
    const extId = typeof payload?.externalOrderId === 'string' ? payload.externalOrderId.trim() : '';
    if (!extId) {
      res.status(400).json({ status: 'REJECTED', reason: 'Missing externalOrderId' } satisfies MockTargetResponse);
      return;
    }

    const existing = this.orders.get(extId);
    if (!existing) {
      this.preCancelled.add(extId);
      res.status(200).json({
        status: 'ACCEPTED',
        reason: `Pre-arrival cancellation marker saved for ${extId}`,
      } satisfies MockTargetResponse);
      return;
    }

    if (existing.cancelled) {
      res.status(409).json({ status: 'REJECTED', reason: `Order ${extId} is already cancelled` } satisfies MockTargetResponse);
      return;
    }

    existing.cancelled = true;
    this.releaseOrderStock(existing);
    res.status(200).json({
      status: 'ACCEPTED',
      reason: `Order ${extId} cancelled & stock released`,
    } satisfies MockTargetResponse);
  }

  private handleReturnCreated(channelId: ChannelId, payload: ReturnCreatedPayload, res: Response): void {
    const extId = typeof payload?.externalOrderId === 'string' ? payload.externalOrderId.trim() : '';
    if (!extId || !payload?.returnId || !Array.isArray(payload.lines) || payload.lines.length === 0) {
      res.status(400).json({ status: 'REJECTED', reason: 'Missing externalOrderId, returnId or lines' } satisfies MockTargetResponse);
      return;
    }
    if (!this.orders.has(extId)) {
      res.status(404).json({ status: 'REJECTED', reason: `Order not found for return: ${extId}` } satisfies MockTargetResponse);
      return;
    }
    for (const line of payload.lines) {
      if (!this.lookupMasterSku(channelId, line.channelSku)) {
        res.status(422).json({ status: 'REJECTED', reason: `SKU not mapped: ${line.channelSku}` } satisfies MockTargetResponse);
        return;
      }
    }
    res.status(200).json({
      status: 'ACCEPTED',
      reason: `Return ${payload.returnId} logged for ${extId}`,
    } satisfies MockTargetResponse);
  }

  private handlePaymentUpdated(payload: PaymentUpdatedPayload, res: Response): void {
    const extId = typeof payload?.externalOrderId === 'string' ? payload.externalOrderId.trim() : '';
    const status = payload?.paymentStatus;
    if (!extId || !['PAID', 'FAILED', 'EXPIRED'].includes(status)) {
      res.status(400).json({ status: 'REJECTED', reason: 'Missing externalOrderId or invalid paymentStatus' } satisfies MockTargetResponse);
      return;
    }
    const existing = this.orders.get(extId);
    if (!existing) {
      res.status(404).json({ status: 'REJECTED', reason: `Order not found: ${extId}` } satisfies MockTargetResponse);
      return;
    }
    existing.paymentStatus = status;
    if ((status === 'FAILED' || status === 'EXPIRED') && !existing.cancelled) {
      existing.cancelled = true;
      this.releaseOrderStock(existing);
    }
    res.status(200).json({
      status: 'ACCEPTED',
      reason: `Payment status updated to ${status} for ${extId}`,
    } satisfies MockTargetResponse);
  }

  private handleStockSnapshot(channelId: ChannelId, payload: StockSnapshotPayload, res: Response): void {
    if (!Array.isArray(payload?.items)) {
      res.status(400).json({ status: 'REJECTED', reason: 'Missing items array' } satisfies MockTargetResponse);
      return;
    }
    let driftCount = 0;
    for (const item of payload.items) {
      const masterSku = this.lookupMasterSku(channelId, item.channelSku);
      if (!masterSku) continue;
      const actual = this.stockByMasterSku.get(masterSku) ?? 0;
      if (actual !== item.quantity) driftCount += 1;
    }
    res.status(200).json({
      status: 'ACCEPTED',
      reason: `Snapshot processed (${payload.items.length} SKUs, ${driftCount} drift)`,
    } satisfies MockTargetResponse);
  }
}

export function createMockTargetRouter(engine: MockTargetEngine): Router {
  const router = express.Router();

  // Capture exact raw UTF-8 body before JSON parsing so HMAC verification uses original bytes
  router.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf.toString('utf8');
      },
    }),
  );

  router.post('/webhooks/channels', (req, res) => engine.handleWebhook(req as RawBodyRequest, res));
  router.get('/state', (_req, res) => res.json(engine.getState()));
  router.post('/reset', (_req, res) => {
    engine.reset();
    res.json({ ok: true, state: engine.getState() });
  });

  return router;
}
