from django.shortcuts import get_object_or_404
from rest_framework.decorators import api_view

from inventory import services as stock
from inventory.views import parsed, response, write_operation
from .models import ShiftSignoff
from .serializers import SignoffPageInput, ShiftPreviewInput, ShiftSignoffInput
from .signoffs import create_signoff, preview_data, signoff_data, signoff_detail


@api_view(['GET'])
@write_operation
def shift_preview(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=True)
    data = parsed(ShiftPreviewInput, request.query_params)
    return response(preview_data(warehouse, data))


@api_view(['GET', 'POST'])
@write_operation
def shift_signoffs(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, manager=True, lock=request.method == 'POST')
    if request.method == 'GET':
        rows = ShiftSignoff.objects.filter(warehouse=warehouse).select_related('actor').order_by('-signed_at')[:100]
        return response({'items': [signoff_data(row) for row in rows]})
    data = parsed(ShiftSignoffInput, request.data)
    signoff, replayed = create_signoff(warehouse, request.user, data)
    result = signoff_detail(signoff)
    result['replayed'] = replayed
    return response(result, 200 if replayed else 201)


@api_view(['GET'])
@write_operation
def shift_signoff_detail(request, warehouse_id, signoff_id):
    warehouse = stock.scope(request, warehouse_id, manager=True)
    signoff = get_object_or_404(ShiftSignoff.objects.select_related('actor'), warehouse=warehouse, pk=signoff_id)
    page = parsed(SignoffPageInput, request.query_params)
    return response(signoff_detail(signoff, limit=page['limit'], offset=page['offset']))
