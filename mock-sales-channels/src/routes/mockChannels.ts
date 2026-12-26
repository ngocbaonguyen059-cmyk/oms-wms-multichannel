import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { isValidChannelId } from '../channels.js';
import type {
  ChannelId,
  InboundOrderStatusPushBody,
  InboundShipmentLabelBody,
  InboundStockPushBody,
  MockOrderStatus,
} from '../contract.js';
import type { SimulatorStore } from '../store.js';

const VALID_ORDER_STATUSES = new Set<MockOrderStatus>([
  'RESERVED',
  'PACKED',
  'HANDED_OVER',
  'CANCELLED',
]);

function formatGap(gapMs: number | null): string {
  if (gapMs === null) return '';
  if (gapMs < 1000) return `, +${gapMs}ms`;
  return `, +${(gapMs / 1000).toFixed(1)}s`;
}

function buildAttemptKey(req: Request, channelId: ChannelId, endpoint: string, bodyKey: string): string {
  const explicitKey =
    req.header('Idempotency-Key') ||
    req.header('X-Request-Id') ||
    req.header('X-Correlation-Id');
  return `${channelId}:${endpoint}:${explicitKey || bodyKey}`;
}

async function handlePushWithFailureMode(params: {
  req: Request;
  res: Response;
  store: SimulatorStore;
  channelId: ChannelId;
  endpoint: '/stock' | '/order-status';
  bodyKey: string;
  okSummary: string;
  okPayload: Record<string, unknown>;
}): Promise<void> {
  const { req, res, store, channelId, endpoint, bodyKey, okSummary, okPayload } = params;
  const started = performance.now();
  const timestamp = new Date().toISOString();
  const attemptKey = buildAttemptKey(req, channelId, endpoint, bodyKey);
  const { attemptNumber, gapMs } = store.registerPushAttempt(attemptKey);
  const mode = store.getFailureMode(channelId);
  const attemptTag = `#${attemptNumber}${formatGap(gapMs)}`;

  const finalize = (httpStatus: number, outcome: 'OK' | 'FAILED', summary: string, body: unknown) => {
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    if (outcome === 'OK') {
      store.resetPushAttempt(attemptKey);
    }
    store.recordIncomingPush(channelId, {
      timestamp,
      endpoint,
      attemptNumber,
      gapMs,
      httpStatus,
      outcome,
      summary,
    });
    store.addEvent({
      id: crypto.randomUUID(),
      timestamp,
      direction: 'INBOUND',
      channelId,
      event: `INBOUND ${endpoint} (${attemptTag})`,
      httpStatus,
      latencyMs,
      status: outcome === 'OK' ? 'ACCEPTED' : 'FAILED',
      responseSummary: summary,
      attemptNumber,
      gapMs,
    });
    if (!res.writableEnded) {
      res.status(httpStatus).json(body);
    }
  };

  if (mode === 'ALWAYS_500') {
    finalize(500, 'FAILED', `Simulated 500 (ALWAYS_500 · attempt ${attemptTag})`, {
      error: 'Simulated channel failure (ALWAYS_500)',
      attemptNumber,
    });
    return;
  }

  if (mode === 'RANDOM_50' && Math.random() < 0.5) {
    finalize(500, 'FAILED', `Simulated 500 (RANDOM_50 · attempt ${attemptTag})`, {
      error: 'Simulated transient channel failure (RANDOM_50)',
      attemptNumber,
    });
    return;
  }

  if (mode === 'TIMEOUT') {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (abortedByClient: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.off('close', onClose);
        if (abortedByClient) {
          finalize(504, 'FAILED', `Client timed out waiting (TIMEOUT · attempt ${attemptTag})`, {
            error: 'Client disconnected during simulated timeout',
          });
        } else {
          finalize(504, 'FAILED', `Simulated 10s timeout (TIMEOUT · attempt ${attemptTag})`, {
            error: 'Simulated channel timeout (~10s)',
            attemptNumber,
          });
        }
        resolve();
      };
      const onClose = () => {
        if (!res.writableEnded) done(true);
      };
      const timer = setTimeout(() => done(false), 10000);
      req.on('close', onClose);
    });
    return;
  }

  finalize(200, 'OK', `${okSummary} (attempt ${attemptTag})`, {
    ok: true,
    attemptNumber,
    ...okPayload,
  });
}

export function createMockChannelsRouter(store: SimulatorStore): Router {
  const router = express.Router();

  router.post('/:id/stock', async (req: Request, res: Response) => {
    const channelId = String(req.params.id ?? '').toUpperCase();
    if (!isValidChannelId(channelId)) {
      res.status(404).json({ error: `Unknown channel: ${req.params.id}. Use A, B, or C.` });
      return;
    }

    const body = req.body as Partial<InboundStockPushBody>;
    if (!Array.isArray(body?.items) || body.items.length === 0) {
      res.status(400).json({ error: 'Body must contain non-empty items: [{ channelSku, available }]' });
      return;
    }

    for (const item of body.items) {
      if (!item || typeof item.channelSku !== 'string' || !item.channelSku.trim() || typeof item.available !== 'number' || !Number.isFinite(item.available)) {
        res.status(400).json({ error: 'Each stock item requires { channelSku: string, available: number }' });
        return;
      }
    }

    const bodyKey = body.items
      .map((i) => `${i.channelSku}:${i.available}`)
      .sort()
      .join(',');

    const preview = body.items
      .slice(0, 3)
      .map((i) => `${i.channelSku}=${i.available}`)
      .join(', ');
    const more = body.items.length > 3 ? ` (+${body.items.length - 3} more)` : '';

    await handlePushWithFailureMode({
      req,
      res,
      store,
      channelId,
      endpoint: '/stock',
      bodyKey,
      okSummary: `Stock updated: ${preview}${more}`,
      okPayload: { updatedCount: body.items.length },
    });
  });

  router.post('/:id/order-status', async (req: Request, res: Response) => {
    const channelId = String(req.params.id ?? '').toUpperCase();
    if (!isValidChannelId(channelId)) {
      res.status(404).json({ error: `Unknown channel: ${req.params.id}. Use A, B, or C.` });
      return;
    }

    const body = req.body as Partial<InboundOrderStatusPushBody>;
    const extId = typeof body?.externalOrderId === 'string' ? body.externalOrderId.trim() : '';
    const status = body?.status as MockOrderStatus;

    if (!extId || !VALID_ORDER_STATUSES.has(status)) {
      res.status(400).json({
        error: 'Body must contain { externalOrderId, status: RESERVED|PACKED|HANDED_OVER|CANCELLED, trackingNumber? }',
      });
      return;
    }

    const trackingPart = body.trackingNumber ? ` [${body.trackingNumber}]` : '';
    await handlePushWithFailureMode({
      req,
      res,
      store,
      channelId,
      endpoint: '/order-status',
      bodyKey: `${extId}:${status}`,
      okSummary: `${extId} -> ${status}${trackingPart}`,
      okPayload: { externalOrderId: extId, status, trackingNumber: body.trackingNumber || null },
    });
  });

  router.post('/:id/shipment-label', (req: Request, res: Response) => {
    const channelId = String(req.params.id ?? '').toUpperCase();
    if (!isValidChannelId(channelId)) {
      res.status(404).json({ error: `Unknown channel: ${req.params.id}. Use A, B, or C.` });
      return;
    }

    const body = req.body as Partial<InboundShipmentLabelBody>;
    const extId = typeof body?.externalOrderId === 'string' ? body.externalOrderId.trim() : '';
    if (!extId) {
      res.status(400).json({ error: 'Body must contain { externalOrderId }' });
      return;
    }

    const started = performance.now();
    const timestamp = new Date().toISOString();
    const trackingNumber = store.nextTrackingNumber(channelId);
    const latencyMs = Math.max(1, Math.round(performance.now() - started));

    store.recordIncomingPush(channelId, {
      timestamp,
      endpoint: '/shipment-label',
      attemptNumber: 1,
      gapMs: null,
      httpStatus: 200,
      outcome: 'OK',
      summary: `Issued ${trackingNumber} for ${extId}`,
    });

    store.addEvent({
      id: crypto.randomUUID(),
      timestamp,
      direction: 'INBOUND',
      channelId,
      event: `INBOUND /shipment-label (${extId})`,
      externalOrderId: extId,
      httpStatus: 200,
      latencyMs,
      status: 'ACCEPTED',
      responseSummary: `Issued trackingNumber=${trackingNumber}`,
    });

    res.status(200).json({ trackingNumber });
  });

  return router;
}
