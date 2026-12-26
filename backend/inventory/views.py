from functools import wraps

from django.db import IntegrityError, transaction
from django.db.models import Sum
from django.shortcuts import get_object_or_404
from rest_framework import serializers
from rest_framework.decorators import api_view
from rest_framework.response import Response

from catalog.models import Bin, SKU
from catalog.views import database_conflicts
from identity.errors import IdentityError
from identity.models import AuditEvent
from . import replenishment
from . import services as stock
from . import slotting
from .models import Balance, BinEvent, CycleCountProposal, LedgerEntry, Location, Receipt, ReceiptLine, Reservation, StockPolicy, StockTransaction
from .serializers import (AdjustmentInput, BinStateInput, CountInput, LocationInput,
                          ReceiptInput, ReceiveInput, ReleaseInput, ReserveInput, StockPolicyInput, TransferInput)


def write_operation(fn):
    @wraps(fn)
    @database_conflicts
    def wrapped(*args, **kwargs):
        try:
            with transaction.atomic():
                return fn(*args, **kwargs)
        except IntegrityError as exc:
            raise IdentityError('CONFLICT', 'A code, location or request key already exists. Reload and retry with the original request key where applicable.', 409) from exc
    return wrapped


def parsed(serializer, data):
    form=serializer(data=data);form.is_valid(raise_exception=True)
    return form.validated_data


def response(data, status=200):
    result=Response(data,status=status);result['Cache-Control']='no-store'
    return result


def location_data(location):
    return {'id':location.pk,'code':location.code,'kind':location.kind,'binId':location.bin_id,
            'active':location.is_active,'eligible':stock.eligible(location)}


def balance_data(balance):
    available=balance.on_hand-balance.reserved if stock.eligible(balance.location) else 0
    return {'id':balance.pk,'skuId':balance.sku_id,'skuCode':balance.sku.code,'unit':balance.sku.unit.code,
            'location':location_data(balance.location),'onHand':stock.quantity(balance.on_hand),
            'reserved':stock.quantity(balance.reserved),'unreserved':stock.quantity(balance.on_hand-balance.reserved),
            'availableToIssue':stock.quantity(available),'revision':balance.revision}


def transaction_data(entry):
    hold=Reservation.objects.filter(created_transaction=entry).first()
    return {'id':str(entry.pk),'kind':entry.kind,'createdAt':entry.created_at,'actor':entry.actor.display_name,'actorId':entry.actor_id,
            'reason':entry.reason,'reference':entry.reference,'receiptId':str(entry.receipt_id) if entry.receipt_id else None,
            'reservationId':str(hold.pk) if hold else None,
            'reservationIds':[str(pk) for pk in Reservation.objects.filter(created_transaction=entry).values_list('pk',flat=True)],
            'entries':[{'id':row.pk,'locationId':row.balance.location_id,'skuId':row.balance.sku_id,
                'onHandDelta':stock.quantity(row.on_hand_delta),'reservedDelta':stock.quantity(row.reserved_delta),
                'onHandAfter':stock.quantity(row.on_hand_after),'reservedAfter':stock.quantity(row.reserved_after),
                'revision':row.revision} for row in entry.entries.select_related('balance').order_by('id')]}


def receipt_data(receipt):
    return {'id':str(receipt.pk),'code':receipt.code,'supplierReference':receipt.supplier_reference,
            'status':receipt.status,'createdAt':receipt.created_at,'postedAt':receipt.posted_at,'createdById':receipt.created_by_id,
            'lines':[{'skuId':line.sku_id,'quantity':stock.quantity(line.quantity)} for line in receipt.lines.all()]}


@api_view(['GET','POST'])
@write_operation
def locations(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id,write=request.method=='POST',manager=request.method=='POST')
    if request.method=='GET':
        return response({'items':[location_data(loc) for loc in Location.objects.filter(warehouse=warehouse).select_related('bin').order_by('code')]})
    data=parsed(LocationInput,request.data);bin=None
    code=data['code'].upper()
    if len(code)>120:raise IdentityError('INVALID_CODE','Location code is too long.')
    if data['kind']=='bin':
        bin=get_object_or_404(Bin,pk=data.get('binId'),warehouse=warehouse,is_active=True)
    elif 'binId' in data:
        raise IdentityError('INVALID_LOCATION','Receiving and transit locations cannot reference a bin.')
    loc=Location.objects.create(warehouse=warehouse,code=code,kind=data['kind'],bin=bin)
    from identity.models import AuditEvent
    AuditEvent.objects.create(actor=request.user,action='stock.location_created',target=str(loc.pk))
    return response(location_data(loc),201)


@api_view(['GET','POST'])
@write_operation
def receipts(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id,write=request.method=='POST')
    if request.method=='POST':
        return response(receipt_data(stock.create_receipt(warehouse,request.user,parsed(ReceiptInput,request.data))),201)
    paging=parsed(PageInput,request.query_params)
    rows=Receipt.objects.filter(warehouse=warehouse).prefetch_related('lines').order_by('-created_at','id')
    return response({'items':[receipt_data(r) for r in rows[paging['offset']:paging['offset']+paging['limit']]],'offset':paging['offset'],'limit':paging['limit']})


@api_view(['GET'])
def receipt_detail(request, warehouse_id, receipt_id):
    warehouse=stock.scope(request,warehouse_id)
    return response(receipt_data(get_object_or_404(Receipt,warehouse=warehouse,pk=receipt_id)))


@api_view(['GET'])
def transaction_detail(request, warehouse_id, transaction_id):
    warehouse=stock.scope(request,warehouse_id)
    entry=get_object_or_404(StockTransaction.objects.select_related('actor'),warehouse=warehouse,pk=transaction_id)
    return response(transaction_data(entry))


@api_view(['POST'])
@write_operation
def post_receipt(request, warehouse_id, receipt_id):
    warehouse=stock.scope(request,warehouse_id,write=True)
    entry,replayed=stock.receive(warehouse,request.user,receipt_id,parsed(ReceiveInput,request.data))
    return response({**transaction_data(entry),'replayed':replayed},200 if replayed else 201)


@api_view(['POST'])
@write_operation
def command(request, warehouse_id, action):
    warehouse=stock.scope(request,warehouse_id,write=True,manager=action in ('adjustments','counts'))
    serializer, service={'transfers':(TransferInput,stock.transfer),'adjustments':(AdjustmentInput,stock.adjust),
        'counts':(CountInput,lambda w,a,d:stock.adjust(w,a,d,count=True)), 'reservations':(ReserveInput,stock.reserve)}[action]
    entry,replayed=service(warehouse,request.user,parsed(serializer,request.data))
    return response({**transaction_data(entry),'replayed':replayed},200 if replayed else 201)


@api_view(['POST'])
@write_operation
def release(request, warehouse_id, reservation_id):
    warehouse=stock.scope(request,warehouse_id,write=True)
    entry,replayed=stock.release(warehouse,request.user,reservation_id,parsed(ReleaseInput,request.data))
    return response({**transaction_data(entry),'replayed':replayed},200 if replayed else 201)


class PageInput(serializers.Serializer):
    limit=serializers.IntegerField(min_value=1,max_value=200,default=100)
    offset=serializers.IntegerField(min_value=0,max_value=1000000,default=0)
    skuId=serializers.IntegerField(min_value=1,required=False)
    binId=serializers.IntegerField(min_value=1,required=False)
    locationId=serializers.IntegerField(min_value=1,required=False)
    order=serializers.ChoiceField(choices=['asc','desc'],required=False,default='asc')
    kind=serializers.CharField(max_length=32,required=False,allow_blank=True)


def filtered_balances(warehouse, data):
    rows=Balance.objects.filter(location__warehouse=warehouse).select_related('sku__unit','location__bin')
    if 'skuId' in data:
        stock.sku_for(warehouse,data['skuId']);rows=rows.filter(sku_id=data['skuId'])
    if 'binId' in data:
        get_object_or_404(Bin,warehouse=warehouse,pk=data['binId']);rows=rows.filter(location__bin_id=data['binId'])
    if 'locationId' in data:
        get_object_or_404(Location,warehouse=warehouse,pk=data['locationId']);rows=rows.filter(location_id=data['locationId'])
    return rows


@api_view(['GET'])
def balances(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id);data=parsed(PageInput,request.query_params)
    rows=filtered_balances(warehouse,data).order_by('id')
    return response({'items':[balance_data(b) for b in rows[data['offset']:data['offset']+data['limit']]],'offset':data['offset'],'limit':data['limit']})


def warehouse_summary_items(warehouse, sku_id=None):
    from orders.models import Allocation, OrderLine

    balances = Balance.objects.filter(location__warehouse=warehouse).select_related('sku__unit', 'location__bin')
    policies_qs = StockPolicy.objects.filter(warehouse=warehouse).select_related('sku__unit')
    draft_receipts_qs = ReceiptLine.objects.filter(receipt__warehouse=warehouse, receipt__status='draft')
    open_order_lines_qs = OrderLine.objects.filter(order__warehouse=warehouse, order__cancelled=False)
    allocs_qs = Allocation.objects.filter(
        line__order__warehouse=warehouse,
        line__order__cancelled=False,
    ).exclude(shipment__status='cancelled')
    if sku_id is not None:
        stock.sku_for(warehouse, sku_id)
        balances = balances.filter(sku_id=sku_id)
        policies_qs = policies_qs.filter(sku_id=sku_id)
        draft_receipts_qs = draft_receipts_qs.filter(sku_id=sku_id)
        open_order_lines_qs = open_order_lines_qs.filter(sku_id=sku_id)
        allocs_qs = allocs_qs.filter(line__sku_id=sku_id)
    policies = {row.sku_id: row for row in policies_qs}
    draft_inbound_by_sku = {
        row['sku_id']: int(row['qty'] or 0)
        for row in draft_receipts_qs.values('sku_id').annotate(qty=Sum('quantity'))
    }
    ordered_by_sku = {
        row['sku_id']: int(row['qty'] or 0)
        for row in open_order_lines_qs.values('sku_id').annotate(qty=Sum('quantity'))
    }
    allocated_by_sku = {
        row['line__sku_id']: int(row['qty'] or 0)
        for row in allocs_qs.values('line__sku_id').annotate(qty=Sum('reservation__quantity'))
    }
    backorder_by_sku = {
        sku_pk: max(0, ordered_qty - allocated_by_sku.get(sku_pk, 0))
        for sku_pk, ordered_qty in ordered_by_sku.items()
    }
    totals = {}
    for row in balances:
        total = totals.setdefault(row.sku_id, {
            'skuId': row.sku_id, 'skuCode': row.sku.code, 'skuName': row.sku.name, 'unit': row.sku.unit.code,
            'onHand': 0, 'reserved': 0, 'sellableOnHand': 0, 'eligibleReserved': 0, 'rawAvailable': 0,
            'byKind': {'bin': 0, 'receiving': 0, 'transit': 0},
        })
        total['onHand'] += row.on_hand
        total['reserved'] += row.reserved
        if stock.eligible(row.location):
            total['sellableOnHand'] += row.on_hand
            total['eligibleReserved'] += row.reserved
            total['rawAvailable'] += row.on_hand - row.reserved
        total['byKind'][row.location.kind] += row.on_hand
    for sku_pk, policy in policies.items():
        if sku_pk not in totals and (policy.safety_stock or policy.reorder_point or policy.target_stock):
            totals[sku_pk] = {
                'skuId': sku_pk, 'skuCode': policy.sku.code, 'skuName': policy.sku.name, 'unit': policy.sku.unit.code,
                'onHand': 0, 'reserved': 0, 'sellableOnHand': 0, 'eligibleReserved': 0, 'rawAvailable': 0,
                'byKind': {'bin': 0, 'receiving': 0, 'transit': 0},
            }
    demand_map = replenishment._demand_stats(warehouse, sku_ids=list(totals.keys())) if totals else {}
    abc_map = replenishment._abc_class_map(warehouse, demand_map=demand_map) if totals else {}
    for sku_pk, total in totals.items():
        policy = policies.get(sku_pk)
        safety = policy.safety_stock if policy else 0
        reorder = policy.reorder_point if policy else 0
        target = policy.target_stock if policy else 0
        net_available = total['rawAvailable'] - safety
        atp = max(0, net_available)
        inbound_confirmed = total['byKind']['receiving'] + draft_inbound_by_sku.get(sku_pk, 0)
        backorder_qty = backorder_by_sku.get(sku_pk, 0)
        # Slide 8 / Topic 6.3: IP = Sellable On-hand + Confirmed Inbound - Committed - Backorder
        inventory_position = total['sellableOnHand'] + inbound_confirmed - total['eligibleReserved'] - backorder_qty
        rec = replenishment.compute_recommendation(
            sellable_on_hand_u=total['sellableOnHand'],
            raw_available_u=total['rawAvailable'],
            inventory_position_u=inventory_position,
            policy=policy,
            demand_info=demand_map.get(sku_pk),
            abc_class=abc_map.get(sku_pk, 'C'),
        )
        below_reorder = bool(reorder > 0 and atp <= reorder)
        ip_below_reorder = bool(reorder > 0 and inventory_position <= reorder)
        desired = target if target > 0 else (reorder + safety if reorder > 0 else 0)
        suggested = max(0, desired - net_available) if below_reorder and desired > 0 else 0
        ip_suggested = max(0, desired - inventory_position) if ip_below_reorder and desired > 0 else 0
        total['unreserved'] = stock.quantity(total['onHand'] - total['reserved'])
        total['onHand'] = stock.quantity(total['onHand'])
        total['reserved'] = stock.quantity(total['reserved'])
        total['availableToIssue'] = stock.quantity(atp)
        total['inboundConfirmed'] = stock.quantity(inbound_confirmed)
        total['backorderQty'] = stock.quantity(backorder_qty)
        total['inventoryPosition'] = stock.quantity(inventory_position)
        total['safetyStock'] = stock.quantity(safety)
        total['reorderPoint'] = stock.quantity(reorder)
        total['targetStock'] = stock.quantity(target)
        total['leadTimeDays'] = policy.lead_time_days if policy else 0
        total['belowReorder'] = below_reorder
        total['suggestedOrderQty'] = stock.quantity(suggested)
        total['ipBelowReorder'] = ip_below_reorder
        total['ipSuggestedOrderQty'] = stock.quantity(ip_suggested)
        total['recommendation'] = {k: v for k, v in rec.items() if k != '_units'}
        total['byKind'] = {k: stock.quantity(v) for k, v in total['byKind'].items()}
        del total['rawAvailable']
        del total['sellableOnHand']
        del total['eligibleReserved']
    return sorted(totals.values(), key=lambda item: item['skuCode'])


@api_view(['GET'])
def summary(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id);data=parsed(PageInput,request.query_params)
    if 'binId' in data or 'locationId' in data:
        raise IdentityError('WAREHOUSE_TOTAL','Use balances for a location filter. Summary always totals the entire warehouse.')
    items=warehouse_summary_items(warehouse, data.get('skuId'))
    return response({'warehouseId':warehouse.pk,'items':items})


def policy_data(policy):
    return {
        'id': policy.pk, 'skuId': policy.sku_id, 'skuCode': policy.sku.code,
        'skuName': policy.sku.name, 'unit': policy.sku.unit.code,
        'safetyStock': stock.quantity(policy.safety_stock),
        'reorderPoint': stock.quantity(policy.reorder_point),
        'targetStock': stock.quantity(policy.target_stock),
        'leadTimeDays': policy.lead_time_days,
        'updatedAt': policy.updated_at,
    }


@api_view(['GET', 'PUT'])
@write_operation
def policies(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'PUT', manager=request.method == 'PUT')
    if request.method == 'GET':
        rows = StockPolicy.objects.filter(warehouse=warehouse).select_related('sku__unit').order_by('sku__code')
        return response({'items': [policy_data(row) for row in rows]})
    data = parsed(StockPolicyInput, request.data)
    sku = stock.sku_for(warehouse, data['skuId'])
    policy, _ = StockPolicy.objects.update_or_create(
        warehouse=warehouse, sku=sku,
        defaults={
            'safety_stock': stock.units(data['safetyStock']),
            'reorder_point': stock.units(data['reorderPoint']),
            'target_stock': stock.units(data['targetStock']),
            'lead_time_days': data['leadTimeDays'],
            'updated_by': request.user,
        },
    )
    AuditEvent.objects.create(actor=request.user, action='inventory.policy_updated', target=f'{warehouse.pk}:{sku.code}')
    return response(policy_data(policy))


class ServiceLevelField(serializers.Field):
    def to_internal_value(self, data):
        raw = str(data).strip().lower()
        if raw == 'abc':
            return 'abc'
        if raw in {'90', '95', '99'}:
            return int(raw)
        raise serializers.ValidationError('Service level must be 90, 95, 99, or abc.')

    def to_representation(self, value):
        return value


class PolicyRecommendQuery(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1, required=False)
    leadTimeDays = serializers.IntegerField(min_value=1, max_value=365, required=False)
    serviceLevel = ServiceLevelField(default=95)


class ApplyRecommendationsInput(serializers.Serializer):
    skuIds = serializers.ListField(
        child=serializers.IntegerField(min_value=1), required=False, allow_empty=True, max_length=500,
    )
    leadTimeDays = serializers.IntegerField(min_value=1, max_value=365, required=False)
    serviceLevel = ServiceLevelField(default=95)


@api_view(['GET'])
def policy_recommendations(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    query = parsed(PolicyRecommendQuery, request.query_params)
    rows = replenishment.recommendations_for_warehouse(
        warehouse,
        sku_id=query.get('skuId'),
        lead_time_override=query.get('leadTimeDays'),
        service_level=query['serviceLevel'],
    )
    items = [{k: v for k, v in row.items() if k != '_units'} for row in rows]
    return response({'warehouseId': warehouse.pk, 'items': items})


@api_view(['POST'])
@write_operation
def apply_policy_recommendations(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    data = parsed(ApplyRecommendationsInput, request.data)
    requested_ids = set(data.get('skuIds') or [])
    rows = replenishment.recommendations_for_warehouse(
        warehouse,
        lead_time_override=data.get('leadTimeDays'),
        service_level=data['serviceLevel'],
    )
    applied = []
    for row in rows:
        if requested_ids and row['skuId'] not in requested_ids:
            continue
        units = row['_units']
        if units['reorder'] <= 0 and not requested_ids:
            continue
        sku = stock.sku_for(warehouse, row['skuId'])
        policy, _ = StockPolicy.objects.update_or_create(
            warehouse=warehouse, sku=sku,
            defaults={
                'safety_stock': units['safety'],
                'reorder_point': units['reorder'],
                'target_stock': units['target'],
                'lead_time_days': units['leadTimeDays'],
                'updated_by': request.user,
            },
        )
        applied.append(policy_data(policy))
    AuditEvent.objects.create(
        actor=request.user,
        action='inventory.policies_recommended_applied',
        target=f'{warehouse.pk}:{len(applied)}',
    )
    return response({'warehouseId': warehouse.pk, 'appliedCount': len(applied), 'items': applied})


@api_view(['GET'])
def reorder_alerts(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    alerts = [item for item in warehouse_summary_items(warehouse) if item['belowReorder']]
    return response({'warehouseId': warehouse.pk, 'items': alerts})


class AbcInput(serializers.Serializer):
    days = serializers.IntegerField(min_value=1, max_value=3650, default=90)


class PutawaySuggestInput(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1)
    days = serializers.IntegerField(min_value=1, max_value=3650, default=90)
    limit = serializers.IntegerField(min_value=1, max_value=25, default=5)


class AbcOptimizeInput(serializers.Serializer):
    skuIds = serializers.ListField(
        child=serializers.IntegerField(min_value=1), required=False, allow_empty=True, max_length=500,
    )
    days = serializers.IntegerField(min_value=1, max_value=3650, default=90)
    mode = serializers.ChoiceField(choices=['manual', 'scheduled'], default='manual')


class SlottingScheduleInput(serializers.Serializer):
    enabled = serializers.BooleanField()
    dayOfWeek = serializers.IntegerField(min_value=0, max_value=6, default=6)
    hour = serializers.IntegerField(min_value=0, max_value=23, default=2)


@api_view(['GET'])
def abc_slotting(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    data = parsed(AbcInput, request.query_params)
    slotting.run_due_weekly_slotting(warehouse)
    plan = slotting.classify_abc(warehouse, lookback_days=data['days'])
    plan['schedule'] = slotting.schedule_data(slotting.get_slotting_schedule(warehouse))
    return response(plan)


@api_view(['POST'])
@write_operation
def optimize_abc_slotting(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    data = parsed(AbcOptimizeInput, request.data)
    return response(slotting.optimize_slotting(
        warehouse, request.user, sku_ids=data.get('skuIds'), lookback_days=data['days'], mode=data['mode'],
    ))


@api_view(['GET', 'PUT'])
@write_operation
def abc_slotting_schedule(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'PUT', manager=request.method == 'PUT')
    sched = slotting.get_slotting_schedule(warehouse)
    if request.method == 'GET':
        return response({'warehouseId': warehouse.pk, **slotting.schedule_data(sched)})
    data = parsed(SlottingScheduleInput, request.data)
    sched.enabled = data['enabled']
    sched.day_of_week = data['dayOfWeek']
    sched.hour = data['hour']
    sched.updated_by = request.user
    sched.save(update_fields=['enabled', 'day_of_week', 'hour', 'updated_by', 'updated_at'])
    AuditEvent.objects.create(
        actor=request.user,
        action='inventory.abc_slotting_schedule_updated',
        target=f'{warehouse.pk}:enabled={sched.enabled}:dow={sched.day_of_week}:h={sched.hour}',
    )
    return response({'warehouseId': warehouse.pk, **slotting.schedule_data(sched)})


@api_view(['GET'])
def putaway_suggestions(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    data = parsed(PutawaySuggestInput, request.query_params)
    sku = stock.sku_for(warehouse, data['skuId'])
    return response(slotting.suggest_putaway_bins(warehouse, sku, lookback_days=data['days'], limit=data['limit']))


@api_view(['GET'])
def ledger(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id);data=parsed(PageInput,request.query_params)
    order_field = '-id' if data.get('order') == 'desc' else 'id'
    rows=LedgerEntry.objects.filter(balance__in=filtered_balances(warehouse,data)).select_related('balance__location','transaction__actor')
    if data.get('kind'):
        rows = rows.filter(transaction__kind=data['kind'].strip())
    rows = rows.order_by(order_field)
    return response({'items':[{'id':r.pk,'transactionId':str(r.transaction_id),'kind':r.transaction.kind,
        'locationId':r.balance.location_id,'binId':r.balance.location.bin_id,'skuId':r.balance.sku_id,
        'onHandDelta':stock.quantity(r.on_hand_delta),'reservedDelta':stock.quantity(r.reserved_delta),
        'onHandAfter':stock.quantity(r.on_hand_after),'reservedAfter':stock.quantity(r.reserved_after),
        'revision':r.revision,'reason':r.transaction.reason,'reference':r.transaction.reference,
        'actor':r.transaction.actor.display_name,'actorId':r.transaction.actor_id,'receiptId':r.transaction.receipt_id,'createdAt':r.transaction.created_at}
        for r in rows[data['offset']:data['offset']+data['limit']]],'offset':data['offset'],'limit':data['limit']})


@api_view(['GET'])
def reservations(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id);data=parsed(PageInput,request.query_params)
    rows=Reservation.objects.filter(balance__in=filtered_balances(warehouse,data)).select_related('picktask','balance').order_by('created_transaction__created_at','id')
    return response({'items':[{'id':str(r.pk),'balanceId':r.balance_id,'skuId':r.balance.sku_id,'locationId':r.balance.location_id,'quantity':stock.quantity(r.quantity),
        'orderReference':r.order_reference,'status':r.status,'pickTaskId':r.picktask.pk,'pickTaskStatus':r.picktask.status}
        for r in rows[data['offset']:data['offset']+data['limit']]],'offset':data['offset'],'limit':data['limit']})


@api_view(['GET'])
@write_operation
def reconcile(request, warehouse_id):
    warehouse=stock.scope(request,warehouse_id,manager=True,lock=True)
    balances=list(Balance.objects.filter(location__warehouse=warehouse))
    sums={r['balance']:r for r in LedgerEntry.objects.filter(balance__location__warehouse=warehouse).values('balance').annotate(on_hand=Sum('on_hand_delta'),reserved=Sum('reserved_delta'))}
    holds={r['balance']:r['quantity'] for r in Reservation.objects.filter(balance__location__warehouse=warehouse,status='active').values('balance').annotate(quantity=Sum('quantity'))}
    mismatches=[]
    for b in balances:
        actual=sums.get(b.pk,{'on_hand':0,'reserved':0})
        if (b.on_hand,b.reserved,b.reserved)!=(actual['on_hand'],actual['reserved'],holds.get(b.pk,0)):
            mismatches.append({'balanceId':b.pk,'cachedOnHand':stock.quantity(b.on_hand),'ledgerOnHand':stock.quantity(actual['on_hand']),
                'cachedReserved':stock.quantity(b.reserved),'ledgerReserved':stock.quantity(actual['reserved']),'activeReservations':stock.quantity(holds.get(b.pk,0))})
    return response({'warehouseId':warehouse.pk,'consistent':not mismatches,'checkedBalances':len(balances),'mismatches':mismatches})


@api_view(['POST'])
@write_operation
def archive_bin(request, warehouse_id, bin_id):
    warehouse=stock.scope(request,warehouse_id,write=True,manager=True)
    class Input(serializers.Serializer):
        reason=serializers.CharField(max_length=500)
    data=parsed(Input,request.data)
    bin=stock.archive_bin(warehouse,request.user,bin_id)
    BinEvent.objects.create(bin=bin,actor=request.user,action='archive',status=bin.status,reason=data['reason'])
    return response({'id':bin.pk,'active':False})


@api_view(['PATCH'])
@write_operation
def bin_status(request, warehouse_id, bin_id):
    warehouse=stock.scope(request,warehouse_id,write=True,manager=True)
    bin=get_object_or_404(Bin,warehouse=warehouse,pk=bin_id,is_active=True)
    data=parsed(BinStateInput,request.data);bin.status=data['status'];bin.save(update_fields=['status'])
    BinEvent.objects.create(bin=bin,actor=request.user,action='status',status=bin.status,reason=data['reason'])
    return response({'id':bin.pk,'status':bin.status})


@api_view(['GET'])
def bin_events(request, warehouse_id, bin_id):
    warehouse=stock.scope(request,warehouse_id)
    bin=get_object_or_404(Bin,warehouse=warehouse,pk=bin_id)
    data=parsed(PageInput,request.query_params)
    rows=BinEvent.objects.filter(bin=bin).select_related('actor').order_by('id')
    return response({'items':[{'id':r.pk,'action':r.action,'status':r.status,'reason':r.reason,
        'actorId':r.actor_id,'actor':r.actor.display_name,'createdAt':r.created_at}
        for r in rows[data['offset']:data['offset']+data['limit']]],'offset':data['offset'],'limit':data['limit']})


class CountProposalInput(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1)
    locationId = serializers.IntegerField(min_value=1)
    countedQuantity = serializers.DecimalField(max_digits=18, decimal_places=6, min_value=0)
    source = serializers.ChoiceField(choices=['cycle_count', 'picking_shortage'], default='cycle_count')
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')


class CountReviewInput(serializers.Serializer):
    approve = serializers.BooleanField()
    note = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')


def proposal_data(row):
    return {
        'id': row.pk,
        'warehouseId': row.warehouse_id,
        'locationId': row.location_id,
        'locationCode': row.location.code,
        'skuId': row.sku_id,
        'skuCode': row.sku.code,
        'skuName': row.sku.name,
        'unit': row.sku.unit.code,
        'systemQty': stock.quantity(row.system_qty),
        'countedQty': stock.quantity(row.counted_qty),
        'varianceQty': stock.quantity(row.variance_qty),
        'source': row.source,
        'reason': row.reason,
        'status': row.status,
        'submittedBy': row.submitted_by.display_name,
        'reviewedBy': row.reviewed_by.display_name if row.reviewed_by_id else None,
        'createdAt': row.created_at.isoformat(),
        'reviewedAt': row.reviewed_at.isoformat() if row.reviewed_at else None,
    }


@api_view(['GET', 'POST'])
@write_operation
def count_proposals(request, warehouse_id):
    """Maker-checker blind cycle count & picking shortage proposals (AD-6, NFR-10, Slide 10)."""
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST')
    if request.method == 'GET':
        rows = CycleCountProposal.objects.filter(warehouse=warehouse).select_related(
            'location', 'sku__unit', 'submitted_by', 'reviewed_by',
        ).order_by('-created_at', '-id')[:100]
        return response({'items': [proposal_data(r) for r in rows]})

    data = parsed(CountProposalInput, request.data)
    sku = stock.sku_for(warehouse, data['skuId'])
    location = get_object_or_404(Location, pk=data['locationId'], warehouse=warehouse, is_active=True)
    bal = Balance.objects.filter(location=location, sku=sku).first()
    system_units = bal.on_hand if bal else 0
    counted_units = stock.units(data['countedQuantity'])
    variance_units = counted_units - system_units
    if variance_units == 0:
        return response({'matched': True, 'varianceQty': '0.000000', 'message': 'Counted quantity matches system balance; no adjustment needed.'}, 200)
    prop = CycleCountProposal.objects.create(
        warehouse=warehouse,
        location=location,
        sku=sku,
        system_qty=system_units,
        counted_qty=counted_units,
        variance_qty=variance_units,
        source=data['source'],
        reason=data['reason'].strip() or ('Picking shortage reported by staff' if data['source'] == 'picking_shortage' else 'Blind cycle count variance'),
        submitted_by=request.user,
    )
    AuditEvent.objects.create(actor=request.user, action='inventory.count_proposal_submitted', target=f'{sku.code}@{location.code}')
    return response({'matched': False, 'proposal': proposal_data(prop)}, 201)


@api_view(['POST'])
@write_operation
def review_count_proposal(request, warehouse_id, proposal_id):
    """Manager-only approval/rejection of staff count/shortage variance (NFR-10)."""
    from decimal import Decimal
    from django.utils import timezone
    from uuid import uuid4

    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    prop = get_object_or_404(
        CycleCountProposal.objects.select_for_update().select_related('location', 'sku__unit', 'submitted_by'),
        pk=proposal_id, warehouse=warehouse,
    )
    if prop.status != CycleCountProposal.Status.PENDING:
        raise IdentityError('PROPOSAL_CLOSED', 'This count variance proposal has already been reviewed.', 409)
    data = parsed(CountReviewInput, request.data)
    prop.reviewed_by = request.user
    prop.reviewed_at = timezone.now()
    if data['approve']:
        entry, _ = stock.adjust(warehouse, request.user, {
            'idempotencyKey': f'ccprop-{prop.pk}-{uuid4().hex[:8]}',
            'skuId': prop.sku_id,
            'locationId': prop.location_id,
            'delta': Decimal(stock.quantity(prop.variance_qty)),
            'reason': (data['note'].strip() or f'Approved {prop.source} #{prop.pk}: {prop.reason}')[:500],
            'reference': f'CC-PROP-{prop.pk}',
        })
        prop.status = CycleCountProposal.Status.APPROVED
        prop.adjustment_transaction = entry
    else:
        prop.status = CycleCountProposal.Status.REJECTED
    prop.save(update_fields=['status', 'reviewed_by', 'reviewed_at', 'adjustment_transaction'])
    AuditEvent.objects.create(actor=request.user, action=f'inventory.count_proposal_{prop.status}', target=str(prop.pk))
    return response(proposal_data(prop), 200)
