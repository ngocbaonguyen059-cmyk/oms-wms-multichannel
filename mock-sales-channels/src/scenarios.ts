import type { ChannelId } from './contract.js';
import { buildOrderCreatedPayload } from './fakeData.js';
import { sendOutboundEvent, type SendEventResult } from './sender.js';
import type { SimulatorStore } from './store.js';

export type ScenarioId =
  | 'duplicate_order'
  | 'over_stock'
  | 'unmapped_sku'
  | 'cancel_before_order'
  | 'refuse_stock_updates';

export interface ScenarioRunResult {
  scenario: ScenarioId;
  channelId: ChannelId;
  expected: string;
  summary: string;
  results: Array<{
    step: string;
    httpStatus: number | null;
    status: string;
    responseSummary: string;
  }>;
}

function summarizeStep(step: string, r: SendEventResult) {
  return {
    step,
    httpStatus: r.httpStatus,
    status: r.status,
    responseSummary: r.responseSummary,
  };
}

export async function runScenario(
  store: SimulatorStore,
  scenario: ScenarioId,
  channelId: ChannelId,
  targetBaseUrl: string,
): Promise<ScenarioRunResult> {
  switch (scenario) {
    case 'duplicate_order': {
      const externalOrderId = store.nextOrderId(channelId);
      const payload = buildOrderCreatedPayload({
        channelId,
        externalOrderId,
        paymentStatus: 'PAID',
        lineCount: 1,
      });
      const first = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.created',
        payload,
        targetBaseUrl,
      });
      const second = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.created',
        payload,
        targetBaseUrl,
      });
      return {
        scenario,
        channelId,
        expected: '1st ACCEPTED, 2nd REJECTED (duplicate externalOrderId)',
        summary: `Sent ${externalOrderId} twice: 1st=${first.status}, 2nd=${second.status}`,
        results: [
          summarizeStep(`1st order.created (${externalOrderId})`, first),
          summarizeStep(`2nd duplicate order.created (${externalOrderId})`, second),
        ],
      };
    }

    case 'over_stock': {
      const externalOrderId = store.nextOrderId(channelId);
      const payload = buildOrderCreatedPayload({
        channelId,
        externalOrderId,
        paymentStatus: 'PAID',
        hugeQty: 99999,
      });
      const res = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.created',
        payload,
        targetBaseUrl,
      });
      return {
        scenario,
        channelId,
        expected: 'ALLOCATION_FAILED (requested quantity exceeds available stock)',
        summary: `Sent ${externalOrderId} with qty=99999: ${res.status}`,
        results: [summarizeStep(`order.created qty=99999 (${externalOrderId})`, res)],
      };
    }

    case 'unmapped_sku': {
      const externalOrderId = store.nextOrderId(channelId);
      const payload = buildOrderCreatedPayload({
        channelId,
        externalOrderId,
        paymentStatus: 'PAID',
        useUnmappedSku: true,
      });
      const sku = payload.lines[0]?.channelSku || 'UNMAPPED';
      const res = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.created',
        payload,
        targetBaseUrl,
      });
      return {
        scenario,
        channelId,
        expected: 'REJECTED (SKU not mapped in OMS-WMS)',
        summary: `Sent ${externalOrderId} with unmapped ${sku}: ${res.status}`,
        results: [summarizeStep(`order.created unmapped ${sku} (${externalOrderId})`, res)],
      };
    }

    case 'cancel_before_order': {
      const externalOrderId = store.nextOrderId(channelId);
      const cancelRes = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.cancelled',
        payload: {
          externalOrderId,
          reason: 'Buyer cancelled before order.created webhook arrived',
        },
        targetBaseUrl,
      });
      const createPayload = buildOrderCreatedPayload({
        channelId,
        externalOrderId,
        paymentStatus: 'PAID',
        lineCount: 1,
      });
      const createRes = await sendOutboundEvent({
        store,
        channelId,
        eventType: 'order.created',
        payload: createPayload,
        targetBaseUrl,
      });
      return {
        scenario,
        channelId,
        expected: 'order.cancelled recorded first; late order.created REJECTED (pre-cancelled, 0 stock locked)',
        summary: `Pre-cancel ${externalOrderId}: cancel=${cancelRes.status}, late create=${createRes.status}`,
        results: [
          summarizeStep(`1st order.cancelled (${externalOrderId})`, cancelRes),
          summarizeStep(`2nd late order.created (${externalOrderId})`, createRes),
        ],
      };
    }

    case 'refuse_stock_updates': {
      store.setFailureMode(channelId, 'ALWAYS_500');
      return {
        scenario,
        channelId,
        expected: `Channel ${channelId} set to ALWAYS_500 — trigger a stock change in OMS-WMS to watch retries fail with 500`,
        summary: `Channel ${channelId} failure mode switched to ALWAYS_500. Trigger a stock push to /mock-channels/${channelId}/stock to verify retry backoff.`,
        results: [
          {
            step: `Set Channel ${channelId} failureMode = ALWAYS_500`,
            httpStatus: 200,
            status: 'ACCEPTED',
            responseSummary: `Now refusing /mock-channels/${channelId}/stock & /order-status with HTTP 500`,
          },
        ],
      };
    }
  }
}
