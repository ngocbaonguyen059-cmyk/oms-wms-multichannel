import type { ChannelId } from './contract.js';
import { buildOrderCreatedPayload } from './fakeData.js';
import { sendOutboundEvent } from './sender.js';
import type { SimulatorStore } from './store.js';

export type BulkSpeed = '10_PER_MIN' | '60_PER_MIN' | 'ALL_AT_ONCE';
export type BulkSkuMix = 'VALID_ONLY' | 'INCLUDE_ERRORS';

export interface BulkStartOptions {
  channelId: ChannelId;
  targetBaseUrl: string;
  count: number;
  speed: BulkSpeed;
  skuMix: BulkSkuMix;
}

export interface BulkState {
  running: boolean;
  stopped: boolean;
  channelId: ChannelId;
  speed: BulkSpeed;
  skuMix: BulkSkuMix;
  total: number;
  sent: number;
  accepted: number;
  rejected: number;
  allocationFailed: number;
  failed: number;
  startedAt: string | null;
  finishedAt: string | null;
}

const MAX_CONCURRENCY = 20;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class BulkRunner {
  private store: SimulatorStore;
  private controller: AbortController | null = null;
  private currentRun: Promise<void> | null = null;
  private lastBroadcastAt = 0;
  private state: BulkState = {
    running: false,
    stopped: false,
    channelId: 'A',
    speed: '60_PER_MIN',
    skuMix: 'VALID_ONLY',
    total: 200,
    sent: 0,
    accepted: 0,
    rejected: 0,
    allocationFailed: 0,
    failed: 0,
    startedAt: null,
    finishedAt: null,
  };

  constructor(store: SimulatorStore) {
    this.store = store;
  }

  public getState(): BulkState {
    return { ...this.state };
  }

  public start(opts: BulkStartOptions): BulkState {
    if (this.state.running) {
      throw new Error('A bulk run is already in progress. Stop it before starting a new one.');
    }

    const total = Math.max(1, Math.min(5000, Math.floor(opts.count)));
    this.controller = new AbortController();
    this.state = {
      running: true,
      stopped: false,
      channelId: opts.channelId,
      speed: opts.speed,
      skuMix: opts.skuMix,
      total,
      sent: 0,
      accepted: 0,
      rejected: 0,
      allocationFailed: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.emit(true);

    const signal = this.controller.signal;
    this.currentRun = this.execute(opts, total, signal).finally(() => {
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
      this.controller = null;
      this.emit(true);
    });

    return this.getState();
  }

  public async stop(): Promise<BulkState> {
    if (!this.state.running) return this.getState();
    this.state.stopped = true;
    this.controller?.abort();
    // Wait briefly (well under 1s) for workers to unwind
    if (this.currentRun) {
      await Promise.race([
        this.currentRun,
        new Promise((resolve) => setTimeout(resolve, 600)),
      ]);
    }
    this.emit(true);
    return this.getState();
  }

  public async waitForCompletion(): Promise<BulkState> {
    if (this.currentRun) await this.currentRun;
    return this.getState();
  }

  public async reset(): Promise<BulkState> {
    await this.stop();
    this.state = {
      running: false,
      stopped: false,
      channelId: 'A',
      speed: '60_PER_MIN',
      skuMix: 'VALID_ONLY',
      total: 200,
      sent: 0,
      accepted: 0,
      rejected: 0,
      allocationFailed: 0,
      failed: 0,
      startedAt: null,
      finishedAt: null,
    };
    this.emit(true);
    return this.getState();
  }

  private emit(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastBroadcastAt < 100) return;
    this.lastBroadcastAt = now;
    this.store.broadcast('bulk', this.getState());
  }

  private async sendOne(
    index: number,
    opts: BulkStartOptions,
    signal: AbortSignal,
    lastValidOrderIdRef: { id: string | null },
  ): Promise<void> {
    if (signal.aborted) return;

    let externalOrderId = this.store.nextOrderId(opts.channelId);
    let useUnmappedSku = false;
    let hugeQty: number | undefined;

    if (opts.skuMix === 'INCLUDE_ERRORS') {
      // Inject ~10% realistic errors deterministically: unmapped SKU, over-stock, or duplicate
      const mod = index % 10;
      if (mod === 3) {
        useUnmappedSku = true;
      } else if (mod === 6) {
        hugeQty = 99999;
      } else if (mod === 9 && lastValidOrderIdRef.id) {
        externalOrderId = lastValidOrderIdRef.id;
      }
    }

    if (!useUnmappedSku && !hugeQty) {
      lastValidOrderIdRef.id = externalOrderId;
    }

    const payload = buildOrderCreatedPayload({
      channelId: opts.channelId,
      externalOrderId,
      useUnmappedSku,
      hugeQty,
    });

    const result = await sendOutboundEvent({
      store: this.store,
      channelId: opts.channelId,
      eventType: 'order.created',
      payload,
      targetBaseUrl: opts.targetBaseUrl,
      signal,
    });

    // If user clicked Stop while fetch was in-flight and fetch aborted, still count cleanly or skip?
    // Count every request that was dispatched so sent == accepted + rejected + allocationFailed + failed.
    this.state.sent += 1;
    if (result.status === 'ACCEPTED') this.state.accepted += 1;
    else if (result.status === 'REJECTED') this.state.rejected += 1;
    else if (result.status === 'ALLOCATION_FAILED') this.state.allocationFailed += 1;
    else this.state.failed += 1;

    this.emit(false);
  }

  private async execute(opts: BulkStartOptions, total: number, signal: AbortSignal): Promise<void> {
    const lastValidOrderIdRef = { id: null as string | null };

    if (opts.speed === 'ALL_AT_ONCE') {
      // Worker pool strictly capped at MAX_CONCURRENCY (20)
      let cursor = 0;
      const workerCount = Math.min(MAX_CONCURRENCY, total);
      const workers = Array.from({ length: workerCount }, async () => {
        while (!signal.aborted) {
          const idx = cursor++;
          if (idx >= total) break;
          await this.sendOne(idx, opts, signal, lastValidOrderIdRef);
        }
      });
      await Promise.all(workers);
      return;
    }

    // Rate-limited mode: 10/min (6000ms interval) or 60/min (1000ms interval)
    const intervalMs = opts.speed === '10_PER_MIN' ? 6000 : 1000;
    const inFlight = new Set<Promise<void>>();

    for (let i = 0; i < total; i++) {
      if (signal.aborted) break;

      // Enforce max 20 concurrent in-flight requests even if target is slow
      while (inFlight.size >= MAX_CONCURRENCY && !signal.aborted) {
        await Promise.race(inFlight);
      }
      if (signal.aborted) break;

      const task = this.sendOne(i, opts, signal, lastValidOrderIdRef).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);

      if (i + 1 < total && !signal.aborted) {
        await sleepWithAbort(intervalMs, signal);
      }
    }

    await Promise.allSettled(inFlight);
  }
}
