import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { CHANNELS, CHANNEL_IDS } from './channels.js';
import type { ChannelId, OrderCreatedLine, ReceiverStatus } from './contract.js';

export type FailureMode = 'OFF' | 'ALWAYS_500' | 'TIMEOUT' | 'RANDOM_50';

export interface EventLogEntry {
  id: string;
  timestamp: string;
  direction: 'OUTBOUND' | 'INBOUND';
  channelId: ChannelId;
  event: string;
  externalOrderId?: string;
  httpStatus: number | null;
  latencyMs: number;
  status: ReceiverStatus;
  responseSummary: string;
  attemptNumber?: number;
  gapMs?: number | null;
}

export interface IncomingPushRecord {
  timestamp: string;
  endpoint: '/stock' | '/order-status' | '/shipment-label';
  attemptNumber: number;
  gapMs: number | null;
  httpStatus: number;
  outcome: 'OK' | 'FAILED';
  summary: string;
}

export interface ChannelRuntimeState {
  id: ChannelId;
  name: string;
  platformLabel: string;
  skuCount: number;
  unmappedSkuCount: number;
  failureMode: FailureMode;
  lastPushAt: string | null;
  failureCount: number;
  recentPushes: IncomingPushRecord[];
}

export interface SentOrderRecord {
  externalOrderId: string;
  channelId: ChannelId;
  createdAt: string;
  paymentStatus: string;
  lines: OrderCreatedLine[];
}

interface PersistedSnapshot {
  orderSeq: Record<ChannelId, number>;
  returnSeq: Record<ChannelId, number>;
  labelSeq: Record<ChannelId, number>;
  events: EventLogEntry[];
  sentOrders: SentOrderRecord[];
  channels: Record<
    ChannelId,
    {
      failureMode: FailureMode;
      lastPushAt: string | null;
      failureCount: number;
      recentPushes: IncomingPushRecord[];
    }
  >;
}

const MAX_EVENTS = 500;
const MAX_SENT_ORDERS = 300;
const MAX_RECENT_PUSHES = 10;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

export class SimulatorStore {
  private orderSeq: Record<ChannelId, number> = { A: 0, B: 0, C: 0 };
  private returnSeq: Record<ChannelId, number> = { A: 0, B: 0, C: 0 };
  private labelSeq: Record<ChannelId, number> = { A: 0, B: 0, C: 0 };
  private events: EventLogEntry[] = [];
  private sentOrders: SentOrderRecord[] = [];
  private channelStates: Record<ChannelId, ChannelRuntimeState>;
  private attemptTrackers = new Map<string, { count: number; lastAt: number }>();
  private sseClients = new Set<Response>();
  private persistFile: string | null;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(persistFile: string | null = null) {
    this.persistFile = persistFile;
    this.channelStates = {
      A: this.createDefaultChannelState('A'),
      B: this.createDefaultChannelState('B'),
      C: this.createDefaultChannelState('C'),
    };
    this.loadSnapshot();
  }

  private createDefaultChannelState(id: ChannelId): ChannelRuntimeState {
    const def = CHANNELS[id];
    const unmapped = def.catalog.filter((s) => !s.mapped).length;
    return {
      id,
      name: def.name,
      platformLabel: def.platformLabel,
      skuCount: def.catalog.length,
      unmappedSkuCount: unmapped,
      failureMode: 'OFF',
      lastPushAt: null,
      failureCount: 0,
      recentPushes: [],
    };
  }

  private loadSnapshot(): void {
    if (!this.persistFile || !fs.existsSync(this.persistFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.persistFile, 'utf8')) as Partial<PersistedSnapshot>;
      if (parsed.orderSeq) this.orderSeq = { ...this.orderSeq, ...parsed.orderSeq };
      if (parsed.returnSeq) this.returnSeq = { ...this.returnSeq, ...parsed.returnSeq };
      if (parsed.labelSeq) this.labelSeq = { ...this.labelSeq, ...parsed.labelSeq };
      if (Array.isArray(parsed.events)) this.events = parsed.events.slice(0, MAX_EVENTS);
      if (Array.isArray(parsed.sentOrders)) this.sentOrders = parsed.sentOrders.slice(0, MAX_SENT_ORDERS);
      if (parsed.channels) {
        for (const id of CHANNEL_IDS) {
          const saved = parsed.channels[id];
          if (saved) {
            this.channelStates[id].failureMode = saved.failureMode || 'OFF';
            this.channelStates[id].lastPushAt = saved.lastPushAt || null;
            this.channelStates[id].failureCount = Number(saved.failureCount || 0);
            this.channelStates[id].recentPushes = Array.isArray(saved.recentPushes)
              ? saved.recentPushes.slice(0, MAX_RECENT_PUSHES)
              : [];
          }
        }
      }
    } catch {
      // Ignore corrupt persistence file and start fresh in memory
    }
  }

  private schedulePersist(): void {
    if (!this.persistFile) return;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushPersist();
    }, 300);
    this.persistTimer.unref();
  }

  public flushPersist(): void {
    if (!this.persistFile) return;
    try {
      const dir = path.dirname(this.persistFile);
      fs.mkdirSync(dir, { recursive: true });
      const snap: PersistedSnapshot = {
        orderSeq: this.orderSeq,
        returnSeq: this.returnSeq,
        labelSeq: this.labelSeq,
        events: this.events,
        sentOrders: this.sentOrders,
        channels: {
          A: {
            failureMode: this.channelStates.A.failureMode,
            lastPushAt: this.channelStates.A.lastPushAt,
            failureCount: this.channelStates.A.failureCount,
            recentPushes: this.channelStates.A.recentPushes,
          },
          B: {
            failureMode: this.channelStates.B.failureMode,
            lastPushAt: this.channelStates.B.lastPushAt,
            failureCount: this.channelStates.B.failureCount,
            recentPushes: this.channelStates.B.recentPushes,
          },
          C: {
            failureMode: this.channelStates.C.failureMode,
            lastPushAt: this.channelStates.C.lastPushAt,
            failureCount: this.channelStates.C.failureCount,
            recentPushes: this.channelStates.C.recentPushes,
          },
        },
      };
      fs.writeFileSync(this.persistFile, JSON.stringify(snap, null, 2), 'utf8');
    } catch {
      // Never crash demo server on persistence I/O failure
    }
  }

  public nextOrderId(channelId: ChannelId): string {
    this.orderSeq[channelId] += 1;
    this.schedulePersist();
    return `${channelId}-${String(this.orderSeq[channelId]).padStart(6, '0')}`;
  }

  public nextReturnId(channelId: ChannelId): string {
    this.returnSeq[channelId] += 1;
    this.schedulePersist();
    return `RET-${channelId}-${String(this.returnSeq[channelId]).padStart(6, '0')}`;
  }

  public nextTrackingNumber(channelId: ChannelId): string {
    this.labelSeq[channelId] += 1;
    this.schedulePersist();
    return `VN-${channelId}-${String(this.labelSeq[channelId]).padStart(6, '0')}`;
  }

  public recordSentOrder(record: SentOrderRecord): void {
    const existingIdx = this.sentOrders.findIndex(
      (o) => o.externalOrderId === record.externalOrderId && o.channelId === record.channelId,
    );
    if (existingIdx >= 0) {
      this.sentOrders.splice(existingIdx, 1);
    }
    this.sentOrders.unshift(record);
    if (this.sentOrders.length > MAX_SENT_ORDERS) {
      this.sentOrders.length = MAX_SENT_ORDERS;
    }
    this.schedulePersist();
    this.broadcast('orders', this.getSentOrders());
  }

  public getSentOrders(channelId?: ChannelId): SentOrderRecord[] {
    if (!channelId) return [...this.sentOrders];
    return this.sentOrders.filter((o) => o.channelId === channelId);
  }

  public findOrder(externalOrderId: string): SentOrderRecord | undefined {
    return this.sentOrders.find((o) => o.externalOrderId === externalOrderId);
  }

  public addEvent(entry: EventLogEntry): void {
    this.events.unshift(entry);
    if (this.events.length > MAX_EVENTS) {
      this.events.length = MAX_EVENTS;
    }
    this.schedulePersist();
    this.broadcast('event', entry);
  }

  public getEvents(channelId?: ChannelId): EventLogEntry[] {
    if (!channelId) return [...this.events];
    return this.events.filter((e) => e.channelId === channelId);
  }

  public clearEvents(): void {
    this.events = [];
    this.schedulePersist();
    this.broadcast('clear', { clearedAt: new Date().toISOString() });
  }

  public resetAll(): void {
    this.orderSeq = { A: 0, B: 0, C: 0 };
    this.returnSeq = { A: 0, B: 0, C: 0 };
    this.labelSeq = { A: 0, B: 0, C: 0 };
    this.events = [];
    this.sentOrders = [];
    this.attemptTrackers.clear();
    this.channelStates = {
      A: this.createDefaultChannelState('A'),
      B: this.createDefaultChannelState('B'),
      C: this.createDefaultChannelState('C'),
    };
    this.schedulePersist();
    this.broadcast('reset', {
      resetAt: new Date().toISOString(),
      channelsState: this.getChannelsState(),
    });
  }

  public setFailureMode(channelId: ChannelId, mode: FailureMode): ChannelRuntimeState {
    this.channelStates[channelId].failureMode = mode;
    this.schedulePersist();
    this.broadcast('channelState', this.getChannelsState());
    return this.channelStates[channelId];
  }

  public getFailureMode(channelId: ChannelId): FailureMode {
    return this.channelStates[channelId].failureMode;
  }

  /**
   * Track attempt number and time gap for a given incoming request key so retry
   * backoff intervals (e.g. 1, 2, 4, 8, 16 seconds) can be verified visually.
   */
  public registerPushAttempt(attemptKey: string): { attemptNumber: number; gapMs: number | null } {
    const now = Date.now();
    // Prune stale keys occasionally
    if (this.attemptTrackers.size > 500) {
      for (const [k, v] of this.attemptTrackers.entries()) {
        if (now - v.lastAt > ATTEMPT_WINDOW_MS) this.attemptTrackers.delete(k);
      }
    }
    const prev = this.attemptTrackers.get(attemptKey);
    if (!prev || now - prev.lastAt > ATTEMPT_WINDOW_MS) {
      this.attemptTrackers.set(attemptKey, { count: 1, lastAt: now });
      return { attemptNumber: 1, gapMs: null };
    }
    const nextCount = prev.count + 1;
    const gapMs = now - prev.lastAt;
    this.attemptTrackers.set(attemptKey, { count: nextCount, lastAt: now });
    return { attemptNumber: nextCount, gapMs };
  }

  public resetPushAttempt(attemptKey: string): void {
    this.attemptTrackers.delete(attemptKey);
  }

  public recordIncomingPush(channelId: ChannelId, push: IncomingPushRecord): void {
    const ch = this.channelStates[channelId];
    ch.lastPushAt = push.timestamp;
    if (push.outcome === 'FAILED') {
      ch.failureCount += 1;
    }
    ch.recentPushes.unshift(push);
    if (ch.recentPushes.length > MAX_RECENT_PUSHES) {
      ch.recentPushes.length = MAX_RECENT_PUSHES;
    }
    this.schedulePersist();
    this.broadcast('channelState', this.getChannelsState());
  }

  public getChannelsState(): ChannelRuntimeState[] {
    return CHANNEL_IDS.map((id) => ({
      ...this.channelStates[id],
      recentPushes: [...this.channelStates[id].recentPushes],
    }));
  }

  // -------------------------------------------------------------------------
  // Server-Sent Events (SSE)
  // -------------------------------------------------------------------------

  public addSseClient(res: Response): void {
    this.sseClients.add(res);
  }

  public removeSseClient(res: Response): void {
    this.sseClients.delete(res);
  }

  public broadcast(eventName: string, data: unknown): void {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }
}
