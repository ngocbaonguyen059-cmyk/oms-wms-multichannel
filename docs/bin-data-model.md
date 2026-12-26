# Warehouse location records

Drawing and operational records are separate. The layout stays compatible with
existing version-1 editor JSON. The register uses one browser-local key per
warehouse, `oms-wms-bin-register-v1:hcm` (or `han`, `dan`). It is not a live staff
feed and does not change the separate sample Inventory/Orders data.

## Relationships

`Zone → Aisle → Rack → Level → Position (bin)`

| Collection | Identity and relationships | Other fields |
| --- | --- | --- |
| zones | id, floorId, optional drawingId | code, name, drawn, active |
| aisles | id, zoneId | code, active |
| racks | id, aisleId, drawingId, floorId | code, revision, active |
| levels | id, rackId | number, active |
| positions | id, levelId | bay, slot, status, sku, quantity, receivedAt, notes, revision, updatedAt, active |

Position IDs are warehouse-namespaced and based on the immutable rack ID plus
level/bay/slot, for example `hcm:r:<rack-uuid>:l:2:b:3:p:1`. The readable address,
such as `ZONE-A/A03/RACK-01/L02-B03-P01`, is derived from its parent records.
Renaming a rack or changing its zone/aisle may change that address; its permanent
ID and stock remain unchanged. Rack codes are unique per floor, so readable
addresses are floor-scoped. Permanent IDs are unique across warehouses/floors.

Coordinates belong to the drawing. `binRectangle` derives a cell's display
rectangle from bay/slot and the rack's current dimensions/rotation; position
records never use pixel coordinates as identity. Rack levels are selected
explicitly, rather than superimposed in a top-down view.

On first creation, a rack is assigned to the smallest zone containing its centre,
with logical aisle `01`, or to Unassigned. This is a starting suggestion.
The manager can change it in the inspector. A logical aisle belongs to one zone
and is separate from the editor's shared walkway shape. Later rack movement does
not infer a new zone. Removing a zone shape retains its logical assignment and
labels the zone as no longer on the drawing.

## Stock and status

Each bin currently supports one manual SKU/quantity/date entry. Quantity means
units and must be a non-negative integer; it is independent of design pallet
capacity. Partial and Full require stock and are explicitly set by the manager,
since units alone cannot determine occupied volume. Positive stock requires SKU.
Empty requires zero quantity and cleared SKU/received date. Reserved/Blocked can
contain stock or be empty; notes hold reservation references or block reasons.
Date entries must be valid calendar dates. Multiple lots, mixed SKUs, stock
movements, reservation quantities, permissions and shared services are later work.

Every new bin starts Empty with no stock, received date or update timestamp.
These are unverified starting records, not imported stock or measured occupancy.
Both color and a text letter/name identify the five statuses on the map/grid.

## Reconciliation and persistence

- Existing drawings migrate on opening Warehouse without changing their data.
- Reads reconcile rack dimensions into stable levels/positions. Moving, resizing,
  rotating or renaming a rack keeps existing bin IDs and stock.
- Reducing bay/slot/level counts, removing racks/floors or replacing a layout
  marks unavailable positions inactive. It retains their data and excludes them
  from live counts. Restoring the same original IDs/configuration reactivates them.
- Duplicated racks receive new element IDs and new Empty bins, never copied stock.
- Per-bin revisions reject stale saves while allowing changes to different bins.
  Read-modify-write saves use the latest register. Dirty form drafts survive
  background map refreshes; reload explicitly discards the draft for that record.
- Invalid storage is surfaced and never silently replaced by a new register.
  Browser quota errors are shown instead of claiming a successful save.
- Export includes the normalized register and archived records. The current UI
  does not import this backup. Keep the layout export too for drawing recovery.
- Browser data clearing removes the register. Other devices/browsers do not share
  it. The current local implementation limits retained positions to 50,000.

## Counts and filters

Map filters combine the selected floor, zone, rack level, bin status and an
address/SKU search. Nonmatching cells are dimmed. The detailed rack grid exposes
larger buttons for matching bins. Statistics explicitly use all levels on the
selected floor; top summary cards additionally respect the zone filter. The zone
table lists every zone on the floor and ignores map level/status/search filters.

Empty-bin % = Empty bins / all active bins, including Reserved and Blocked.
Completely-empty-rack % = racks with only Empty bins / all active racks with bins.
An empty zone's percentage is undefined and shown as a dash, not 100%.

## Validation

`npm test` includes the warehouse editor, integration, bin-store and OMS workflow
tests. The bin-store tests cover hierarchy creation, stable IDs, all statuses,
geometry/rotation, archive/restore, assignment, scoped counts/search, invalid
data, warehouse isolation, stale saves and storage failures.
