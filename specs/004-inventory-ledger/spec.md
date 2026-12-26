# Phase 3 — Receiving and inventory ledger

## Scope

Backend only. Documented receipts, receiving/putaway, within-warehouse transfers,
count reconciliation with expected revision, reasoned adjustments, reservations
and pending pick-task references, bin protection, per-bin history and SKU totals.
Keep existing dashboard/editor source unchanged.

## Invariants

1. On-hand >= reserved >= 0, quantities exact to six decimal places.
2. A stock command changes cached balances and append-only ledger atomically.
3. Repeating one request key with the same payload cannot post stock twice.
4. Warehouse transfers net to zero for the SKU; receiving/transit count in warehouse stock.
5. Available-to-issue excludes held stock and ineligible locations.
6. Counts reject stale balance revisions, including intervening holds.
7. Bin archive rejects on-hand stock, active holds or pending pick tasks. All historical IDs remain.
8. Every API enforces active membership, warehouse and organization boundaries.
9. Reconciliation detects disagreement among balances, ledger totals and active reservations.

## Decisions

- Integer millionths of the SKU base unit work consistently in SQLite and PostgreSQL.
- Serialize mutations using the warehouse row; SQLite lock contention returns 409 for explicit retry.
- A receipt is a prepared document posted once; correction is a new reasoned adjustment.
- Manager-only adjustment/count/location setup/bin lifecycle. Operators handle receipt/transfer/hold/release.
- Reservations reference an order code; OMS orders and actual picking/dispatch are a later phase.
- Archive replaces physical deletion. Codes and ledger references are never recycled.
- No lots/serials, expiry, multi-unit conversion, inter-warehouse dispatch or valuation in this phase.

## Acceptance evidence

Tests cover receipt replay, multi-line rollback, decimal precision, putaway and
transit totals, bin ledger reconstruction, reservation/release, stale counts,
insufficient stock, blocked bins, stock/task deletion guards, immutable history,
role/tenant/CSRF boundaries, concurrent transfers and concurrent reservations.
An isolated real-HTTP smoke test exercises the end-to-end flow with cookies/CSRF.

Validated locally: all 41 Django tests passed, including 20 inventory tests and
21 existing access/layout tests. The isolated HTTP smoke test passed the
receipt → putaway → reserve → count → reconciliation flow. Additive migrations
were applied after a SQLite backup; no real stock was seeded. On 2026-11-20 the
local server was started and verified: home page HTTP 200; inventory summary
without a session HTTP 403. PostgreSQL/multi-host production validation remains
outside this local acceptance.
