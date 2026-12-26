# Phase 5 — Staff app and live warehouse floor

## Acceptance

1. Staff see only their assigned pending picks; managers can assign authorized warehouse operators/managers and see warehouse pending picks.
2. Completion requires the expected bin code, SKU code, exact task quantity, and an active transit staging location.
3. Current session, warehouse membership, task assignment/revision, bin and SKU are checked on the server for every command.
4. Completion transfers on-hand and its reservation to staging in the same transaction as task/order history and a durable outbox event.
5. Offline task data and commands persist locally without credentials. Response loss, reload and multiple tabs replay one server transaction only.
6. Rejected commands require review and are never presented as server-completed.
7. Managers read a snapshot keyed by catalog Bin IDs; inventory and published-layout changes update the map from server state.
8. Cursor events replay after reconnect; session expiry or access revocation closes the stream.
9. Changing account or warehouse prevents queued work from being sent under another session.

## Decisions

- Same-origin responsive web page; keyboard-wedge barcode readers and optional browser BarcodeDetector.
- Whole-task picking. Short quantity must be reported; never silently reduce a reservation.
- One immutable device command and idempotency key per staff user, warehouse and task.
- Durable outbox rows are written with the business transaction; SSE carries references and clients read an authoritative snapshot.
- Recheck current session/access on each short-lived event stream.
- Published layout defines drawing positions; database bin IDs and stock balances define status.
- Existing 5173 demo remains separate from backend authentication and operations at port 8000.

Local SQLite is not production-concurrency validation. Confirm offline/resume, session revocation, HTTPS and event streaming with PostgreSQL and real devices before rollout.
