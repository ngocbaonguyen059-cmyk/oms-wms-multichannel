"""Automated Safety Stock, Reorder Point (ROP), Target Stock, and Projected ATP recommendations.

The system computes suggested stock policies from actual warehouse order velocity,
outbound dispatches, and current inventory position so managers review and decide
rather than calculating parameters manually.
"""
from datetime import timedelta
import math

from django.db.models import Sum
from django.db.models.functions import TruncDate
from django.utils import timezone

from catalog.models import SKU
from . import services as stock
from . import slotting
from .models import Balance, LedgerEntry, ReceiptLine, StockPolicy

DEFAULT_LEAD_TIME_DAYS = 5
REVIEW_CYCLE_DAYS = 7
LOOKBACK_DAYS = 30
SERVICE_Z = {
    90: 1.28,
    95: 1.65,
    99: 2.33,
}
ABC_SERVICE_LEVEL = {
    'A': 99,
    'B': 95,
    'C': 90,
}


def _abc_class_map(warehouse, demand_map=None):
    """Map sku_id -> 'A'|'B'|'C' using 90d dispatches, falling back to recent order velocity."""
    abc_result = slotting.classify_abc(warehouse, lookback_days=90)
    if float(abc_result.get('totalOutboundQty') or 0) > 0:
        return {item['skuId']: item['abcClass'] for item in abc_result['items']}

    if demand_map is None:
        demand_map = _demand_stats(warehouse)
    totals = {sku_pk: info['totalDemand'] for sku_pk, info in demand_map.items() if info['totalDemand'] > 0}
    grand_total = sum(totals.values())
    if grand_total <= 0:
        return {}

    ranked = sorted(totals.items(), key=lambda pair: (-pair[1], pair[0]))
    cumulative = 0.0
    classes = {}
    for index, (sku_pk, qty) in enumerate(ranked):
        prev_pct = (cumulative / grand_total) * 100.0
        cumulative += qty
        if index == 0 or prev_pct < 80.0:
            classes[sku_pk] = 'A'
        elif prev_pct < 95.0:
            classes[sku_pk] = 'B'
        else:
            classes[sku_pk] = 'C'
    return classes


def _demand_stats(warehouse, sku_ids=None, lookback_days=LOOKBACK_DAYS):
    from orders.models import OrderLine

    now = timezone.now()
    since = now - timedelta(days=lookback_days)

    ol_qs = OrderLine.objects.filter(
        order__warehouse=warehouse,
        order__cancelled=False,
        order__created_at__gte=since,
    )
    led_qs = LedgerEntry.objects.filter(
        transaction__warehouse=warehouse,
        transaction__kind='order_dispatch',
        transaction__created_at__gte=since,
        on_hand_delta__lt=0,
    )
    if sku_ids is not None:
        ol_qs = ol_qs.filter(sku_id__in=sku_ids)
        led_qs = led_qs.filter(balance__sku_id__in=sku_ids)

    daily_order_rows = (
        ol_qs.annotate(day=TruncDate('order__created_at'))
        .values('sku_id', 'day')
        .annotate(qty=Sum('quantity'))
    )
    daily_dispatch_rows = (
        led_qs.annotate(day=TruncDate('transaction__created_at'))
        .values('balance__sku_id', 'day')
        .annotate(qty=Sum('on_hand_delta'))
    )

    by_sku = {}
    for row in daily_order_rows:
        entry = by_sku.setdefault(row['sku_id'], {'days': {}, 'earliest': row['day']})
        qty = int(row['qty'] or 0)
        entry['days'][row['day']] = max(entry['days'].get(row['day'], 0), qty)
        if row['day'] and (entry['earliest'] is None or row['day'] < entry['earliest']):
            entry['earliest'] = row['day']

    for row in daily_dispatch_rows:
        sku_pk = row['balance__sku_id']
        entry = by_sku.setdefault(sku_pk, {'days': {}, 'earliest': row['day']})
        qty = abs(int(row['qty'] or 0))
        entry['days'][row['day']] = max(entry['days'].get(row['day'], 0), qty)
        if row['day'] and (entry['earliest'] is None or row['day'] < entry['earliest']):
            entry['earliest'] = row['day']

    today = now.date()
    result = {}
    for sku_pk, info in by_sku.items():
        day_values = [v / stock.SCALE for v in info['days'].values() if v > 0]
        total = sum(day_values)
        earliest = info['earliest'] or today
        span_days = max(1, min(lookback_days, (today - earliest).days + 1))
        avg_daily = total / span_days
        if len(day_values) >= 3:
            padded = day_values + [0.0] * max(0, span_days - len(day_values))
            mean = sum(padded) / len(padded)
            variance = sum((x - mean) ** 2 for x in padded) / max(1, len(padded) - 1)
            sigma = max(math.sqrt(variance), 0.25 * avg_daily)
        else:
            sigma = 0.35 * avg_daily
        result[sku_pk] = {
            'totalDemand': total,
            'avgDaily': avg_daily,
            'sigmaDaily': sigma,
            'activeDays': len(day_values),
            'spanDays': span_days,
        }
    return result


def compute_recommendation(
    *,
    sellable_on_hand_u,
    raw_available_u,
    inventory_position_u,
    policy=None,
    demand_info=None,
    lead_time_override=None,
    service_level=95,
    abc_class='C',
):
    """Compute recommended Safety Stock, ROP, Target Stock, and Projected ATP for one SKU."""
    tier = abc_class if abc_class in ABC_SERVICE_LEVEL else 'C'
    if str(service_level).lower() == 'abc':
        sl = ABC_SERVICE_LEVEL[tier]
        sl_mode = 'abc'
    else:
        try:
            parsed_sl = int(service_level)
        except (TypeError, ValueError):
            parsed_sl = 95
        sl = parsed_sl if parsed_sl in SERVICE_Z else 95
        sl_mode = 'fixed'
    z = SERVICE_Z[sl]

    if lead_time_override is not None:
        lead_time = max(1, int(lead_time_override))
    elif policy and policy.lead_time_days > 0:
        lead_time = int(policy.lead_time_days)
    else:
        lead_time = DEFAULT_LEAD_TIME_DAYS

    sellable_qty = sellable_on_hand_u / stock.SCALE
    if demand_info and demand_info['avgDaily'] > 0:
        avg_daily = demand_info['avgDaily']
        sigma_daily = demand_info['sigmaDaily']
        basis = 'order_history'
    elif sellable_qty > 0:
        avg_daily = max(1.0, round(sellable_qty * 0.02, 2))
        sigma_daily = 0.30 * avg_daily
        basis = 'stock_baseline'
    else:
        avg_daily = 0.0
        sigma_daily = 0.0
        basis = 'no_data'

    if avg_daily > 0:
        rec_safety_qty = max(1, math.ceil(z * sigma_daily * math.sqrt(lead_time)))
        rec_rop_qty = max(rec_safety_qty + 1, math.ceil(avg_daily * lead_time + rec_safety_qty))
        rec_target_qty = max(rec_rop_qty + 1, math.ceil(rec_rop_qty + avg_daily * REVIEW_CYCLE_DAYS))
    else:
        rec_safety_qty = 0
        rec_rop_qty = 0
        rec_target_qty = 0

    rec_safety_u = rec_safety_qty * stock.SCALE
    rec_rop_u = rec_rop_qty * stock.SCALE
    rec_target_u = rec_target_qty * stock.SCALE

    projected_atp_u = max(0, raw_available_u - rec_safety_u)
    would_alert = bool(rec_rop_u > 0 and inventory_position_u <= rec_rop_u)
    rec_order_qty_u = max(0, rec_target_u - inventory_position_u) if would_alert else 0

    cur_safety_u = policy.safety_stock if policy else 0
    cur_rop_u = policy.reorder_point if policy else 0
    cur_target_u = policy.target_stock if policy else 0
    cur_lead = policy.lead_time_days if policy else 0

    policy_configured = bool(policy and (cur_safety_u > 0 or cur_rop_u > 0 or cur_target_u > 0))
    policy_aligned = bool(
        policy_configured
        and cur_safety_u == rec_safety_u
        and cur_rop_u == rec_rop_u
        and cur_target_u == rec_target_u
        and cur_lead == lead_time
    )
    policy_differs = bool(rec_rop_u > 0 and not policy_aligned)

    avg_daily_u = int(round(avg_daily * stock.SCALE))
    return {
        'avgDailyDemand': stock.quantity(avg_daily_u),
        'abcClass': tier,
        'leadTimeDays': lead_time,
        'serviceLevel': sl,
        'serviceLevelMode': sl_mode,
        'zFactor': z,
        'reviewCycleDays': REVIEW_CYCLE_DAYS,
        'safetyStock': stock.quantity(rec_safety_u),
        'reorderPoint': stock.quantity(rec_rop_u),
        'targetStock': stock.quantity(rec_target_u),
        'projectedAtp': stock.quantity(projected_atp_u),
        'recommendedOrderQty': stock.quantity(rec_order_qty_u),
        'wouldAlert': would_alert,
        'policyConfigured': policy_configured,
        'policyApplied': policy_aligned,
        'policyDiffers': policy_differs,
        'basis': basis,
        '_units': {
            'safety': rec_safety_u,
            'reorder': rec_rop_u,
            'target': rec_target_u,
            'leadTimeDays': lead_time,
        },
    }


def recommendations_for_warehouse(warehouse, *, sku_id=None, lead_time_override=None, service_level=95):
    """Build stock-policy recommendations across org SKUs for a warehouse (for Policy Decision modal & batch apply)."""
    from orders.models import Allocation, OrderLine

    skus_qs = SKU.objects.filter(organization=warehouse.organization).select_related('unit').order_by('code')
    if sku_id is not None:
        stock.sku_for(warehouse, sku_id)
        skus_qs = skus_qs.filter(pk=sku_id)
    skus = list(skus_qs)
    sku_ids = [s.pk for s in skus]
    if not sku_ids:
        return []

    balances = Balance.objects.filter(location__warehouse=warehouse, sku_id__in=sku_ids).select_related('location__bin')
    policies = {
        p.sku_id: p
        for p in StockPolicy.objects.filter(warehouse=warehouse, sku_id__in=sku_ids)
    }
    draft_inbound_by_sku = {
        row['sku_id']: int(row['qty'] or 0)
        for row in ReceiptLine.objects.filter(
            receipt__warehouse=warehouse, receipt__status='draft', sku_id__in=sku_ids,
        ).values('sku_id').annotate(qty=Sum('quantity'))
    }
    ordered_by_sku = {
        row['sku_id']: int(row['qty'] or 0)
        for row in OrderLine.objects.filter(
            order__warehouse=warehouse, order__cancelled=False, sku_id__in=sku_ids,
        ).values('sku_id').annotate(qty=Sum('quantity'))
    }
    allocated_by_sku = {
        row['line__sku_id']: int(row['qty'] or 0)
        for row in Allocation.objects.filter(
            line__order__warehouse=warehouse, line__order__cancelled=False, line__sku_id__in=sku_ids,
        ).exclude(shipment__status='cancelled').values('line__sku_id').annotate(qty=Sum('reservation__quantity'))
    }

    bal_totals = {}
    for row in balances:
        entry = bal_totals.setdefault(row.sku_id, {
            'onHand': 0, 'reserved': 0, 'sellable': 0, 'eligReserved': 0, 'rawAvailable': 0, 'receiving': 0,
        })
        entry['onHand'] += row.on_hand
        entry['reserved'] += row.reserved
        if stock.eligible(row.location):
            entry['sellable'] += row.on_hand
            entry['eligReserved'] += row.reserved
            entry['rawAvailable'] += row.on_hand - row.reserved
        if row.location.kind == 'receiving':
            entry['receiving'] += row.on_hand

    demand_map = _demand_stats(warehouse, sku_ids=sku_ids)
    abc_map = _abc_class_map(warehouse, demand_map=demand_map)
    items = []
    for sku in skus:
        bal = bal_totals.get(sku.pk, {
            'onHand': 0, 'reserved': 0, 'sellable': 0, 'eligReserved': 0, 'rawAvailable': 0, 'receiving': 0,
        })
        policy = policies.get(sku.pk)
        inbound_u = bal['receiving'] + draft_inbound_by_sku.get(sku.pk, 0)
        backorder_u = max(0, ordered_by_sku.get(sku.pk, 0) - allocated_by_sku.get(sku.pk, 0))
        ip_u = bal['sellable'] + inbound_u - bal['eligReserved'] - backorder_u
        cur_safety_u = policy.safety_stock if policy else 0
        cur_atp_u = max(0, bal['rawAvailable'] - cur_safety_u)
        rec = compute_recommendation(
            sellable_on_hand_u=bal['sellable'],
            raw_available_u=bal['rawAvailable'],
            inventory_position_u=ip_u,
            policy=policy,
            demand_info=demand_map.get(sku.pk),
            lead_time_override=lead_time_override,
            service_level=service_level,
            abc_class=abc_map.get(sku.pk, 'C'),
        )
        items.append({
            'skuId': sku.pk,
            'skuCode': sku.code,
            'skuName': sku.name,
            'unit': sku.unit.code,
            'onHand': stock.quantity(bal['onHand']),
            'reserved': stock.quantity(bal['reserved']),
            'currentAtp': stock.quantity(cur_atp_u),
            'inventoryPosition': stock.quantity(ip_u),
            'currentPolicy': {
                'safetyStock': stock.quantity(policy.safety_stock) if policy else stock.quantity(0),
                'reorderPoint': stock.quantity(policy.reorder_point) if policy else stock.quantity(0),
                'targetStock': stock.quantity(policy.target_stock) if policy else stock.quantity(0),
                'leadTimeDays': policy.lead_time_days if policy else 0,
                'configured': rec['policyConfigured'],
            },
            'recommendation': {k: v for k, v in rec.items() if k != '_units'},
            '_units': rec['_units'],
        })
    return items
