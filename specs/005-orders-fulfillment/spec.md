# Phase 4 — Orders and fulfillment

Scope: backend only. Reuse the phase-1 session/access model and phase-3 stock ledger; preserve the existing demo dashboard and layout editor.

## Acceptance

1. A multi-line order allocates only eligible, unreserved stock. A requested shipment is atomic across all SKUs/bins.
2. Two concurrent orders cannot reserve more than the last available stock.
3. Assigned pick tasks move goods and their holds to staging without reducing warehouse totals.
4. Packing requires every pick and an exact SKU/quantity confirmation.
5. Dispatch decreases on-hand and held stock once and creates one immutable goods-issue document. Concurrent double clicks, including different keys, cannot create another issue/document.
6. Partial shipments require an explicit order policy and explicit requested quantities; remaining quantities are tracked, never silently dropped. One open shipment at a time, multiple dispatched shipments permitted.
7. Delivery success records recipient/proof reference. Failure records a reason, leaves dispatched stock outside warehouse totals, and can be followed by delivery success.
8. Releasing an unshipped batch cancels pending picks and restores availability. Cancelling an order closes only unshipped quantities; staged goods remain physically staged.
9. All reads/writes enforce current warehouse access. Only the assigned picker/manager can complete a pick; assignment, issue and cancellation require manager access.
10. Events, ledger entries and dispatch snapshots preserve actor, time and references. Reconciliation stays consistent after picking, release and dispatch.

## Decisions

- Default full shipment; allowPartial is chosen at order creation. No silent short picking/packing/dispatch.
- One SKU per order line, integer millionths of base units, no pricing/payment scope.
- Automatic allocation by bin code, not lot-based FIFO/FEFO.
- One whole-reservation pick per task. Manager may complete for an assigned picker with their own actor recorded.
- Dispatch is manager-confirmed. Delivery status is manual, without carrier integration.
- Cancellation cannot reverse a dispatch. Returns need their own future ledger workflow.
- Order contents are immutable in this version; cancel/recreate instead of an unaudited edit.
- Commands carry idempotencyKey and expectedRevision; replay returns the original snapshot.
- Warehouse-row locking is shared with stock/layout writes; SQLite contention returns 409 for explicit retry.

## Evidence

Implemented unit/integration tests cover multi-line and multi-bin fulfillment, exact quantities,
partial batches, cancellation, assignment/revocation, warehouse/CSRF boundaries, history and
document immutability. Threaded tests cover competing orders and duplicate dispatch with both
the same and different request keys. The real-HTTP smoke test chains receipt/putaway/count
through order allocation, pick, pack, dispatch/replay, delivery and ledger reconciliation.

Local SQLite acceptance does not substitute for PostgreSQL/concurrency/load/deployment validation.

Validated on 2026-11-20: all 60 Django tests passed (41 earlier tests plus 19 phase-4
tests, including three concurrency tests). System checks and migration drift checks
passed. The isolated HTTP/CSRF smoke test passed and cleaned up its temporary server
and database. Inventory 0002 and orders 0001 were applied to the local database after
backup; existing business rows were preserved and no test orders were inserted.
The restarted local server returned HTTP 200 for the home page and HTTP 403 for
unauthenticated order/task APIs.
