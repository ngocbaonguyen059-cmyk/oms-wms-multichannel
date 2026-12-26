/**
 * SINGLE CONTRACT FILE — Adjust event payload fields, headers, target URL path,
 * and response parsing here to match your real OMS-WMS API.
 */

export type ChannelId = 'A' | 'B' | 'C';

export type OutboundEventType =
  | 'order.created'
  | 'order.cancelled'
  | 'return.created'
  | 'payment.updated'
  | 'stock.snapshot';

export type PaymentStatus = 'PAID' | 'PENDING';
export type PaymentUpdateStatus = 'PAID' | 'FAILED' | 'EXPIRED';
export type MockOrderStatus = 'RESERVED' | 'PACKED' | 'HANDED_OVER' | 'CANCELLED';

export type ReceiverStatus = 'ACCEPTED' | 'REJECTED' | 'ALLOCATION_FAILED' | 'FAILED';

/** Standard headers attached to every outbound webhook HTTP POST. */
export const WEBHOOK_HEADERS = {
  channelId: 'X-Channel-Id',
  eventId: 'X-Event-Id',
  eventType: 'X-Event-Type',
  timestamp: 'X-Timestamp',
  signature: 'X-Signature',
} as const;

/**
 * Outbound webhook endpoint path appended to TARGET_BASE_URL.
 * Change this function if your real OMS-WMS expects a different path pattern
 * (for example, `/api/v1/channels/${channelId}/webhooks`).
 */
export function buildTargetWebhookUrl(
  targetBaseUrl: string,
  _channelId: ChannelId,
  _eventType: OutboundEventType,
): string {
  return `${targetBaseUrl.replace(/\/+$/, '')}/webhooks/channels`;
}

// ---------------------------------------------------------------------------
// Outbound Event Schemas (Simulator -> OMS-WMS)
// ---------------------------------------------------------------------------

export interface BuyerInfo {
  name: string;
  phone: string;
  address: string;
}

export interface OrderCreatedLine {
  channelSku: string;
  qty: number;
  unitPrice: number;
}

export interface OrderCreatedPayload {
  externalOrderId: string;
  createdAt: string;
  paymentStatus: PaymentStatus;
  paymentDeadline?: string;
  buyer: BuyerInfo;
  lines: OrderCreatedLine[];
}

export interface OrderCancelledPayload {
  externalOrderId: string;
  reason: string;
}

export interface ReturnCreatedLine {
  channelSku: string;
  qty: number;
  reason: string;
}

export interface ReturnCreatedPayload {
  externalOrderId: string;
  returnId: string;
  lines: ReturnCreatedLine[];
}

export interface PaymentUpdatedPayload {
  externalOrderId: string;
  paymentStatus: PaymentUpdateStatus;
}

export interface StockSnapshotItem {
  channelSku: string;
  quantity: number;
}

export interface StockSnapshotPayload {
  items: StockSnapshotItem[];
}

export type OutboundEventPayload =
  | OrderCreatedPayload
  | OrderCancelledPayload
  | ReturnCreatedPayload
  | PaymentUpdatedPayload
  | StockSnapshotPayload;

export interface EventPayloadMap {
  'order.created': OrderCreatedPayload;
  'order.cancelled': OrderCancelledPayload;
  'return.created': ReturnCreatedPayload;
  'payment.updated': PaymentUpdatedPayload;
  'stock.snapshot': StockSnapshotPayload;
}

// ---------------------------------------------------------------------------
// Inbound Mock Channel API Schemas (OMS-WMS -> Simulator)
// ---------------------------------------------------------------------------

export interface InboundStockPushBody {
  items: Array<{ channelSku: string; available: number }>;
}

export interface InboundOrderStatusPushBody {
  externalOrderId: string;
  status: MockOrderStatus;
  trackingNumber?: string;
}

export interface InboundShipmentLabelBody {
  externalOrderId: string;
}

export interface ShipmentLabelResponse {
  trackingNumber: string;
}

// ---------------------------------------------------------------------------
// Receiver Response Classification
// ---------------------------------------------------------------------------

export interface MockTargetResponse {
  status: 'ACCEPTED' | 'REJECTED' | 'ALLOCATION_FAILED';
  reason?: string;
}

/**
 * Interpret the OMS-WMS receiver response.
 * - If JSON matches `{ status: "ACCEPTED" | "REJECTED" | "ALLOCATION_FAILED" }`, use it directly.
 * - Otherwise fall back to HTTP status code only (works cleanly with any real OMS-WMS API).
 */
export function classifyReceiverResponse(
  httpStatus: number | null,
  body: unknown,
  networkError?: string,
): { status: ReceiverStatus; summary: string } {
  if (networkError || httpStatus === null) {
    return { status: 'FAILED', summary: networkError || 'Network error (target unreachable)' };
  }

  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    const rawStatus = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';
    const reason = typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.trim()
      : typeof rec.message === 'string' && rec.message.trim()
        ? rec.message.trim()
        : typeof rec.error === 'string' && rec.error.trim()
          ? rec.error.trim()
          : '';

    if (rawStatus === 'ACCEPTED' || rawStatus === 'REJECTED' || rawStatus === 'ALLOCATION_FAILED') {
      return {
        status: rawStatus,
        summary: reason ? `${rawStatus}: ${reason}` : rawStatus,
      };
    }
  }

  // Fallback when real OMS-WMS uses a custom response format: rely on HTTP status only.
  if (httpStatus >= 200 && httpStatus < 300) {
    return { status: 'ACCEPTED', summary: `HTTP ${httpStatus} OK` };
  }
  if (httpStatus >= 400 && httpStatus < 500) {
    return { status: 'REJECTED', summary: `HTTP ${httpStatus}` };
  }
  return { status: 'FAILED', summary: `HTTP ${httpStatus}` };
}
