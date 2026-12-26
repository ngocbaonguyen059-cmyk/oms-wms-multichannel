# Warehouse Studio

A full-window warehouse layout editor linked to the OMS-WMS Warehouse screen.
Use **Layout editor** directly below the warehouse map to edit that warehouse
and floor. The editor stays in its own full-window view; **Back to [warehouse]**
returns to the same warehouse and floor in OMS-WMS.

Saved changes update the map automatically, including maps already open in other
tabs of the same browser and origin. Both views use the same drawing renderer.

The OMS-WMS map also has individual bin records, stock details, five statuses,
zone statistics and explicit rack-level selection. Stock is edited in OMS-WMS;
this editor configures the drawing. Drawing changes preserve permanent bin IDs.
Reducing rack configuration or removing a rack archives its records; restoring
the original IDs/configuration brings them back. Layout JSON export does not
include stock: use **Export bin data** on the OMS-WMS warehouse page as well.
The map's element details and design capacities come from the saved layout;
live inventory occupancy is not inferred from it.

## Open

Double-click **Launch Warehouse Editor.vbs** in this folder. The launcher uses the
existing Node.js installation and local OMS-WMS static server, opening the editor
directly for Ho Chi Minh without a terminal. To edit another warehouse, use its
Layout editor button in OMS-WMS. Keep the launcher in this folder; use a Windows
shortcut if you want quick access elsewhere.

Alternatively, run `npm start` from the OMS-WMS folder and visit:

http://127.0.0.1:5173/warehouse-editor/index.html

The interface fills the browser window. Use **Full screen** or F11 to hide browser
chrome. Embedded previews may block the browser Fullscreen API; the editor then
shows the F11 fallback. A desktop or laptop is recommended for layout editing.

## Design a warehouse

1. Open **Floor Shape Editor**. Add or remove square cells to sketch the footprint. Enable **Area select** to paint a rectangle in one drag. An occupied cell identifies the rack that must be moved first.
2. Choose **Next: edge dimensions**. Enter each straight boundary segment in metres or feet, including recesses and courtyard edges. Rectangles require one horizontal and one vertical measurement. The square-cell scale must agree within 0.1% across measurements.
3. Review the cell area and total area in m². Click a dimension label to hide it from the final map. **Apply floor shape** saves the geometry and visible labels for this floor. Legacy polygon conversions stay in draft until applied.
4. Place components and configure rack levels/bays/bins. Every element must fit inside the footprint. Racks cannot overlap other racks, solid objects, aisles, docks or staging areas. Zones may contain racks.
5. **Floor grid settings** controls the shape workspace (up to 100 × 100 cells), cell display size, grid visibility, snapping and smart guides. The view grid follows the camera in every direction. **Fit to Floor** frames the footprint. **Reset view** uses the chosen pixel size per cell.
6. Drag a rack to see nearby edge, centre or equal-spacing guides. Valid smart alignment takes precedence over grid snapping. Disable both options for free positioning. Boundary and collision constraints apply in every mode.

In **Configure floor shape**, both steps have their own zoom and pan controls. Scroll over a point to zoom around it, or use **+** and **−**. Choose **Pan** and drag, hold **Space** while dragging, or drag with the middle mouse button. **Fit grid** and **Fit floor** bring the drawing back into view.

Use **Ctrl+Z** to undo a draft edit and **Ctrl+Y** or **Ctrl+Shift+Z** to redo it. Painting several cells in one drag counts as one edit. Zoom and pan keep your edit history intact. **Apply floor shape** saves the draft and **Cancel** discards it.

## Saving and transfer

Edits automatically save after placement, dragging, resizing, undo/redo, or
**Apply changes**. **Save layout** saves explicitly. Guest retains the original
warehouse slots, including existing local drawings. Warehouse Studio reads the
previous standalone Ho Chi Minh draft on first use and keeps its original backup.
Save failures are reported and do not claim the dashboard was updated.
Browser storage is not shared between browsers, origins, or devices. Use both
views at the same address (for example, `http://127.0.0.1:5173`).

If another editor saves a newer layout, the old editor shows **Reload latest**
and cannot overwrite that newer save until it reloads. Export any unsaved work
before reloading if you need to preserve it.

- **Export → Editable layout · JSON** backs up the complete project and all floors.
- **Import** validates a JSON layout and asks before replacing the selected warehouse's layout.
- **Export → Current floor drawing · SVG** creates a standalone vector drawing.
- Starting a new layout replaces this warehouse's active layout in OMS-WMS; export first to keep a copy.
- Undo/redo history lasts for the current page session, up to 80 edits.

Elements have permanent IDs that survive movement, renaming, and JSON transfer.
Location codes are unique within each floor. Bin addresses are generated from
rack code, level, bay, and bin; they are design addresses, not assigned inventory.

## Guest and mock accounts

Select **Guest User** in the top-right corner of the editor or beside the
notification bell on the main OMS-WMS dashboard. **Log in** opens an
existing account. **Sign up** creates one in this browser. Use a made-up password.
The session survives a page reload. To return to Guest, select your display name
and **Log out**. Each account has its own drawing and bin register per warehouse.
The linked OMS-WMS warehouse map follows the active session across tabs.

When signing in with an edited or explicitly saved guest drawing, choose what
to do with the current warehouse. An untouched starter drawing skips this step.
The prompt appears the first time that account has guest work to handle for the
warehouse. Later guest edits stay in Guest when you return to the account.

- **Move** transfers the drawing and its saved bin records into the account.
  Guest receives a fresh starter drawing. An existing edited account layout is
  protected from replacement.
- **Discard** resets the guest drawing and opens the account's warehouse.
  The guest bin register retains its archived stock records.
- **Cancel** keeps you in Guest with your work. Cancelling during sign-up also
  cancels account creation.

### Connecting a real backend

The account form calls `auth-store.js`, which publishes session changes to the
avatar and editor. Implement the same async operations in `auth-service.js` to
use a backend provider. Return a public user containing `id`, `displayName` and
`email`, or `null` for Guest. Reject failed operations with an `AuthError` and
its stable `code`.

| Operations | Contract to preserve |
| --- | --- |
| `getCurrentUser`, `signUp`, `logIn`, `logOut` | Restore and change the session. Honor cancellation and resolve any guest transfer before publishing the new user. |
| `saveLayout`, `loadLayout`, `loadLayouts`, `deleteLayout` | Scope operations to the current owner. Keep warehouse IDs and drawing JSON stable. Check the expected owner and revision on saves. |
| `watchChanges` | Notify open editors about session changes and newer layout revisions. |
| `getWarehouseStorage`, `isWarehouseStorageEvent` | Bridge the existing OMS-WMS map and bin register to the active account. For a remote provider, supply an account-scoped cache and change notifications for those synchronous readers. |

Use the provider's authentication and enforce layout ownership in the backend.
The browser's salted hashes and local session are solely for this prototype.

## Shortcuts

| Action | Shortcut |
| --- | --- |
| Select / Pan | V / H |
| Rotate selection | R |
| Move selection | Arrow keys move one grid cell or 0.1 m in free mode. Shift multiplies the step by ten. |
| Duplicate / delete | Ctrl/Cmd+D / Delete |
| Undo / redo | Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z |
| Save local draft | Ctrl/Cmd+S |
| Cancel placement / deselect | Escape |

## Current boundaries

This planning editor uses local prototype accounts. Live staff feeds, stock
assignment and a shared backend database are future work. Capacity values are configured
design values. Layout checks flag solid-element overlap and elements outside the
building; they do not certify safety, access clearances, or building compliance.
Before future operational use, changes to occupied racks/bins will need protected
layout revisions and inventory reconciliation in the backend.

Each warehouse supports 20 floors and up to 500 drawn elements per floor.
Each measured floor supports up to 100 × 100 square cells, including internal
voids and concave footprints. Panning extends the surrounding reference grid.
Existing polygon outlines are preserved until a manager applies a measured grid.

## Verification

From the OMS-WMS folder:

```powershell
npm test
```

Tests cover identifiers, template geometry, capacity, snapping, rotation,
outline checks, overlaps, JSON validation, undo/redo, mock sessions, guest
transfers, account isolation in the editor and map, and stale or failed saves.

Verified on 2026-11-06: 9 automated tests passed. Browser checks passed for
placing, dragging, resizing, rotating, duplicating and undoing elements; editing
rack settings and bin addresses; adding/switching floors; drawing a custom
outline; preview protection; reload persistence; JSON export/import and SVG
export. The browser reported no application warnings or errors in these checks.

Integration verification: 15 editor/integration tests and 8 OMS-WMS workflow
tests passed. Browser checks confirmed the button opens the correct editor,
cross-tab name/position/size updates without refreshing, undo synchronization,
warehouse isolation, custom floor shapes, floor renaming, and returning to the
same warehouse/floor.
