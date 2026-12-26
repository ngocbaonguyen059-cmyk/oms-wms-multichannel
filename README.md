# OMS-WMS

The original OMS-WMS operations interface now uses the Django backend for real accounts, warehouse permissions, catalogs, layouts, inventory, orders, picking, shipments and shift snapshots. The previous browser-only interface code remains separate and is not used by the normal launcher.

## Start the app on Windows

Double-click **Launch OMS-WMS.vbs**. It starts the backend and the existing Node web server in the background, then opens the original OMS-WMS interface at [http://127.0.0.1:5173](http://127.0.0.1:5173). It reuses the repository's existing `.venv`; it does not install Python or recreate the environment.

On a first-time setup with no administrator account, double-click **Launch Backend.cmd** once and follow its prompt to create the administrator. Close that window only when you want to stop the backend. Launch **Launch OMS-WMS.vbs** afterward to use the old interface. The dashboard, Warehouse Studio editor, staff app and Django admin share the same browser session through the local web server.

The local launcher prepares database migrations and the initial warehouse directory when it starts a stopped backend. The development database is `backend/db.sqlite3`. This local setup is for development and pilot preparation, not production deployment. Warehouse operators use the separate scanner app at [http://127.0.0.1:5173/staff/](http://127.0.0.1:5173/staff/); it is not linked from the manager dashboard.

For development, Node.js 20 or newer is required. From this folder, `npm start` starts the web server; start Django separately with **Launch Backend.cmd** if it is not running. Direct Django/admin access remains available at [http://127.0.0.1:8000/admin/](http://127.0.0.1:8000/admin/).

## Connected screens

| Screen | Backend-connected features |
| --- | --- |
| Overview | Live order and inventory totals for manager/read-only warehouse access |
| Orders | Search and filter real orders, create multi-line drafts, allocate stock, cancel eligible orders, and follow picking through packing, dispatch and delivery |
| Inventory | Current bin/staging balances, receipts, transfers, cycle counts, manager adjustments, transaction history, and ledger reconciliation |
| Warehouse | Published live floor map, per-bin stock, floor-layout drafts and versions, SKU/unit/bin catalogs, and manager shift sign-off |
| Shipments | Shipment records generated from allocated orders, carrier references and delivery outcomes |
| Reports & insights | Live order pipeline, stock totals, ledger rows and signed shift snapshots |

Warehouse selectors show only warehouses assigned to the signed-in account. The backend enforces each user’s role and warehouse scope on every request; hiding an action in the interface is not the security boundary.

Operator-only accounts open the separate scanner app and do not see the manager interface. Read-only accounts can view assigned warehouse data; manager-only controls appear only for manager access. Administrators grant or revoke these roles from **Staff & access**.

Opening stock CSV uploads are staged before posting. Managers must compare the file hash, row count and SKU totals against an independent source report. Posting is restricted by the backend to a clean warehouse and creates ledger history. Database backups, restore rehearsals and deployment checks remain operational commands; follow the [Phase 6 pilot runbook](backend/PHASE-6-PILOT.md).

## Backend guides

- [Backend setup, accounts and warehouse permissions](backend/README.md)
- [Inventory and stock-ledger workflows](backend/inventory/README.md)
- [Order fulfillment workflow](backend/orders/README.md)
- [Staff task app and live map](backend/operations/README.md)
- [Phase 6 pilot and recovery runbook](backend/PHASE-6-PILOT.md)
- [Warehouse Studio editor](warehouse-editor/README.md)

## Local demo interface

The original browser demo module and its existing regression tests are retained as development material. Normal app entry and the Windows launcher use server-backed data. Demo browser storage is separate from the Django database and is not automatically copied into a user account. To carry a warehouse design into the backend, use the editor’s JSON export/import draft flow and publish it after review. Inventory and order demo records are not imported.

## Project organization

```text
OMS-WMS/
├── backend/                 Django API, database and phase 1–6 operations
├── src/                      Original visual UI and backend-connected dashboard
├── warehouse-editor/         Warehouse layout editor
├── staff/                    Staff picking task app
├── specs/                    OMS-WMS requirements and implementation notes
├── server.mjs                Local same-origin API proxy and static web server
└── launch.mjs                Hidden local app/backend launcher
```
