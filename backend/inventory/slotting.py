"""ABC slotting classification (FR-13), storage segregation rules, optimal put-away bin suggestion (FR-14), and slotting optimization."""
from datetime import timedelta
from decimal import Decimal
import math
import re
from uuid import uuid4

from django.db import transaction
from django.db.models import Count, Sum
from django.utils import timezone

from catalog.models import Bin, Layout, SKU
from identity.errors import IdentityError
from identity.models import AuditEvent
from . import services as stock
from .models import Balance, LedgerEntry, Location, SlottingSchedule

RECOMMENDED_TIER = {
    'A': 'Golden zone (closest to dispatch, levels 1–2)',
    'B': 'Mid-zone racks (balanced access)',
    'C': 'Deep aisles / upper levels',
}

STORAGE_GROUP_LABELS = {
    'general': 'General',
    'electronics': 'Electronics',
    'food_beverage': 'Food & Beverage',
    'home_apparel': 'Home & Apparel',
    'medical_hygiene': 'Medical & Hygiene',
    'chemical': 'Chemicals',
}

# Symmetric storage segregation rules: groups that MUST NEVER share a bin or dedicated zone.
INCOMPATIBLE_GROUPS = {
    'food_beverage': {'electronics', 'chemical', 'medical_hygiene', 'home_apparel', 'general'},
    'chemical': {'food_beverage', 'electronics', 'medical_hygiene', 'home_apparel', 'general'},
    'electronics': {'food_beverage', 'chemical', 'medical_hygiene', 'home_apparel'},
    'medical_hygiene': {'food_beverage', 'chemical', 'electronics', 'home_apparel'},
    'home_apparel': {'food_beverage', 'chemical', 'electronics', 'medical_hygiene'},
    'general': {'food_beverage', 'chemical'},
}

SEGREGATION_RULES_SUMMARY = [
    {
        'group': 'food_beverage',
        'label': 'Food & Beverage',
        'incompatibleWith': ['electronics', 'chemical', 'medical_hygiene', 'home_apparel', 'general'],
        'note': 'Hygienic food/beverage zone only; strictly isolated from electronics, chemicals, medical & non-food items.',
    },
    {
        'group': 'electronics',
        'label': 'Electronics',
        'incompatibleWith': ['food_beverage', 'chemical', 'medical_hygiene', 'home_apparel'],
        'note': 'Dry anti-static zone; never co-stored with food/liquids, chemicals, medical goods or apparel.',
    },
    {
        'group': 'chemical',
        'label': 'Chemicals',
        'incompatibleWith': ['food_beverage', 'electronics', 'medical_hygiene', 'home_apparel', 'general'],
        'note': 'Dedicated hazardous/chemical containment; isolated from all other categories.',
    },
    {
        'group': 'medical_hygiene',
        'label': 'Medical & Hygiene',
        'incompatibleWith': ['food_beverage', 'chemical', 'electronics', 'home_apparel'],
        'note': 'Clean hygiene zone; separated from electronics, chemicals, food and general homewares.',
    },
    {
        'group': 'home_apparel',
        'label': 'Home & Apparel',
        'incompatibleWith': ['food_beverage', 'chemical', 'electronics', 'medical_hygiene'],
        'note': 'Dry homewares & apparel zone; compatible with general dry goods only.',
    },
]


def normalize_storage_group(value):
    key = str(value or 'general').strip().lower()
    return key if key in STORAGE_GROUP_LABELS else 'general'


def storage_group_label(value):
    return STORAGE_GROUP_LABELS.get(normalize_storage_group(value), 'General')


def groups_compatible(group_a, group_b):
    """Return True if two SKU storage groups are allowed to share a storage bin."""
    a = normalize_storage_group(group_a)
    b = normalize_storage_group(group_b)
    if a == b:
        return True
    return b not in INCOMPATIBLE_GROUPS.get(a, set()) and a not in INCOMPATIBLE_GROUPS.get(b, set())


def bin_accepts_sku_group(bin_group, sku_group):
    """Return True if a bin's designated storage group permits storing this SKU group."""
    bg = normalize_storage_group(bin_group)
    sg = normalize_storage_group(sku_group)
    if bg == 'general':
        # Flexible/unassigned zone accepts any group, while bin-level co-storage rules keep incompatible SKUs in separate bins.
        return True
    if bg == 'home_apparel':
        return sg in ('home_apparel', 'general')
    return sg == bg


def _infer_group_from_label(text):
    raw = str(text or '').strip().lower()
    if not raw:
        return None
    if any(k in raw for k in ('food', 'beverage', 'thực phẩm', 'đồ uống', 'cold', 'fresh', 'chilled')):
        return 'food_beverage'
    if any(k in raw for k in ('chemical', 'hazmat', 'hóa chất', 'tẩy rửa')):
        return 'chemical'
    if any(k in raw for k in ('medical', 'hygiene', 'pharma', 'y tế', 'dược')):
        return 'medical_hygiene'
    if any(k in raw for k in ('electronic', 'điện tử', 'tech', 'device', 'linh kiện')):
        return 'electronics'
    if any(k in raw for k in ('home', 'apparel', 'fashion', 'gia dụng', 'thời trang')):
        return 'home_apparel'
    return None


def _layout_rack_groups(warehouse):
    """Infer storage group for each rack element ID from published layout rack & enclosing zone names."""
    layout = Layout.objects.filter(warehouse=warehouse).first()
    published = layout.published if layout else None
    if not isinstance(published, dict):
        return {}
    rack_groups = {}
    for floor in published.get('floors', []):
        items = floor.get('items', [])
        zones = [item for item in items if item.get('type') == 'zone']
        for item in items:
            if item.get('type') != 'rack':
                continue
            group = _infer_group_from_label(item.get('name'))
            if not group:
                cx = item['x'] + item['width'] / 2.0
                cy = item['y'] + item['height'] / 2.0
                for z in zones:
                    if z['x'] <= cx <= z['x'] + z['width'] and z['y'] <= cy <= z['y'] + z['height']:
                        group = _infer_group_from_label(z.get('name'))
                        if group:
                            break
            rack_groups[item['id']] = group or 'general'
    return rack_groups


def bin_storage_groups(warehouse):
    """Map active bin.pk -> effective storage group (explicit Bin.storage_group overrides layout zone inference)."""
    rack_groups = _layout_rack_groups(warehouse)
    result = {}
    for b in Bin.objects.filter(warehouse=warehouse, is_active=True):
        if b.storage_group:
            result[b.pk] = normalize_storage_group(b.storage_group)
        else:
            result[b.pk] = rack_groups.get(b.rack, 'general')
    return result


def check_bin_compatibility(warehouse, target_location, sku, *, bin_groups=None):
    """Raise IdentityError('STORAGE_CONFLICT', 409) if storing sku in target_location violates segregation rules."""
    if not target_location or target_location.kind != 'bin' or not target_location.bin_id:
        return
    sku_group = normalize_storage_group(sku.storage_group)
    if bin_groups is None:
        bin_groups = bin_storage_groups(warehouse)
    bin_group = bin_groups.get(target_location.bin_id, 'general')

    if not bin_accepts_sku_group(bin_group, sku_group):
        raise IdentityError(
            'STORAGE_CONFLICT',
            f'Cannot store {storage_group_label(sku_group)} ({sku.code}) in bin {target_location.code} '
            f'({storage_group_label(bin_group)} zone).',
            409,
        )

    existing = (
        Balance.objects.filter(location=target_location, on_hand__gt=0)
        .exclude(sku_id=sku.pk)
        .select_related('sku')
    )
    for bal in existing:
        other_group = normalize_storage_group(bal.sku.storage_group)
        if not groups_compatible(sku_group, other_group):
            raise IdentityError(
                'STORAGE_CONFLICT',
                f'Cannot co-store {storage_group_label(sku_group)} ({sku.code}) with '
                f'{storage_group_label(other_group)} ({bal.sku.code}) in bin {target_location.code}.',
                409,
            )


def analyze_bin_segregation(bin_obj, bin_group, balances):
    """Analyze zone and co-storage segregation violations inside a single bin."""
    stocked = [b for b in balances if b.on_hand > 0]
    if not stocked:
        return {
            'hasConflict': False,
            'hasMovableConflict': False,
            'issues': [],
            'conflictingSkuIds': set(),
        }

    bg = normalize_storage_group(bin_group)
    conflicting_skus = set()
    movable_conflict = False
    issues = []

    # 1. Zone/bin group mismatch
    wrong_zone_groups = set()
    for b in stocked:
        sg = normalize_storage_group(b.sku.storage_group)
        if not bin_accepts_sku_group(bg, sg):
            conflicting_skus.add(b.sku_id)
            wrong_zone_groups.add(sg)
            if b.on_hand > b.reserved:
                movable_conflict = True
    for sg in sorted(wrong_zone_groups):
        issues.append(f'{storage_group_label(sg)} in {storage_group_label(bg)} zone')

    # 2. Incompatible SKU pairs co-stored inside the same bin
    groups_in_bin = {}
    for b in stocked:
        sg = normalize_storage_group(b.sku.storage_group)
        groups_in_bin.setdefault(sg, []).append(b)
    group_keys = sorted(groups_in_bin.keys())
    for idx, g1 in enumerate(group_keys):
        for g2 in group_keys[idx + 1:]:
            if not groups_compatible(g1, g2):
                issues.append(f'Incompatible mix: {storage_group_label(g1)} + {storage_group_label(g2)}')
                for b in groups_in_bin[g1] + groups_in_bin[g2]:
                    # Only mark as needing relocation if it violates the zone or clashes with another group
                    conflicting_skus.add(b.sku_id)
                    if b.on_hand > b.reserved:
                        movable_conflict = True

    return {
        'hasConflict': bool(issues),
        'hasMovableConflict': movable_conflict,
        'issues': issues,
        'conflictingSkuIds': conflicting_skus,
    }


def _aisle_num(code):
    match = re.search(r'(\d+)', str(code or ''))
    return int(match.group(1)) if match else 1


def _layout_rack_distances(warehouse):
    """Map rack element ID -> shortest distance (metres) to dispatch/staging/receiving anchors."""
    layout = Layout.objects.filter(warehouse=warehouse).first()
    published = layout.published if layout else None
    if not isinstance(published, dict):
        return {}

    distances = {}
    for floor in published.get('floors', []):
        items = floor.get('items', [])
        dispatch_anchors = [
            (item['x'] + item['width'] / 2.0, item['y'] + item['height'] / 2.0)
            for item in items
            if item.get('type') in {'dispatch', 'staging'}
        ]
        anchors = dispatch_anchors or [
            (item['x'] + item['width'] / 2.0, item['y'] + item['height'] / 2.0)
            for item in items
            if item.get('type') == 'receiving'
        ]
        if not anchors:
            anchors = [(0.0, 0.0)]
        for item in items:
            if item.get('type') != 'rack':
                continue
            cx = item['x'] + item['width'] / 2.0
            cy = item['y'] + item['height'] / 2.0
            best = min(math.hypot(cx - ax, cy - ay) for ax, ay in anchors)
            distances[item['id']] = best
    return distances


def _bin_distance(bin_obj, rack_dist):
    if bin_obj.rack in rack_dist:
        base_dist = rack_dist[bin_obj.rack] + (bin_obj.position - 1) * 0.5 + (bin_obj.level - 1) * 0.8
    else:
        off_layout_offset = (max(rack_dist.values()) + 5.0) if rack_dist else 0.0
        base_dist = off_layout_offset + (_aisle_num(bin_obj.aisle) - 1) * 4.0 + (bin_obj.position - 1) * 0.8 + (bin_obj.level - 1) * 1.2
    return max(0.0, base_dist)


def _rack_level_distance(bin_obj, rack_dist):
    if bin_obj.rack in rack_dist:
        return max(0.0, rack_dist[bin_obj.rack] + (bin_obj.level - 1) * 0.8)
    off_layout_offset = (max(rack_dist.values()) + 5.0) if rack_dist else 0.0
    return max(0.0, off_layout_offset + (_aisle_num(bin_obj.aisle) - 1) * 4.0 + (bin_obj.level - 1) * 1.2)


def bin_abc_zones(warehouse, *, bin_groups=None):
    """Assign each active bin an ideal physical ABC zone ('A' closest, 'B' mid, 'C' deepest) within its storage group."""
    bins = list(
        Bin.objects.filter(warehouse=warehouse, is_active=True)
        .order_by('zone', 'aisle', 'rack', 'level', 'position', 'code')
    )
    if not bins:
        return {}, {}
    if bin_groups is None:
        bin_groups = bin_storage_groups(warehouse)
    rack_dist = _layout_rack_distances(warehouse)
    raw = {b.pk: _bin_distance(b, rack_dist) for b in bins}
    zone_dist = {b.pk: _rack_level_distance(b, rack_dist) for b in bins}

    by_group = {}
    for b in bins:
        by_group.setdefault(bin_groups.get(b.pk, 'general'), []).append(b)

    zones = {}
    distances = {b.pk: round(raw[b.pk], 2) for b in bins}
    for group_bins in by_group.values():
        ranked = sorted(group_bins, key=lambda b: (zone_dist[b.pk], raw[b.pk], b.level, b.code))
        n = len(ranked)
        min_d = min(zone_dist[b.pk] for b in ranked)
        max_d = max(zone_dist[b.pk] for b in ranked)
        span_d = max_d - min_d
        for idx, b in enumerate(ranked):
            if n == 1:
                zones[b.pk] = 'A'
            elif n == 2:
                zones[b.pk] = 'A' if idx == 0 else 'C'
            elif span_d > 1e-6:
                norm = (zone_dist[b.pk] - min_d) / span_d
                if norm <= 0.38:
                    zones[b.pk] = 'A'
                elif norm <= 0.68:
                    zones[b.pk] = 'B'
                else:
                    zones[b.pk] = 'C'
            else:
                frac = idx / max(1, n - 1)
                if frac <= 0.36:
                    zones[b.pk] = 'A'
                elif frac <= 0.72:
                    zones[b.pk] = 'B'
                else:
                    zones[b.pk] = 'C'
    return zones, distances


def _attach_slotting_plan(warehouse, items):
    """Enrich ABC items with storage-group segregation checks, concrete recommended target bin, and relocation status."""
    candidates = list(
        Location.objects.filter(
            warehouse=warehouse, kind='bin', is_active=True, bin__is_active=True,
        )
        .exclude(bin__status__in=['blocked', 'reserved'])
        .select_related('bin')
        .order_by('bin__level', 'code')
    )
    bin_groups = bin_storage_groups(warehouse)
    bin_zones, bin_distances = bin_abc_zones(warehouse, bin_groups=bin_groups)
    loc_by_bin = {loc.bin_id: loc for loc in candidates}
    eligible_loc_ids = {loc.pk for loc in candidates}

    balances = list(
        Balance.objects.filter(
            location__warehouse=warehouse,
            location__kind='bin',
            location__is_active=True,
            on_hand__gt=0,
        ).select_related('location__bin', 'sku')
    )
    bal_by_sku = {}
    bal_by_loc = {}
    locked_groups_by_loc = {}   # loc.pk -> set of storage_groups with reserved > 0 (cannot vacate)
    all_groups_by_loc = {}      # loc.pk -> set of storage_groups with on_hand > 0
    free_skus_by_loc = {}       # loc.pk -> set of sku_ids with (on_hand - reserved) > 0
    for bal in balances:
        bal_by_sku.setdefault(bal.sku_id, []).append(bal)
        bal_by_loc.setdefault(bal.location_id, []).append(bal)
        sg = normalize_storage_group(bal.sku.storage_group)
        all_groups_by_loc.setdefault(bal.location_id, set()).add(sg)
        if bal.reserved > 0:
            locked_groups_by_loc.setdefault(bal.location_id, set()).add(sg)
        if bal.on_hand > bal.reserved:
            free_skus_by_loc.setdefault(bal.location_id, set()).add(bal.sku_id)

    bin_seg_by_loc = {
        loc_id: analyze_bin_segregation(
            rows[0].location.bin,
            bin_groups.get(rows[0].location.bin_id, 'general'),
            rows,
        )
        for loc_id, rows in bal_by_loc.items()
    }

    all_ranked = sorted(candidates, key=lambda loc: (bin_distances.get(loc.bin_id, 0.0), loc.bin.level, loc.code))
    claimed_by_class = {}   # loc.pk -> abcClass
    claimed_groups = {}     # loc.pk -> set of storage_groups assigned during this plan
    claim_load = {}         # loc.pk -> count of SKUs assigned

    def loc_compatible_for(loc, sku_group):
        bg = bin_groups.get(loc.bin_id, 'general')
        if not bin_accepts_sku_group(bg, sku_group):
            return False
        for lg in locked_groups_by_loc.get(loc.pk, ()):
            if not groups_compatible(sku_group, lg):
                return False
        for cg in claimed_groups.get(loc.pk, ()):
            if not groups_compatible(sku_group, cg):
                return False
        return True

    def loc_currently_clean_for(loc, sku_group):
        return all(groups_compatible(sku_group, g) for g in all_groups_by_loc.get(loc.pk, ()))

    def pick_target_location(sku_item, sku_bals):
        abc = sku_item['abcClass']
        sku_group = sku_item['storageGroup']
        compat_ranked = [loc for loc in all_ranked if loc_compatible_for(loc, sku_group)]
        if not compat_ranked:
            return None

        # Prefer dedicated zone matching sku_group over generic 'general' bins when dedicated bins exist.
        dedicated = [loc for loc in compat_ranked if bin_groups.get(loc.bin_id, 'general') == sku_group]
        preferred_ranked = dedicated if dedicated else compat_ranked

        tier_locs = {
            'A': [loc for loc in preferred_ranked if bin_zones.get(loc.bin_id) == 'A'],
            'B': [loc for loc in preferred_ranked if bin_zones.get(loc.bin_id) == 'B'],
            'C': list(reversed([loc for loc in preferred_ranked if bin_zones.get(loc.bin_id) == 'C'])),
        }
        fallback_order = {
            'A': preferred_ranked,
            'B': tier_locs['B'] + tier_locs['A'] + tier_locs['C'],
            'C': list(reversed(preferred_ranked)),
        }
        pool = tier_locs[abc] or fallback_order[abc]
        unclaimed = [loc for loc in pool if loc.pk not in claimed_by_class]
        empty_unclaimed = [loc for loc in unclaimed if loc.pk not in all_groups_by_loc]
        best_empty = empty_unclaimed[0] if empty_unclaimed else None
        best_empty_dist = bin_distances.get(best_empty.bin_id, 0.0) if best_empty else None

        # Keep existing bin when SKU already has movable stock cleanly in its exact ABC & storage zone
        # without sharing the bin unnecessarily or missing a strictly closer rack (e.g. newly opened front slots).
        same_zone_current = [
            bal for bal in sku_bals
            if bal.location_id in eligible_loc_ids
            and loc_compatible_for(loc_by_bin[bal.location.bin_id], sku_group)
            and (not dedicated or bin_groups.get(bal.location.bin_id, 'general') == sku_group)
            and bin_zones.get(bal.location.bin_id) == abc
            and (bal.on_hand - bal.reserved) > 0
            and bal.location_id not in claimed_by_class
            and loc_currently_clean_for(loc_by_bin[bal.location.bin_id], sku_group)
            and (best_empty is None or len(free_skus_by_loc.get(bal.location_id, ())) <= 1)
            and (
                abc not in ('A', 'B')
                or best_empty_dist is None
                or bin_distances.get(bal.location.bin_id, 0.0) <= best_empty_dist + 1.8
            )
        ]
        if same_zone_current:
            same_zone_current.sort(key=lambda b: (bin_distances.get(b.location.bin_id, 0.0), -(b.on_hand - b.reserved)))
            chosen = loc_by_bin[same_zone_current[0].location.bin_id]
            claimed_by_class[chosen.pk] = abc
            claimed_groups.setdefault(chosen.pk, set()).add(sku_group)
            claim_load[chosen.pk] = claim_load.get(chosen.pk, 0) + 1
            return chosen

        # Prefer truly empty unclaimed bins first, then clean unclaimed bins, then bins being vacated.
        clean_unclaimed = [loc for loc in unclaimed if loc_currently_clean_for(loc, sku_group)]
        if empty_unclaimed:
            chosen = empty_unclaimed[0]
        elif clean_unclaimed:
            chosen = clean_unclaimed[0]
        elif unclaimed:
            chosen = unclaimed[0]
        else:
            same_class = [loc for loc in pool if claimed_by_class.get(loc.pk) == abc]
            if same_class:
                chosen = min(same_class, key=lambda loc: (claim_load.get(loc.pk, 0), loc.code))
            else:
                any_unclaimed = [loc for loc in fallback_order[abc] if loc.pk not in claimed_by_class]
                if any_unclaimed:
                    chosen = any_unclaimed[0]
                else:
                    chosen = min(fallback_order[abc], key=lambda loc: (claim_load.get(loc.pk, 0), loc.code))

        claimed_by_class[chosen.pk] = abc
        claimed_groups.setdefault(chosen.pk, set()).add(sku_group)
        claim_load[chosen.pk] = claim_load.get(chosen.pk, 0) + 1
        return chosen

    needs_relocation_count = 0
    segregation_conflict_count = 0

    for item in items:
        sku_group = item['storageGroup']
        sku_bals = sorted(bal_by_sku.get(item['skuId'], []), key=lambda b: (-b.on_hand, b.location.code))
        target_loc = pick_target_location(item, sku_bals)

        current_bins = []
        has_seg_conflict = False
        has_movable_seg_conflict = False
        conflict_reasons = []

        for bal in sku_bals:
            b_group = bin_groups.get(bal.location.bin_id, 'general')
            seg = bin_seg_by_loc.get(bal.location_id, {'conflictingSkuIds': set(), 'issues': []})
            in_conflict = bal.sku_id in seg['conflictingSkuIds']
            avail_u = max(0, bal.on_hand - bal.reserved)
            if in_conflict:
                has_seg_conflict = True
                if avail_u > 0:
                    has_movable_seg_conflict = True
                    if not bin_accepts_sku_group(b_group, sku_group):
                        msg = f'{storage_group_label(sku_group)} in {storage_group_label(b_group)} zone'
                    else:
                        msg = f'Incompatible mix in {bal.location.code}'
                    if msg not in conflict_reasons:
                        conflict_reasons.append(msg)

            current_bins.append({
                'binId': bal.location.bin_id,
                'locationId': bal.location_id,
                'binCode': bal.location.code,
                'binZone': bin_zones.get(bal.location.bin_id, 'C'),
                'binStorageGroup': b_group,
                'binStorageGroupLabel': storage_group_label(b_group),
                'segregationConflict': in_conflict,
                'onHand': stock.quantity(bal.on_hand),
                'reserved': stock.quantity(bal.reserved),
                'available': stock.quantity(avail_u),
            })

        movable_u = 0
        locked_reserved_u = 0
        if target_loc:
            for bal in sku_bals:
                if bal.location_id != target_loc.pk:
                    movable_u += max(0, bal.on_hand - bal.reserved)
                    locked_reserved_u += bal.reserved

        primary = sku_bals[0] if sku_bals else None
        needs_reloc = bool(target_loc and movable_u > 0)
        if needs_reloc:
            needs_relocation_count += 1
        if has_movable_seg_conflict:
            segregation_conflict_count += 1

        seg_warning = ''
        if not target_loc and candidates:
            seg_warning = f'No compatible zone ({storage_group_label(sku_group)})'
        elif conflict_reasons:
            seg_warning = conflict_reasons[0]

        item['currentBins'] = current_bins
        item['currentBinCode'] = primary.location.code if primary else ''
        item['currentBinZone'] = bin_zones.get(primary.location.bin_id) if primary else None
        item['currentBinStorageGroup'] = bin_groups.get(primary.location.bin_id, 'general') if primary else None
        item['recommendedBinId'] = target_loc.bin_id if target_loc else None
        item['recommendedLocationId'] = target_loc.pk if target_loc else None
        item['recommendedBinCode'] = target_loc.code if target_loc else ''
        item['recommendedBinZone'] = bin_zones.get(target_loc.bin_id) if target_loc else None
        item['recommendedBinStorageGroup'] = bin_groups.get(target_loc.bin_id, 'general') if target_loc else None
        item['recommendedDistance'] = bin_distances.get(target_loc.bin_id) if target_loc else None
        item['movableQty'] = stock.quantity(movable_u)
        item['lockedReservedQty'] = stock.quantity(locked_reserved_u)
        item['needsRelocation'] = needs_reloc
        item['segregationConflict'] = has_seg_conflict
        item['movableSegregationConflict'] = has_movable_seg_conflict
        item['segregationWarning'] = seg_warning

    return needs_relocation_count, segregation_conflict_count


def classify_abc(warehouse, *, lookback_days=90):
    """Classify organization SKUs into A/B/C velocity tiers with storage-group segregation rules."""
    from orders.models import OrderLine

    since = timezone.now() - timedelta(days=lookback_days)
    outbound_rows = (
        LedgerEntry.objects.filter(
            transaction__warehouse=warehouse,
            transaction__kind='order_dispatch',
            transaction__created_at__gte=since,
            on_hand_delta__lt=0,
        )
        .values('balance__sku_id')
        .annotate(
            issued=Sum('on_hand_delta'),
            dispatches=Count('transaction_id', distinct=True),
        )
    )
    stats = {
        row['balance__sku_id']: {
            'issued': abs(int(row['issued'] or 0)),
            'dispatches': int(row['dispatches'] or 0),
        }
        for row in outbound_rows
    }
    total_issued = sum(item['issued'] for item in stats.values())
    metric_source = 'dispatches' if total_issued > 0 else 'none'

    # When no orders have been dispatched yet, classify using real non-cancelled order velocity
    # so managers immediately get actionable A/B/C slotting recommendations.
    if total_issued == 0:
        order_rows = (
            OrderLine.objects.filter(
                order__warehouse=warehouse,
                order__cancelled=False,
                order__created_at__gte=since,
            )
            .values('sku_id')
            .annotate(
                ordered=Sum('quantity'),
                order_count=Count('order_id', distinct=True),
            )
        )
        stats = {
            row['sku_id']: {
                'issued': int(row['ordered'] or 0),
                'dispatches': int(row['order_count'] or 0),
            }
            for row in order_rows
        }
        total_issued = sum(item['issued'] for item in stats.values())
        if total_issued > 0:
            metric_source = 'orders'

    skus = list(
        SKU.objects.filter(organization=warehouse.organization)
        .select_related('unit')
        .order_by('code')
    )
    ranked = sorted(
        skus,
        key=lambda sku: (
            -stats.get(sku.pk, {}).get('issued', 0),
            -stats.get(sku.pk, {}).get('dispatches', 0),
            sku.code,
        ),
    )

    cumulative = 0
    items = []
    counts = {'A': 0, 'B': 0, 'C': 0}

    for index, sku in enumerate(ranked):
        info = stats.get(sku.pk, {'issued': 0, 'dispatches': 0})
        issued = info['issued']
        share = (issued / total_issued * 100.0) if total_issued else 0.0
        prev_cum_pct = (cumulative / total_issued * 100.0) if total_issued else 100.0
        cumulative += issued
        cum_pct = (cumulative / total_issued * 100.0) if total_issued else 0.0

        if issued == 0 or total_issued == 0:
            abc = 'C'
        elif index == 0 or prev_cum_pct < 80.0:
            abc = 'A'
        elif prev_cum_pct < 95.0:
            abc = 'B'
        else:
            abc = 'C'

        sg = normalize_storage_group(sku.storage_group)
        counts[abc] += 1
        items.append({
            'skuId': sku.pk,
            'skuCode': sku.code,
            'skuName': sku.name,
            'unit': sku.unit.code,
            'storageGroup': sg,
            'storageGroupLabel': storage_group_label(sg),
            'outboundQty': stock.quantity(issued),
            'dispatchCount': info['dispatches'],
            'sharePercent': round(share, 2),
            'cumulativePercent': round(cum_pct, 2),
            'abcClass': abc,
            'recommendedZone': RECOMMENDED_TIER[abc],
            'metricSource': metric_source,
        })

    needs_relocation_count, segregation_conflict_count = _attach_slotting_plan(warehouse, items)

    return {
        'warehouseId': warehouse.pk,
        'lookbackDays': lookback_days,
        'metricSource': metric_source,
        'totalOutboundQty': stock.quantity(total_issued),
        'counts': counts,
        'needsRelocationCount': needs_relocation_count,
        'segregationConflictCount': segregation_conflict_count,
        'segregationRules': SEGREGATION_RULES_SUMMARY,
        'items': items,
    }


def get_slotting_schedule(warehouse):
    sched, _ = SlottingSchedule.objects.get_or_create(warehouse=warehouse)
    return sched


def next_scheduled_run(schedule, now=None):
    now = now or timezone.now()
    local_now = timezone.localtime(now)
    days_ahead = (schedule.day_of_week - local_now.weekday()) % 7
    candidate = local_now.replace(hour=schedule.hour, minute=0, second=0, microsecond=0) + timedelta(days=days_ahead)
    if candidate <= local_now:
        candidate += timedelta(days=7)
    return candidate


def latest_scheduled_slot(schedule, now=None):
    return next_scheduled_run(schedule, now=now) - timedelta(days=7)


def schedule_data(schedule, now=None):
    return {
        'enabled': bool(schedule.enabled),
        'dayOfWeek': int(schedule.day_of_week),
        'hour': int(schedule.hour),
        'lastRunAt': schedule.last_run_at.isoformat() if schedule.last_run_at else None,
        'lastRunMode': schedule.last_run_mode or '',
        'lastOptimizedSkus': int(schedule.last_optimized_skus or 0),
        'nextRunAt': next_scheduled_run(schedule, now=now).isoformat() if schedule.enabled else None,
    }


def is_schedule_due(schedule, now=None):
    if not schedule.enabled:
        return False
    now = now or timezone.now()
    latest_slot = latest_scheduled_slot(schedule, now=now)
    baseline = schedule.last_run_at or schedule.created_at
    return baseline < latest_slot <= now


def run_due_weekly_slotting(warehouse, *, actor=None, now=None):
    """Execute passive weekly ABC slotting if this warehouse's schedule is due."""
    schedule = get_slotting_schedule(warehouse)
    if not is_schedule_due(schedule, now=now):
        return None
    if actor is None:
        from identity.models import Membership, User
        mgr = Membership.objects.filter(warehouse=warehouse, role='manager').select_related('user').first()
        actor = (mgr.user if mgr else None) or User.objects.filter(is_superuser=True).first()
    if actor is None:
        return None
    with transaction.atomic():
        return optimize_slotting(warehouse, actor, mode='scheduled')


def optimize_slotting(warehouse, actor, *, sku_ids=None, lookback_days=90, mode='manual'):
    """Execute real audited stock transfers to relocate unreserved SKU stock into optimal, segregated ABC bins."""
    plan = classify_abc(warehouse, lookback_days=lookback_days)
    requested = set(sku_ids or [])

    bin_groups = bin_storage_groups(warehouse)
    sku_map = {sku.pk: sku for sku in SKU.objects.filter(organization=warehouse.organization)}
    loc_map = {
        loc.pk: loc
        for loc in Location.objects.filter(warehouse=warehouse, kind='bin', is_active=True).select_related('bin')
    }

    pending_moves = []
    for item in plan['items']:
        if requested and item['skuId'] not in requested:
            continue
        if not item['needsRelocation'] or not item['recommendedLocationId']:
            continue
        target_loc_id = item['recommendedLocationId']
        target_code = item['recommendedBinCode']
        for src in item['currentBins']:
            if src['locationId'] == target_loc_id:
                continue
            avail_dec = Decimal(src['available'])
            if avail_dec <= 0:
                continue
            pending_moves.append({
                'item': item,
                'src_loc_id': src['locationId'],
                'target_loc_id': target_loc_id,
                'target_code': target_code,
                'avail_dec': avail_dec,
            })

    transfer_count = 0
    optimized_skus = set()
    moved_units = 0

    def can_transfer_now(move):
        sku = sku_map.get(move['item']['skuId'])
        target_loc = loc_map.get(move['target_loc_id'])
        if not sku or not target_loc:
            return False
        try:
            check_bin_compatibility(warehouse, target_loc, sku, bin_groups=bin_groups)
            return True
        except IdentityError:
            return False

    def exec_move(src_id, dst_id, sku_id, qty_dec, abc_cls, sku_code, dst_code):
        nonlocal transfer_count, moved_units
        stock.transfer(warehouse, actor, {
            'idempotencyKey': f'abc_opt_{uuid4().hex[:24]}',
            'skuId': sku_id,
            'sourceLocationId': src_id,
            'targetLocationId': dst_id,
            'quantity': qty_dec,
            'reason': f'ABC slotting optimization ({mode} · Class {abc_cls} -> {dst_code})',
            'reference': f'ABC-{abc_cls}-{sku_code}'[:200],
        })
        transfer_count += 1
        optimized_skus.add(sku_id)
        moved_units += stock.units(qty_dec)

    # Multi-pass dependency execution: evacuate into already-clean bins first so vacated bins become clean for pass 2+.
    remaining = list(pending_moves)
    max_passes = len(remaining) + 2
    for _ in range(max_passes):
        if not remaining:
            break
        next_remaining = []
        progressed = False
        for move in remaining:
            if can_transfer_now(move):
                item = move['item']
                exec_move(
                    move['src_loc_id'], move['target_loc_id'], item['skuId'],
                    move['avail_dec'], item['abcClass'], item['skuCode'], move['target_code'],
                )
                progressed = True
            else:
                next_remaining.append(move)
        if not progressed and next_remaining:
            # Break any cyclic 2-way bin swap by staging one item temporarily via an active transit/receiving buffer.
            buffer_loc = (
                Location.objects.filter(warehouse=warehouse, kind__in=['transit', 'receiving'], is_active=True)
                .order_by('kind', 'code')
                .first()
            )
            if not buffer_loc:
                break
            head = next_remaining[0]
            item = head['item']
            stock.transfer(warehouse, actor, {
                'idempotencyKey': f'abc_stage_{uuid4().hex[:22]}',
                'skuId': item['skuId'],
                'sourceLocationId': head['src_loc_id'],
                'targetLocationId': buffer_loc.pk,
                'quantity': head['avail_dec'],
                'reason': f'ABC slotting swap buffer ({mode} · {item["skuCode"]})',
                'reference': f'ABC-SWAP-{item["skuCode"]}'[:200],
            })
            head['src_loc_id'] = buffer_loc.pk
            remaining = next_remaining[1:] + [head]
            continue
        remaining = next_remaining

    schedule = get_slotting_schedule(warehouse)
    schedule.last_run_at = timezone.now()
    schedule.last_run_mode = mode if mode in {'manual', 'scheduled'} else 'manual'
    schedule.last_optimized_skus = len(optimized_skus)
    schedule.save(update_fields=['last_run_at', 'last_run_mode', 'last_optimized_skus', 'updated_at'])

    AuditEvent.objects.create(
        actor=actor,
        action='inventory.abc_slotting_optimized',
        target=f'{warehouse.pk}:{mode}:{len(optimized_skus)}',
    )
    updated_plan = classify_abc(warehouse, lookback_days=lookback_days)

    # Stamp Bin.slotted_abc ONLY on bins actively holding unreserved stock after optimization;
    # empty or reserved-only legacy bins stay blank ('') so unslotted cells never mislead managers.
    abc_by_sku = {row['skuId']: row['abcClass'] for row in updated_plan['items']}
    unres_by_bin = {}
    for bal in Balance.objects.filter(
        location__warehouse=warehouse, location__kind='bin', location__is_active=True, on_hand__gt=0,
    ).select_related('location'):
        avail_u = max(0, bal.on_hand - bal.reserved)
        if avail_u <= 0 or not bal.location.bin_id:
            continue
        tier = abc_by_sku.get(bal.sku_id, 'C')
        bucket = unres_by_bin.setdefault(bal.location.bin_id, {'A': 0, 'B': 0, 'C': 0})
        bucket[tier] += avail_u

    to_update = []
    for b in Bin.objects.filter(warehouse=warehouse, is_active=True):
        if b.pk in unres_by_bin:
            totals = unres_by_bin[b.pk]
            next_abc = max(('A', 'B', 'C'), key=lambda t: (totals[t], {'A': 3, 'B': 2, 'C': 1}[t]))
        else:
            next_abc = ''
        if b.slotted_abc != next_abc:
            b.slotted_abc = next_abc
            to_update.append(b)
    if to_update:
        Bin.objects.bulk_update(to_update, ['slotted_abc'])

    return {
        'warehouseId': warehouse.pk,
        'mode': schedule.last_run_mode,
        'optimizedSkuCount': len(optimized_skus),
        'transferCount': transfer_count,
        'movedUnits': stock.quantity(moved_units),
        'schedule': schedule_data(schedule),
        'plan': updated_plan,
    }


def suggest_putaway_bins(warehouse, sku, *, lookback_days=90, limit=5, abc_map=None):
    """Recommend optimal storage bins for put-away enforcing storage-group segregation, ABC class, and travel distance."""
    if abc_map is None:
        abc_map = {row['skuId']: row['abcClass'] for row in classify_abc(warehouse, lookback_days=lookback_days)['items']}
    abc_class = abc_map.get(sku.pk, 'C')
    sku_group = normalize_storage_group(sku.storage_group)

    candidates = list(
        Location.objects.filter(
            warehouse=warehouse, kind='bin', is_active=True, bin__is_active=True,
        )
        .exclude(bin__status__in=['blocked', 'reserved'])
        .select_related('bin')
        .order_by('bin__zone', 'bin__aisle', 'bin__rack', 'bin__level', 'bin__position', 'code')
    )
    if not candidates:
        return {
            'skuId': sku.pk,
            'skuCode': sku.code,
            'storageGroup': sku_group,
            'storageGroupLabel': storage_group_label(sku_group),
            'abcClass': abc_class,
            'segregationWarning': '',
            'items': [],
        }

    bin_groups = bin_storage_groups(warehouse)
    loc_ids = [loc.pk for loc in candidates]
    by_location = {}
    for bal in Balance.objects.filter(location_id__in=loc_ids, on_hand__gt=0).select_related('sku'):
        by_location.setdefault(bal.location_id, []).append(bal)

    compatible_candidates = []
    for loc in candidates:
        bg = bin_groups.get(loc.bin_id, 'general')
        if not bin_accepts_sku_group(bg, sku_group):
            continue
        bals = by_location.get(loc.pk, [])
        if any(not groups_compatible(sku_group, b.sku.storage_group) for b in bals if b.sku_id != sku.pk):
            continue
        compatible_candidates.append(loc)

    if not compatible_candidates:
        return {
            'skuId': sku.pk,
            'skuCode': sku.code,
            'storageGroup': sku_group,
            'storageGroupLabel': storage_group_label(sku_group),
            'abcClass': abc_class,
            'segregationWarning': f'No compatible bin available for {storage_group_label(sku_group)}. Designate a matching bin or zone first.',
            'items': [],
        }

    rack_dist = _layout_rack_distances(warehouse)
    raw_distances = {loc.pk: _bin_distance(loc.bin, rack_dist) for loc in compatible_candidates}

    min_d = min(raw_distances.values())
    max_d = max(raw_distances.values())
    span_d = max(max_d - min_d, 1e-6)
    target_norm = {'A': 0.0, 'B': 0.45, 'C': 0.85}[abc_class]

    scored = []
    for loc in compatible_candidates:
        bin_obj = loc.bin
        bg = bin_groups.get(bin_obj.pk, 'general')
        dist = raw_distances[loc.pk]
        norm_d = (dist - min_d) / span_d if max_d > min_d else 0.0
        bals = by_location.get(loc.pk, [])
        same_sku_qty = sum(b.on_hand for b in bals if b.sku_id == sku.pk)
        other_sku_count = sum(1 for b in bals if b.sku_id != sku.pk)
        is_empty = len(bals) == 0

        # Lower score is better.
        score = abs(norm_d - target_norm) * 10.0
        if bg == sku_group and sku_group != 'general':
            score -= 2.5
        if abc_class == 'A':
            score += (bin_obj.level - 1) * 2.5
        elif abc_class == 'C':
            score -= min(bin_obj.level - 1, 3) * 0.4

        reasons = [f'{storage_group_label(bg)} zone' if bg != 'general' else 'Compatible bin', f'Class {abc_class} slot']
        if same_sku_qty > 0 and other_sku_count == 0:
            score -= 3.5
            reasons.append('consolidates existing SKU stock')
        elif is_empty:
            score -= 2.0
            reasons.append('empty bin')
        else:
            score += 4.0
            reasons.append('shared with compatible SKU')

        if abc_class == 'A' and norm_d <= 0.35:
            reasons.append('shortest travel distance')
        elif abc_class == 'C' and norm_d >= 0.5:
            reasons.append('preserves golden-zone bins for Class A')

        scored.append((score, dist, loc.code, {
            'locationId': loc.pk,
            'binId': bin_obj.pk,
            'binCode': loc.code,
            'zone': bin_obj.zone,
            'aisle': bin_obj.aisle,
            'rack': bin_obj.rack,
            'level': bin_obj.level,
            'position': bin_obj.position,
            'binStorageGroup': bg,
            'binStorageGroupLabel': storage_group_label(bg),
            'abcClass': abc_class,
            'distanceScore': round(dist, 2),
            'sameSkuOnHand': stock.quantity(same_sku_qty),
            'isEmpty': is_empty,
            'reason': ' · '.join(reasons),
        }))

    scored.sort(key=lambda entry: (entry[0], entry[1], entry[2]))
    return {
        'skuId': sku.pk,
        'skuCode': sku.code,
        'storageGroup': sku_group,
        'storageGroupLabel': storage_group_label(sku_group),
        'abcClass': abc_class,
        'segregationWarning': '',
        'items': [entry[3] for entry in scored[:max(1, min(limit, 25))]],
    }
