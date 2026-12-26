# Feature specification: OMS-WMS manager interface

Created: 2026-11-06 · Status: implemented interface foundation

## Scope

A visual browser workspace for a manager at a medium logistics enterprise.
Prioritize a useful interface and demonstrable local workflows. Preserve the
existing Spec Kit scaffolding. Shared business services and MarkItDown integration
are later phases.

## User stories and acceptance scenarios

### P1 — Understand today's operations

A manager sees an overview of the order book, inventory, shipments, capacity,
activity and exceptions, then drills into the underlying records.

- Selecting a warehouse scopes the overview and record lists.
- Counts and values reflect persisted demo records.
- The Order activity period control sits inside the Order activity chart on Overview and Reports → Fulfillment performance. It changes only that chart's creation-date buckets and order count; the displayed date span identifies the historical period. It is absent from operational lists and other report views.
- Attention cards open the relevant filtered list.

### P1 — Manage the order journey

A manager creates an order, reserves available units, and moves it through
confirmation, processing, ready-to-ship, dispatch and delivery.

- Invalid or excessive quantities do not change stock.
- Dispatch consumes stock once and creates a linked shipment.
- Delivery updates the linked shipment.
- Customer and destination text render safely.

### P2 — Inspect inventory and warehouse space

- Inventory can be searched and filtered by stock condition and warehouse.
- Product details expose on-hand, available and reserved quantities.
- Stock adjustments require a reason and cannot reduce stock below reservations.
- Each warehouse has its own saved floor layout. A Layout editor button below the map opens the selected warehouse and floor. Saved edits automatically update that map in the same browser, including other open tabs. The map uses the editor's renderer and exposes element details and design capacities. Returning from the editor preserves warehouse and floor selection.
- Individual position records follow Zone → Aisle → Rack → Level → Position, independently of drawing coordinates. Stable IDs preserve stock through rack movement, rotation and renaming. Removed positions are retained as inactive records.
- Managers select a rack level and click individual bins to edit one SKU, unit quantity, received date, notes and Empty / Partial / Full / Reserved / Blocked status. A larger rack grid supports small cells. Concurrent edits to the same bin require reloading the saved version.
- Zone, map-level, status and address/SKU filters apply to the bin map. Zone statistics count all rack levels and distinguish empty-bin percentage from completely-empty-rack percentage, including reserved/blocked positions in the denominator.
- Capacities, floor layouts, work queues and activity are clearly demo content.

### P2 — Track and report

- Shipment lists filter by carrier text, destination, warehouse and status.
- Shipment details link to their associated order.
- Reports present fulfillment, inventory value and carrier summaries.
- CSV exports contain the selected module's filtered records.

## Usability and data requirements

- Responsive desktop, tablet and mobile navigation.
- Keyboard focus, semantic forms, modal focus containment and Escape dismissal.
- Tab-specific search with persistent labels: Search orders, Search products, and Search shipments. No global search or global search shortcut. Search fields keep their normal border on focus.
- Warehouse and order-activity period dropdowns keep their normal borders on focus.
- Local browser persistence with an explicit reset flow.
- No account authentication, external carrier calls or shared database implied.
- No MarkItDown dependency on the interface runtime.

## Verification

Node's built-in test runner validates inventory reservation, dispatch, filtering,
storage recovery, CSV escaping and safe text rendering. Browser checks cover
navigation, creation, order progression, local persistence, stock adjustment,
warehouse zones, shipment details, reporting, search, export and responsive layout.
