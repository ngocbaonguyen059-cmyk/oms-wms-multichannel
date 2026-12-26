# OMS-WMS Production Deployment, Disaster Recovery & PDA Verification Runbook

Covers **NFR-07** (flash-sale availability ≥ 90%), **NFR-09** (RTO < 15 min, RPO < 1 min), **NFR-12** (TLS encryption & HMAC signature verification), and **NFR-16** (Android 8.0+ & handheld barcode PDA compatibility).

---

## 1. Architecture & Flash-Sale Availability (`NFR-07`, `NFR-12`)

| Component | Template | Purpose |
|---|---|---|
| Environment | [`.env.production.example`](../deploy/.env.production.example) | Enforces `OMS_ENV=production`, PostgreSQL, `SECURE_SSL_REDIRECT`, HSTS, secure cookies, and `OMS_TRUST_PROXY_SSL=1`. |
| Reverse Proxy | [`deploy/nginx/oms-wms.conf`](../deploy/nginx/oms-wms.conf) | TLS 1.2/1.3 termination, HTTP→HTTPS 301, unbuffered SSE (`/events`), webhook rate-limiting & HMAC header preservation, `/healthz` upstream checks. |
| App Server | [`deploy/gunicorn.conf.py`](../deploy/gunicorn.conf.py) | Multi-worker Gunicorn (`gthread` or `uvicorn.workers.UvicornWorker` for high-concurrency SSE), graceful reloads, bounded memory (`max_requests=2000`). |
| Background Workers | [`deploy/systemd/`](../deploy/systemd/) | `oms-web.service`, `oms-channel-sync.timer` (every 5s), `oms-release-holds.timer` (every 1m), `oms-backup.timer` (daily 02:00). |

### Production Deployment Sequence
1. Copy `deploy/.env.production.example` to `/etc/oms-wms/oms.env` (`chmod 600`) and set real `DJANGO_SECRET_KEY`, `DJANGO_ALLOWED_HOSTS`, `DJANGO_CSRF_TRUSTED_ORIGINS`, and `POSTGRES_*`.
2. Apply migrations & static files:
   ```bash
   cd /opt/oms-wms/backend
   /opt/oms-wms/.venv/bin/python manage.py migrate --noinput
   /opt/oms-wms/.venv/bin/python manage.py collectstatic --noinput
   /opt/oms-wms/.venv/bin/python manage.py check --deploy
   ```
3. Install systemd units (`oms-web.service`, `oms-channel-sync.timer`, `oms-release-holds.timer`, `oms-backup.timer`) and enable them with `systemctl enable --now`.
4. Install `deploy/nginx/oms-wms.conf`, run `nginx -t`, and reload Nginx.
5. Verify runtime health & observability:
   - `curl -fsS https://oms.example.com/healthz` → `{"status": "ok", "errorRateAlert": false}`
   - Manager endpoint `GET /api/v1/operations/metrics` tracks the 5-minute sliding 5xx error rate and logs `OBSERVABILITY_ALERT` whenever 5xx exceeds `1%` (`NFR-19`).
   - Run `python tests/benchmark_nfr.py --transactions 200 --workers 8` against staging PostgreSQL before major flash-sale events (`NFR-01`, `NFR-02`, `NFR-03`, `NFR-06`).

### Webhook Signature Verification (`NFR-12`)
- All external marketplace webhooks (`/api/v1/channels/webhooks/{platform}/{account_id}`) verify HMAC-SHA256 signatures against the per-account `webhook_secret` using constant-time comparison (`hmac.compare_digest`).
- Never strip or rewrite raw request bodies at the proxy layer; `deploy/nginx/oms-wms.conf` passes headers and body untouched over TLS.

---

## 2. Backup & Point-in-Time Recovery (`NFR-09`: RPO < 1 min, RTO < 15 min)

### Continuous WAL Archiving (RPO < 1 min)
- Install [`deploy/postgres/postgresql-pitr.conf`](../deploy/postgres/postgresql-pitr.conf) into PostgreSQL `conf.d/`.
- `archive_timeout = 45s` guarantees committed WAL segments are shipped to `/var/backups/oms-wms/wal` at least every 45 seconds (worst-case RPO < 1 minute).
- Schedule [`deploy/postgres/basebackup.sh`](../deploy/postgres/basebackup.sh) daily via cron/systemd alongside `oms-backup.timer` (`manage.py backup_db` + `manage.py operational_check`).

### Recovery Drill Procedure (RTO < 15 min)
1. Identify the latest verified base backup in `/var/backups/oms-wms/basebackups/`.
2. Run [`deploy/postgres/pitr-restore.sh`](../deploy/postgres/pitr-restore.sh):
   ```bash
   sudo ./deploy/postgres/pitr-restore.sh /var/backups/oms-wms/basebackups/base-YYYYMMDDTHHMMSSZ
   # Or to recover to an exact timestamp before an accidental write:
   sudo ./deploy/postgres/pitr-restore.sh /var/backups/oms-wms/basebackups/base-YYYYMMDDTHHMMSSZ "2026-12-17 09:05:00+07"
   ```
3. Verify post-recovery integrity:
   ```bash
   /opt/oms-wms/.venv/bin/python /opt/oms-wms/backend/manage.py operational_check
   curl -fsS https://oms.example.com/healthz
   ```
4. Confirm elapsed recovery time printed by `pitr-restore.sh` is `< 900s` (15 minutes) and inspect `GET /api/v1/warehouses/{wh}/inventory/reconcile` (`"consistent": true`).

---

## 3. Live Browser & Android 8.0+ / Handheld PDA Verification Checklist (`NFR-16`)

Perform this sign-off on at least one desktop Chromium browser and one Android 8.0+ handheld barcode PDA (e.g., Zebra TC21/TC26, Honeywell EDA51/52, Urovo DT40) in keyboard-wedge scan mode:

| # | Check | Expected Result | Pass |
|---|---|---|---|
| 1 | Open `https://oms.example.com/staff/` on Android 8.0+ Chrome/WebView | Page loads cleanly with responsive touch targets, zero JS console errors, and service worker `oms-staff-shell-v3` registers. | [ ] |
| 2 | Sign in as warehouse operator (`operator` role) | Only assigned warehouse and operator-scoped views appear (`403` on manager/admin endpoints). | [ ] |
| 3 | Hardware barcode scan (keyboard-wedge HID with CR/Enter suffix) on **Pick** task | Scanning bin barcode and SKU barcode populates fields cleanly, plays the distinct **success tone** (`NFR-14`), and submits in `< 0.2s` (`NFR-02`). | [ ] |
| 4 | Wrong bin or wrong SKU barcode scan | Rejects immediately with **error alert tone** (`NFR-14`) and clear mismatch message; stock does not mutate. | [ ] |
| 5 | **Batch pick** mode (`FR-19`) & **Put-away** mode (`FR-16`, `FR-14`) | Displays ABC-optimal bin suggestions on Put-away; confirms full batch quantity atomically. | [ ] |
| 6 | **Offline & reconnect recovery** (`NFR-05`, `NFR-08`) | Disable Wi-Fi → confirm a pick → queued in IndexedDB with pending badge → re-enable Wi-Fi → auto-retries with 5-step backoff (`1s..16s`) and syncs once via `idempotencyKey`. | [ ] |
| 7 | **Live SSE ATP update** (`NFR-03`) | Allocate an order on Desktop Dashboard → Staff PDA and Live Floor view reflect updated stock/tasks within `< 3s` without manual reload. | [ ] |
| 8 | **Desktop Dispatch & PII Masking** (`FR-21`, `FR-27`, `NFR-11`) | Pack verification rejects short/wrong SKU; `Print label` renders scannable Code-39 SVG barcode with masked phone/address; `Handover manifest` prints cleanly. | [ ] |
