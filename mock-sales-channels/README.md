# Mock Sales Channels (DEMO TOOL)

> **DEMO TOOL: not part of the product. It stands in for real sales channels.**

A standalone Node.js + Express + TypeScript simulator that plays the role of external e-commerce marketplaces (**Channel A / Shopee Sim**, **Channel B / Lazada Sim**, **Channel C / TikTok Shop Sim**) so a team can demo and stress-test an OMS–WMS locally with **zero real marketplace integrations, zero external services, and zero real secrets**.

---

## Quick Start

```bash
cd mock-sales-channels
npm install
npm start
```

Open **http://localhost:4000** in your browser.

- With default settings (`MOCK_TARGET=true`), the built-in OMS–WMS receiver stub is active at `http://localhost:4000/mock-target`, so you can demo every feature immediately even before connecting your real OMS–WMS.
- Run automated tests:
  ```bash
  npm test
  ```
- Run TypeScript type check:
  ```bash
  npm run typecheck
  ```

---

## Environment Variables (`.env`)

Copy `.env.example` to `.env` if needed:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | Port for the simulator server, mock channel API, and web UI. |
| `TARGET_BASE_URL` | `http://localhost:4000/mock-target` | Base URL where outbound webhook POSTs are sent (appends `/webhooks/channels` by default — configurable in `src/contract.ts`). |
| `MOCK_TARGET` | `true` | Mounts the built-in OMS–WMS stub receiver at `/mock-target/webhooks/channels` when `true`. Set to `false` when demoing exclusively against your real OMS–WMS. |
| `PERSIST_FILE` | *(empty)* | Optional JSON file path (e.g. `./data/state.json`) to persist logs, sequences, and channel state across restarts. Leave blank for pure in-memory mode. |

---

## Explicit Assumptions

1. **Outbound webhook path:** By default, outbound events POST to `${TARGET_BASE_URL}/webhooks/channels` with headers `X-Channel-Id`, `X-Event-Id` (UUID), `X-Event-Type`, `X-Timestamp`, and `X-Signature` (lowercase hex HMAC-SHA256 of the exact raw UTF-8 JSON body). All paths, header names, and payload shapes live in **`src/contract.ts`**.
2. **Demo webhook secrets:** Hardcoded demo strings (`demo-secret-channel-a-2026`, `demo-secret-channel-b-2026`, `demo-secret-channel-c-2026`) in `src/channels.ts`. Never use these in production.
3. **Channel catalog & deliberate unmapped SKUs:** Each channel (`A`, `B`, `C`) has **20 SKUs**: 17 mapped (`CH-A-001`..`CH-A-017` mapped to shared master `SKU-001`..`SKU-017`) and **3 deliberately unmapped SKUs** (`CH-A-UNMAP-01`..`03`, etc.) so SKU-mapping failures can be demonstrated reliably.
4. **Built-in mock target initial stock:** When `MOCK_TARGET=true`, each of the 17 master SKUs starts with **500 units** in memory (shared across Channels A, B, C) so a 200-order valid bulk run succeeds while the **Order Above Stock** scenario (`qty = 99999`) deterministically returns `ALLOCATION_FAILED`. Use **Reset Mock Stock** (or `POST /mock-target/reset`) to refill stock between demos.
5. **Bulk `Include a few errors` mix:** Deterministically injects ~30% error orders (every 10th index: mod 3 = unmapped SKU, mod 6 = qty 99,999 over-stock, mod 9 = duplicate `externalOrderId`) so all counters (`Accepted`, `Rejected`, `Allocation Failed`) populate visibly.
6. **Retry attempt tracking:** Incoming pushes to `/mock-channels/:id/stock` and `/mock-channels/:id/order-status` group retries by `Idempotency-Key` / `X-Request-Id` header if provided, or by normalized `(channelId, endpoint, payload)` within a 10-minute window, resetting once a push returns `200 OK`. This shows attempt `#1`, `#2`, `#3` and elapsed time gaps (`+1.0s`, `+2.0s`, `+4.0s`, `+8.0s`, `+16.0s`).
7. **Timeout failure mode:** Setting a channel to `TIMEOUT` holds incoming `/stock` and `/order-status` requests for **10 seconds** before replying `504` (or logs immediately if the caller disconnects earlier).
8. **Fallback response parsing:** If the real OMS–WMS does not return `{ status: "ACCEPTED" | "REJECTED" | "ALLOCATION_FAILED", reason? }`, the simulator falls back strictly to HTTP status codes (`2xx` → `ACCEPTED`, `4xx` → `REJECTED`, `5xx`/network error → `FAILED`).
9. **Shipment label endpoint:** `/mock-channels/:id/shipment-label` always returns `{ trackingNumber }` and is intentionally unaffected by the failure mode toggle (per spec, failure modes apply to the two push endpoints `/stock` and `/order-status`).

---

## Endpoint List & `curl` Examples

### 1. Mock Channel Receiver API (OMS–WMS → Simulator)

- **Push stock availability:** `POST /mock-channels/:id/stock`
  ```bash
  curl -X POST http://localhost:4000/mock-channels/A/stock \
    -H "Content-Type: application/json" \
    -d '{"items":[{"channelSku":"CH-A-001","available":45},{"channelSku":"CH-A-002","available":12}]}'
  ```

- **Push order fulfillment status:** `POST /mock-channels/:id/order-status`
  ```bash
  curl -X POST http://localhost:4000/mock-channels/A/order-status \
    -H "Content-Type: application/json" \
    -d '{"externalOrderId":"A-000001","status":"PACKED","trackingNumber":"VN-A-000001"}'
  ```

- **Request shipping tracking label:** `POST /mock-channels/:id/shipment-label`
  ```bash
  curl -X POST http://localhost:4000/mock-channels/A/shipment-label \
    -H "Content-Type: application/json" \
    -d '{"externalOrderId":"A-000001"}'
  ```

### 2. Simulator Control & Inspection API

- **Inspect channel state & last 10 incoming pushes:** `GET /api/channels/state`
  ```bash
  curl http://localhost:4000/api/channels/state
  ```

- **Toggle channel failure mode (`OFF` | `ALWAYS_500` | `TIMEOUT` | `RANDOM_50`):**
  ```bash
  curl -X PATCH http://localhost:4000/api/channels/A/failure-mode \
    -H "Content-Type: application/json" \
    -d '{"failureMode":"ALWAYS_500"}'
  ```

- **Send a single new order:**
  ```bash
  curl -X POST http://localhost:4000/api/send/order \
    -H "Content-Type: application/json" \
    -d '{"channelId":"A","paymentStatus":"PAID"}'
  ```

- **Start / Stop bulk order generation:**
  ```bash
  curl -X POST http://localhost:4000/api/bulk/start \
    -H "Content-Type: application/json" \
    -d '{"channelId":"A","count":200,"speed":"60_PER_MIN","skuMix":"INCLUDE_ERRORS"}'

  curl -X POST http://localhost:4000/api/bulk/stop
  ```

- **Run an exception scenario (`duplicate_order` | `over_stock` | `unmapped_sku` | `cancel_before_order` | `refuse_stock_updates`):**
  ```bash
  curl -X POST http://localhost:4000/api/scenarios/duplicate_order \
    -H "Content-Type: application/json" \
    -d '{"channelId":"A"}'
  ```

- **Live event stream (SSE) & clear log:**
  - `GET /api/events/stream`
  - `DELETE /api/events`

### 3. Built-in Mock OMS–WMS Target (`MOCK_TARGET=true`)

- `POST /mock-target/webhooks/channels` — HMAC-verified webhook receiver
- `GET /mock-target/state` — inspect remaining stock per master SKU
- `POST /mock-target/reset` — refill stock to 500/SKU and clear seen orders

---

## How to Change the Contract

All outbound event payload interfaces, header names, target webhook URL builder, and response parser live in **one file**:

- **`src/contract.ts`**

To adapt to a different OMS–WMS API:
1. Edit `WEBHOOK_HEADERS` if your backend expects different header names.
2. Edit `buildTargetWebhookUrl(targetBaseUrl, channelId, eventType)` to point to your backend's exact webhook route.
3. Adjust any payload interface (`OrderCreatedPayload`, `OrderCancelledPayload`, etc.) and update its corresponding builder in `src/fakeData.ts` / `src/routes/api.ts`.
4. Adjust `classifyReceiverResponse(...)` if your backend uses custom JSON status fields.

---

## How to Connect to the Real OMS–WMS

1. Start your real OMS–WMS backend (for example, the Django OMS–WMS at `http://127.0.0.1:8000`).
2. Configure each channel's webhook secret in the OMS–WMS to match the demo secret in `src/channels.ts` (or update `src/channels.ts` with the secret generated by OMS–WMS when creating a channel account).
3. Update `buildTargetWebhookUrl()` in `src/contract.ts` if your OMS–WMS uses per-platform paths (e.g. `/api/v1/channels/<platform>/webhooks/<account_id>`).
4. Set `.env`:
   ```env
   PORT=4000
   TARGET_BASE_URL=http://127.0.0.1:8000
   MOCK_TARGET=false
   ```
   *(Or change `Target Base URL` live directly in the simulator top bar.)*
5. Configure the OMS–WMS channel's outbound `apiEndpoint` to point back to the simulator:
   - Stock updates: `http://localhost:4000/mock-channels/A/stock`
   - Order status updates: `http://localhost:4000/mock-channels/A/order-status`
   - Shipment label requests: `http://localhost:4000/mock-channels/A/shipment-label`
6. Restart the simulator with `npm start` and demo end-to-end!
