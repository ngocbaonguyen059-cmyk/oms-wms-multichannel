import express, { type Request, type Response, type Router } from 'express';
import type { BulkRunner, BulkSkuMix, BulkSpeed } from '../bulkRunner.js';
import { CHANNELS, CHANNEL_IDS, isValidChannelId } from '../channels.js';
import type { AppConfig } from '../config.js';
import type { ChannelId, PaymentStatus, PaymentUpdateStatus } from '../contract.js';
import {
  buildOrderCreatedPayload,
  buildReturnPayload,
  buildStockSnapshotPayload,
} from '../fakeData.js';
import { runScenario, type ScenarioId } from '../scenarios.js';
import { sendOutboundEvent } from '../sender.js';
import type { MockTargetEngine } from '../mockTarget.js';
import type { FailureMode, SimulatorStore } from '../store.js';

const VALID_FAILURE_MODES = new Set<FailureMode>(['OFF', 'ALWAYS_500', 'TIMEOUT', 'RANDOM_50']);
const VALID_SPEEDS = new Set<BulkSpeed>(['10_PER_MIN', '60_PER_MIN', 'ALL_AT_ONCE']);
const VALID_MIXES = new Set<BulkSkuMix>(['VALID_ONLY', 'INCLUDE_ERRORS']);
const VALID_SCENARIOS = new Set<ScenarioId>([
  'duplicate_order',
  'over_stock',
  'unmapped_sku',
  'cancel_before_order',
  'refuse_stock_updates',
]);

function resolveChannel(raw: unknown): ChannelId | null {
  const val = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return isValidChannelId(val) ? val : null;
}

function resolveTarget(raw: unknown, fallback: string): string | null {
  const val = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return val.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function createApiRouter(
  config: AppConfig,
  store: SimulatorStore,
  bulkRunner: BulkRunner,
  mockTargetEngine: MockTargetEngine | null = null,
): Router {
  const router = express.Router();

  // Bootstrap snapshot for the single-page UI
  router.get('/bootstrap', (_req: Request, res: Response) => {
    res.json({
      targetBaseUrl: config.targetBaseUrl,
      mockTarget: config.mockTarget,
      channels: CHANNEL_IDS.map((id) => ({
        id: CHANNELS[id].id,
        name: CHANNELS[id].name,
        platformLabel: CHANNELS[id].platformLabel,
        skuCount: CHANNELS[id].catalog.length,
        unmappedSkus: CHANNELS[id].catalog.filter((s) => !s.mapped).map((s) => s.channelSku),
      })),
      channelsState: store.getChannelsState(),
      bulkState: bulkRunner.getState(),
      orders: store.getSentOrders(),
      events: store.getEvents(),
    });
  });

  // Required channel state endpoint
  router.get('/channels/state', (_req: Request, res: Response) => {
    res.json({ channels: store.getChannelsState() });
  });

  router.patch('/channels/:id/failure-mode', (req: Request, res: Response) => {
    const channelId = resolveChannel(req.params.id);
    if (!channelId) {
      res.status(404).json({ error: 'Unknown channel. Use A, B, or C.' });
      return;
    }
    const mode = req.body?.failureMode as FailureMode;
    if (!VALID_FAILURE_MODES.has(mode)) {
      res.status(400).json({ error: 'failureMode must be OFF, ALWAYS_500, TIMEOUT, or RANDOM_50.' });
      return;
    }
    const updated = store.setFailureMode(channelId, mode);
    res.json({ channel: updated });
  });

  // -------------------------------------------------------------------------
  // Single outbound event triggers
  // -------------------------------------------------------------------------

  router.post('/send/order', async (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl (must be http:// or https://).' }); return; }

    const paymentStatusRaw = req.body?.paymentStatus;
    const paymentStatus: PaymentStatus | undefined =
      paymentStatusRaw === 'PAID' || paymentStatusRaw === 'PENDING' ? paymentStatusRaw : undefined;

    const externalOrderId = store.nextOrderId(channelId);
    const payload = buildOrderCreatedPayload({
      channelId,
      externalOrderId,
      paymentStatus,
      useUnmappedSku: Boolean(req.body?.useUnmappedSku),
    });

    const result = await sendOutboundEvent({
      store,
      channelId,
      eventType: 'order.created',
      payload,
      targetBaseUrl,
    });
    res.json({ externalOrderId, ...result });
  });

  router.post('/send/cancel', async (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    const externalOrderId = typeof req.body?.externalOrderId === 'string' ? req.body.externalOrderId.trim() : '';
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : 'Buyer requested cancellation';

    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }
    if (!externalOrderId) { res.status(400).json({ error: 'externalOrderId is required.' }); return; }

    const result = await sendOutboundEvent({
      store,
      channelId,
      eventType: 'order.cancelled',
      payload: { externalOrderId, reason },
      targetBaseUrl,
    });
    res.json(result);
  });

  router.post('/send/return', async (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    const externalOrderId = typeof req.body?.externalOrderId === 'string' ? req.body.externalOrderId.trim() : '';

    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }
    if (!externalOrderId) { res.status(400).json({ error: 'externalOrderId is required.' }); return; }

    const known = store.findOrder(externalOrderId);
    const returnId = store.nextReturnId(channelId);
    const payload = buildReturnPayload(channelId, externalOrderId, returnId, known?.lines);

    const result = await sendOutboundEvent({
      store,
      channelId,
      eventType: 'return.created',
      payload,
      targetBaseUrl,
    });
    res.json({ returnId, ...result });
  });

  router.post('/send/payment', async (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    const externalOrderId = typeof req.body?.externalOrderId === 'string' ? req.body.externalOrderId.trim() : '';
    const paymentStatus = req.body?.paymentStatus as PaymentUpdateStatus;

    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }
    if (!externalOrderId) { res.status(400).json({ error: 'externalOrderId is required.' }); return; }
    if (!['PAID', 'FAILED', 'EXPIRED'].includes(paymentStatus)) {
      res.status(400).json({ error: 'paymentStatus must be PAID, FAILED, or EXPIRED.' });
      return;
    }

    const result = await sendOutboundEvent({
      store,
      channelId,
      eventType: 'payment.updated',
      payload: { externalOrderId, paymentStatus },
      targetBaseUrl,
    });
    res.json(result);
  });

  router.post('/send/stock-snapshot', async (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }

    const payload = buildStockSnapshotPayload(channelId);
    const result = await sendOutboundEvent({
      store,
      channelId,
      eventType: 'stock.snapshot',
      payload,
      targetBaseUrl,
    });
    res.json(result);
  });

  // -------------------------------------------------------------------------
  // Bulk send controls
  // -------------------------------------------------------------------------

  router.post('/bulk/start', (req: Request, res: Response) => {
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    const count = Number(req.body?.count ?? 200);
    const speed = (req.body?.speed ?? '60_PER_MIN') as BulkSpeed;
    const skuMix = (req.body?.skuMix ?? 'VALID_ONLY') as BulkSkuMix;

    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }
    if (!Number.isInteger(count) || count < 1 || count > 5000) {
      res.status(400).json({ error: 'count must be an integer between 1 and 5000.' });
      return;
    }
    if (!VALID_SPEEDS.has(speed)) {
      res.status(400).json({ error: 'speed must be 10_PER_MIN, 60_PER_MIN, or ALL_AT_ONCE.' });
      return;
    }
    if (!VALID_MIXES.has(skuMix)) {
      res.status(400).json({ error: 'skuMix must be VALID_ONLY or INCLUDE_ERRORS.' });
      return;
    }

    try {
      const state = bulkRunner.start({ channelId, targetBaseUrl, count, speed, skuMix });
      res.status(202).json({ bulkState: state });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  router.post('/bulk/stop', async (_req: Request, res: Response) => {
    const state = await bulkRunner.stop();
    res.json({ bulkState: state });
  });

  router.get('/bulk/state', (_req: Request, res: Response) => {
    res.json({ bulkState: bulkRunner.getState() });
  });

  // -------------------------------------------------------------------------
  // Exception scenarios
  // -------------------------------------------------------------------------

  router.post('/scenarios/:scenario', async (req: Request, res: Response) => {
    const scenario = req.params.scenario as ScenarioId;
    if (!VALID_SCENARIOS.has(scenario)) {
      res.status(404).json({ error: `Unknown scenario: ${req.params.scenario}` });
      return;
    }
    const channelId = resolveChannel(req.body?.channelId);
    const targetBaseUrl = resolveTarget(req.body?.targetBaseUrl, config.targetBaseUrl);
    if (!channelId) { res.status(400).json({ error: 'channelId must be A, B, or C.' }); return; }
    if (!targetBaseUrl) { res.status(400).json({ error: 'Invalid targetBaseUrl.' }); return; }

    const outcome = await runScenario(store, scenario, channelId, targetBaseUrl);
    res.json(outcome);
  });

  // -------------------------------------------------------------------------
  // Event log + Live Server-Sent Events (SSE)
  // -------------------------------------------------------------------------

  router.get('/events', (req: Request, res: Response) => {
    const filter = resolveChannel(req.query.channel);
    res.json({ events: store.getEvents(filter ?? undefined) });
  });

  router.delete('/events', (_req: Request, res: Response) => {
    store.clearEvents();
    res.json({ ok: true });
  });

  router.post('/reset', async (_req: Request, res: Response) => {
    const bulkState = await bulkRunner.reset();
    store.resetAll();
    mockTargetEngine?.reset();
    res.json({
      ok: true,
      channelsState: store.getChannelsState(),
      bulkState,
    });
  });

  router.get('/events/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
    store.addSseClient(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        store.removeSseClient(res);
      }
    }, 25000);
    heartbeat.unref();

    req.on('close', () => {
      clearInterval(heartbeat);
      store.removeSseClient(res);
    });
  });

  return router;
}
