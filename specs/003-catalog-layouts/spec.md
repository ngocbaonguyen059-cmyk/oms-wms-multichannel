# Phase 2: Catalog and shared warehouse layouts

Scope: organization units/SKUs, administrator-created warehouses, warehouse bin registry, server draft/publish/restore, immutable revision snapshots, optimistic concurrency, warehouse roles.

Assumptions: organization-wide catalogs; only superusers create warehouses; managers create catalog records and edit/publish layouts; operators/viewers see published plans. One shared draft per warehouse. Guest/demo data is not migrated automatically. Zone/aisle labels are manual and bins reference stable published rack IDs. Inventory transactions are out of scope.

Acceptance: unauthorized writes fail; cross-warehouse reads fail; stale revision never overwrites; draft does not change published plan; restoring creates a new revision; rack movement preserves bin ID/status; removing an occupied registered position blocks publish; JSON import and canvas use identical geometry checks; history records actor/time/action.


Validation (2026-11-19): 21 Django tests pass (including two simultaneous writers, tenant/role restrictions, CSRF, stale account, draft/publish/restore and exported L/U/feet fixtures); 76 existing Node tests pass. Python checks report no pending migrations. Main page, editor entry, server adapter/catalog JS and session endpoint return HTTP 200 on port 8000. Earlier browser checks verified login, unit creation and SKU form. Full editor/publish mouse-based smoke check remains unverified because the available Chrome window was minimized and the authenticated in-app browser was not available to the current toolset.
