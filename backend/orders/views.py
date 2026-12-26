from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework.decorators import api_view

from identity.models import User
from inventory import services as stock
from inventory.views import parsed, response, write_operation
from . import services
from .models import Allocation, DispatchDocument, Order
from .presentation import order_data
from .serializers import (AllocateInput, AssignInput, CancelInput, CreateInput,
                          DeliveryInput, DispatchInput, ListInput, PackInput, PickInput)


@api_view(['GET', 'POST'])
@write_operation
def orders(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST', lock=True)
    if request.method == 'POST':
        result, replayed = services.create(warehouse, request.user, parsed(CreateInput, request.data))
        return response({**result, 'replayed': replayed}, 200 if replayed else 201)
    data = parsed(ListInput, request.query_params)
    rows = Order.objects.filter(warehouse=warehouse).order_by('-created_at', 'id')
    if data.get('search'):
        rows = rows.filter(Q(code__icontains=data['search']) | Q(customer_name__icontains=data['search']) | Q(reference__icontains=data['search']))
    return response({'items': [order_data(row) for row in rows[data['offset']:data['offset'] + data['limit']]],
                     'offset': data['offset'], 'limit': data['limit'], 'total': rows.count()})


@api_view(['GET'])
@write_operation
def detail(request, warehouse_id, order_id):
    warehouse = stock.scope(request, warehouse_id, lock=True)
    return response(order_data(get_object_or_404(Order, pk=order_id, warehouse=warehouse)))


def action_view(action, serializer, *, manager=False):
    @api_view(['POST'])
    @write_operation
    def view(request, warehouse_id, order_id, shipment_id=None, task_id=None):
        warehouse = stock.scope(request, warehouse_id, write=True, manager=manager)
        result, replayed = services.command(warehouse, request.user, order_id, action, parsed(serializer, request.data),
                                            shipment_id=shipment_id, task_id=task_id)
        return response({**result, 'replayed': replayed}, 200 if replayed else 201)
    return view


allocate = action_view('allocate', AllocateInput)
assign = action_view('assign', AssignInput, manager=True)
pick = action_view('pick', PickInput)
pack = action_view('pack', PackInput)
dispatch = action_view('dispatch', DispatchInput, manager=True)
delivery = action_view('delivery', DeliveryInput)
release = action_view('release', CancelInput, manager=True)
cancel = action_view('cancel', CancelInput, manager=True)


@api_view(['GET'])
def history(request, warehouse_id, order_id):
    warehouse = stock.scope(request, warehouse_id)
    order = get_object_or_404(Order, pk=order_id, warehouse=warehouse)
    data = parsed(ListInput, request.query_params)
    rows = order.events.select_related('actor').order_by('revision')
    return response({'items': [{'id': row.pk, 'kind': row.kind, 'revision': row.revision,
        'actorId': row.actor_id, 'actor': row.actor.display_name, 'reason': row.reason,
        'createdAt': row.created_at, 'result': row.result}
        for row in rows[data['offset']:data['offset'] + data['limit']]],
        'offset': data['offset'], 'limit': data['limit']})


@api_view(['GET'])
def document(request, warehouse_id, document_id):
    warehouse = stock.scope(request, warehouse_id)
    row = get_object_or_404(DispatchDocument, pk=document_id, shipment__order__warehouse=warehouse)
    return response({'id': str(row.pk), 'number': row.number, 'createdAt': row.created_at,
                     'transactionId': str(row.transaction_id), 'snapshot': row.snapshot})


@api_view(['GET'])
def pick_tasks(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    data = parsed(ListInput, request.query_params)
    rows = Allocation.objects.filter(shipment__order__warehouse=warehouse).select_related(
        'shipment__order', 'line__sku', 'reservation__picktask__assigned_to').order_by('id')
    return response({'items': [{'id': a.reservation.picktask.pk, 'status': a.reservation.picktask.status,
        'orderId': str(a.shipment.order_id), 'orderCode': a.shipment.order.code,
        'orderRevision': a.shipment.order.revision, 'shipmentId': str(a.shipment_id),
        'skuId': a.line.sku_id, 'skuCode': a.line.sku.code, 'quantity': stock.quantity(a.reservation.quantity),
        'binId': a.reservation.picktask.bin_id, 'assignedToId': a.reservation.picktask.assigned_to_id}
        for a in rows[data['offset']:data['offset'] + data['limit']]],
        'offset': data['offset'], 'limit': data['limit']})


@api_view(['GET'])
def assignees(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, manager=True)
    rows = User.objects.filter(is_active=True, warehouse_memberships__warehouse=warehouse,
        warehouse_memberships__is_active=True, warehouse_memberships__role__in=['operator', 'manager']).order_by('display_name', 'id')
    return response({'items': [{'id': user.pk, 'displayName': user.display_name} for user in rows]})


@api_view(['POST'])
@write_operation
def release_expired(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    reason = str(request.data.get('reason') or 'Reservation expired past hold TTL').strip()[:500]
    result = services.release_expired_holds(warehouse, request.user, reason=reason or 'Reservation expired past hold TTL')
    return response(result)
