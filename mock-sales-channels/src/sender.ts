import crypto from 'node:crypto';
import { CHANNELS } from './channels.js';
import {
  buildTargetWebhookUrl,
  classifyReceiverResponse,
  WEBHOOK_HEADERS,
  type ChannelId,
  type EventPayloadMap,
  type OutboundEventType,
  type ReceiverStatus,
} from './contract.js';
import type { EventLogEntry, SimulatorStore } from './store.js';

export function signRawBody(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export function verifyRawBodySignature(
  rawBody: string,
  secret: string,
  providedSignature: string | undefined,
): boolean {
  if (!providedSignature || typeof providedSignature !== 'string') return false;
  const expected = signRawBody(rawBody, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(providedSignature.trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface SendEventOptions<T extends OutboundEventType> {
  store: SimulatorStore;
  channelId: ChannelId;
  eventType: T;
  payload: EventPayloadMap[T];
  targetBaseUrl: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  overrideSignature?: string;
}

export interface SendEventResult {
  eventId: string;
  httpStatus: number | null;
  latencyMs: number;
  status: ReceiverStatus;
  responseSummary: string;
  responseBody: unknown;
  logEntry: EventLogEntry;
}

export async function sendOutboundEvent<T extends OutboundEventType>(
  opts: SendEventOptions<T>,
): Promise<SendEventResult> {
  const channel = CHANNELS[opts.channelId];
  const eventId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const rawBody = JSON.stringify(opts.payload);
  const signature = opts.overrideSignature ?? signRawBody(rawBody, channel.webhookSecret);
  const url = buildTargetWebhookUrl(opts.targetBaseUrl, opts.channelId, opts.eventType);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [WEBHOOK_HEADERS.channelId]: opts.channelId,
    [WEBHOOK_HEADERS.eventId]: eventId,
    [WEBHOOK_HEADERS.eventType]: opts.eventType,
    [WEBHOOK_HEADERS.timestamp]: timestamp,
    [WEBHOOK_HEADERS.signature]: signature,
  };

  const started = performance.now();
  let httpStatus: number | null = null;
  let responseBody: unknown = null;
  let networkError: string | undefined;

  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 12000);
  const combinedSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: combinedSignal,
    });
    httpStatus = res.status;
    const text = await res.text();
    if (text) {
      try {
        responseBody = JSON.parse(text);
      } catch {
        responseBody = text.slice(0, 200);
      }
    }
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'AbortError' && opts.signal?.aborted) {
      networkError = 'Aborted (stopped by user)';
    } else if (e.name === 'TimeoutError') {
      networkError = 'Request timed out';
    } else {
      const code = e.cause?.code ? ` (${e.cause.code})` : '';
      networkError = `Target unreachable${code}: ${e.cause?.message || e.message}`;
    }
  }

  const latencyMs = Math.max(1, Math.round(performance.now() - started));
  const classified = classifyReceiverResponse(httpStatus, responseBody, networkError);

  const extId =
    'externalOrderId' in opts.payload && typeof opts.payload.externalOrderId === 'string'
      ? opts.payload.externalOrderId
      : undefined;

  const logEntry: EventLogEntry = {
    id: eventId,
    timestamp,
    direction: 'OUTBOUND',
    channelId: opts.channelId,
    event: extId ? `${opts.eventType} (${extId})` : opts.eventType,
    externalOrderId: extId,
    httpStatus,
    latencyMs,
    status: classified.status,
    responseSummary: classified.summary,
  };

  opts.store.addEvent(logEntry);

  if (opts.eventType === 'order.created') {
    const orderPayload = opts.payload as EventPayloadMap['order.created'];
    opts.store.recordSentOrder({
      externalOrderId: orderPayload.externalOrderId,
      channelId: opts.channelId,
      createdAt: orderPayload.createdAt,
      paymentStatus: orderPayload.paymentStatus,
      lines: orderPayload.lines,
    });
  }

  return {
    eventId,
    httpStatus,
    latencyMs,
    status: classified.status,
    responseSummary: classified.summary,
    responseBody,
    logEntry,
  };
}
