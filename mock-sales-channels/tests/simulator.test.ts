import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CHANNELS } from '../src/channels.js';
import { WEBHOOK_HEADERS } from '../src/contract.js';
import { buildOrderCreatedPayload } from '../src/fakeData.js';
import { createApp, type AppInstance } from '../src/index.js';
import { runScenario } from '../src/scenarios.js';
import { sendOutboundEvent, signRawBody, verifyRawBodySignature } from '../src/sender.js';

describe('Mock Sales Channels Simulator', () => {
  let instance: AppInstance;
  let server: http.Server;
  let baseUrl: string;
  let mockTargetUrl: string;

  before(async () => {
    instance = createApp({ port: 0, mockTarget: true, persistFile: null });
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
    mockTargetUrl = `${baseUrl}/mock-target`;
    instance.config.targetBaseUrl = mockTargetUrl;
  });

  after(async () => {
    await instance.bulkRunner.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('generates and verifies HMAC-SHA256 signatures over exact raw JSON body', () => {
    const raw = JSON.stringify({ externalOrderId: 'A-000001', qty: 2 });
    const secret = CHANNELS.A.webhookSecret;
    const sig = signRawBody(raw, secret);

    assert.equal(sig.length, 64);
    assert.equal(verifyRawBodySignature(raw, secret, sig), true);
    assert.equal(verifyRawBodySignature(raw + ' ', secret, sig), false);
    assert.equal(verifyRawBodySignature(raw, 'wrong-secret', sig), false);
    assert.equal(verifyRawBodySignature(raw, secret, '0'.repeat(64)), false);
  });

  it('rejects wrong HMAC signature at the built-in mock target (HTTP 401 REJECTED)', async () => {
    const payload = buildOrderCreatedPayload({
      channelId: 'A',
      externalOrderId: instance.store.nextOrderId('A'),
      paymentStatus: 'PAID',
      lineCount: 1,
    });

    const res = await sendOutboundEvent({
      store: instance.store,
      channelId: 'A',
      eventType: 'order.created',
      payload,
      targetBaseUrl: mockTargetUrl,
      overrideSignature: 'deadbeef'.repeat(8),
    });

    assert.equal(res.httpStatus, 401);
    assert.equal(res.status, 'REJECTED');
    assert.match(res.responseSummary, /Invalid HMAC signature/i);
  });

  it('runs duplicate order scenario: 1st ACCEPTED, 2nd REJECTED (duplicate)', async () => {
    const out = await runScenario(instance.store, 'duplicate_order', 'A', mockTargetUrl);
    assert.equal(out.results.length, 2);
    assert.equal(out.results[0].status, 'ACCEPTED');
    assert.equal(out.results[1].status, 'REJECTED');
    assert.match(out.results[1].responseSummary, /Duplicate/i);
  });

  it('runs over-stock, unmapped SKU, and cancel-before-order scenarios with expected outcomes', async () => {
    const overStock = await runScenario(instance.store, 'over_stock', 'B', mockTargetUrl);
    assert.equal(overStock.results[0].status, 'ALLOCATION_FAILED');

    const unmapped = await runScenario(instance.store, 'unmapped_sku', 'C', mockTargetUrl);
    assert.equal(unmapped.results[0].status, 'REJECTED');
    assert.match(unmapped.results[0].responseSummary, /not mapped/i);

    const cancelFirst = await runScenario(instance.store, 'cancel_before_order', 'A', mockTargetUrl);
    assert.equal(cancelFirst.results[0].status, 'ACCEPTED');
    assert.equal(cancelFirst.results[1].status, 'REJECTED');
    assert.match(cancelFirst.results[1].responseSummary, /cancelled before arrival/i);
  });

  it('computes accurate bulk send counter totals for valid-only and mixed-error runs', async () => {
    instance.mockTargetEngine?.reset();

    instance.bulkRunner.start({
      channelId: 'B',
      targetBaseUrl: mockTargetUrl,
      count: 25,
      speed: 'ALL_AT_ONCE',
      skuMix: 'INCLUDE_ERRORS',
    });

    const finalState = await instance.bulkRunner.waitForCompletion();
    assert.equal(finalState.running, false);
    assert.equal(finalState.sent, 25);
    assert.equal(
      finalState.accepted + finalState.rejected + finalState.allocationFailed + finalState.failed,
      finalState.sent,
    );
    assert.ok(finalState.accepted > 0, 'Expected some accepted orders');
    assert.ok(finalState.rejected > 0, 'Expected some rejected (unmapped/duplicate) orders');
    assert.ok(finalState.allocationFailed > 0, 'Expected some allocation-failed (over-stock) orders');
  });

  it('halts a rate-limited bulk run within 1 second when Stop is called', async () => {
    instance.bulkRunner.start({
      channelId: 'C',
      targetBaseUrl: mockTargetUrl,
      count: 200,
      speed: '60_PER_MIN',
      skuMix: 'VALID_ONLY',
    });

    // Wait briefly so at least 1 order is sent
    await new Promise((r) => setTimeout(r, 150));

    const stopStart = performance.now();
    const stopped = await instance.bulkRunner.stop();
    const stopElapsedMs = performance.now() - stopStart;

    assert.equal(stopped.running, false);
    assert.equal(stopped.stopped, true);
    assert.ok(stopped.sent >= 1 && stopped.sent < 200);
    assert.ok(stopElapsedMs < 1000, `Stop took ${stopElapsedMs}ms (expected < 1000ms)`);
  });

  it('records failed retry attempts under ALWAYS_500 and exposes them in /api/channels/state', async () => {
    await runScenario(instance.store, 'refuse_stock_updates', 'A', mockTargetUrl);

    const stockBody = JSON.stringify({ items: [{ channelSku: 'CH-A-001', available: 42 }] });
    const r1 = await fetch(`${baseUrl}/mock-channels/A/stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stockBody,
    });
    assert.equal(r1.status, 500);

    await new Promise((r) => setTimeout(r, 50));
    const r2 = await fetch(`${baseUrl}/mock-channels/A/stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stockBody,
    });
    assert.equal(r2.status, 500);

    const stateRes = await fetch(`${baseUrl}/api/channels/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      channels: Array<{ id: string; failureMode: string; failureCount: number; recentPushes: Array<{ attemptNumber: number; httpStatus: number }> }>;
    };
    const chA = stateJson.channels.find((c) => c.id === 'A');
    assert.ok(chA);
    assert.equal(chA.failureMode, 'ALWAYS_500');
    assert.ok(chA.failureCount >= 2);
    assert.equal(chA.recentPushes[0].attemptNumber, 2);
    assert.equal(chA.recentPushes[0].httpStatus, 500);

    // Reset failure mode and test shipment-label endpoint
    instance.store.setFailureMode('A', 'OFF');
    const lblRes = await fetch(`${baseUrl}/mock-channels/A/shipment-label`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalOrderId: 'A-000999' }),
    });
    assert.equal(lblRes.status, 200);
    const lbl = (await lblRes.json()) as { trackingNumber: string };
    assert.match(lbl.trackingNumber, /^VN-A-\d{6}$/);
  });

  it('handles unreachable target gracefully without crashing and logs FAILED', async () => {
    const payload = buildOrderCreatedPayload({
      channelId: 'A',
      externalOrderId: instance.store.nextOrderId('A'),
      lineCount: 1,
    });
    const res = await sendOutboundEvent({
      store: instance.store,
      channelId: 'A',
      eventType: 'order.created',
      payload,
      targetBaseUrl: 'http://127.0.0.1:1', // closed port
      timeoutMs: 2000,
    });
    assert.equal(res.httpStatus, null);
    assert.equal(res.status, 'FAILED');
    assert.match(res.responseSummary, /unreachable|timed out/i);
  });

  it('rejects raw webhook calls with missing headers cleanly', async () => {
    const res = await fetch(`${mockTargetUrl}/webhooks/channels`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [WEBHOOK_HEADERS.channelId]: 'A',
        [WEBHOOK_HEADERS.eventType]: 'order.created',
      },
      body: JSON.stringify({ externalOrderId: 'A-NO-SIG', lines: [] }),
    });
    assert.equal(res.status, 401);
  });

  it('resets events, sent orders, counters, and failure modes cleanly via POST /api/reset', async () => {
    instance.store.setFailureMode('A', 'ALWAYS_500');
    await fetch(`${baseUrl}/api/send/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: 'A', targetBaseUrl: mockTargetUrl }),
    });
    assert.ok(instance.store.getEvents().length > 0);
    assert.ok(instance.store.getSentOrders().length > 0);

    const resetRes = await fetch(`${baseUrl}/api/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    const body = (await resetRes.json()) as { ok: boolean; channelsState: Array<{ id: string; failureMode: string; failureCount: number }> };
    assert.equal(body.ok, true);
    assert.equal(instance.store.getEvents().length, 0);
    assert.equal(instance.store.getSentOrders().length, 0);
    assert.equal(instance.store.getFailureMode('A'), 'OFF');
    assert.equal(instance.store.nextOrderId('A'), 'A-000001');
  });
});
