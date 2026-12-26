"""Marketplace channel management, SKU mapping, webhook intake, sync trigger, and reconciliation views."""
import hashlib
import hmac
import json
from decimal import Decimal
from uuid import uuid4

from django.db import transaction
from django.shortcuts import get_object_or_404
from django.views.decorators.csrf import csrf_exempt
from django.utils import timezone
from rest_framework import serializers
from rest_framework.decorators import api_view, authentication_classes, permission_classes
from rest_framework.permissions import AllowAny

from identity.errors import IdentityError
from identity.models import AuditEvent, Warehouse
from inventory import services as stock
from inventory.serializers import Quantity
from inventory.views import parsed, response, write_operation
from orders import services as order_services
from orders.models import Order, ReturnLine, ReturnOrder
from operations.events import emit
from .adapters.base import compute_hmac_sha256
from .adapters.registry import get_adapter
from .models import CancellationMarker, ChannelAccount, ChannelOrderLink, ChannelSkuMapping, ChannelSyncJob, HeldUnmappedOrder, WebhookReceipt
from .services import ingest_webhook, process_due_sync_jobs, reconciliation_report, release_held_orders


class ChannelAccountInput(serializers.Serializer):
    platform = serializers.ChoiceField(choices=['tiktok', 'shopee', 'lazada'])
    shopId = serializers.CharField(max_length=120)
    shopName = serializers.CharField(max_length=150)
    webhookSecret = serializers.CharField(max_length=128, required=False, allow_blank=True)
    apiEndpoint = serializers.URLField(max_length=300, required=False, allow_blank=True, default='')
    rateLimitPerMinute = serializers.IntegerField(min_value=1, max_value=10000, default=60)
    autoAllocate = serializers.BooleanField(default=False)


class SkuMappingInput(serializers.Serializer):
    accountId = serializers.UUIDField()
    channelSku = serializers.CharField(max_length=120)
    masterSkuId = serializers.IntegerField(min_value=1)


class SimulateWebhookInput(serializers.Serializer):
    accountId = serializers.UUIDField()
    scenario = serializers.ChoiceField(choices=['order_created', 'duplicate_order', 'unmapped_order', 'cancel_marker', 'order_cancelled'])
    externalOrderId = serializers.CharField(max_length=120, required=False, allow_blank=True, default='')
    channelSku = serializers.CharField(max_length=120, required=False, allow_blank=True, default='')
    quantity = serializers.CharField(max_length=32, required=False, allow_blank=True, default='1')
    customerName = serializers.CharField(max_length=150, required=False, allow_blank=True, default='Khách TMĐT 0901234567')
    shipTo = serializers.CharField(max_length=300, required=False, allow_blank=True, default='123 Nguyễn Huệ, Quận 1, TP.HCM')
    priority = serializers.ChoiceField(choices=['standard', 'express'], default='standard')


class ChannelSnapshotInput(serializers.Serializer):
    mappingId = serializers.IntegerField(min_value=1)
    reportedChannelStock = Quantity(positive=False)


def account_data(row, *, include_secret=False):
    data = {
        'id': str(row.pk),
        'warehouseId': row.warehouse_id,
        'platform': row.platform,
        'shopId': row.shop_id,
        'shopName': row.shop_name,
        'apiEndpoint': row.api_endpoint,
        'rateLimitPerMinute': row.rate_limit_per_minute,
        'autoAllocate': row.auto_allocate,
        'isActive': row.is_active,
        'webhookPath': f'/api/v1/channels/{row.platform}/webhooks/{row.pk}',
        'createdAt': row.created_at.isoformat(),
    }
    if include_secret:
        data['webhookSecret'] = row.webhook_secret
    return data


def mapping_data(row):
    return {
        'id': row.pk,
        'accountId': str(row.account_id),
        'platform': row.account.platform,
        'shopName': row.account.shop_name,
        'channelSku': row.channel_sku,
        'masterSkuId': row.master_sku_id,
        'masterSkuCode': row.master_sku.code,
        'reportedChannelStock': stock.quantity(row.reported_channel_stock),
        'lastSyncedAt': row.last_synced_at.isoformat() if row.last_synced_at else None,
    }


@api_view(['GET', 'POST'])
@write_operation
def channel_accounts(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST', manager=request.method == 'POST')
    if request.method == 'GET':
        rows = ChannelAccount.objects.filter(warehouse=warehouse).order_by('platform', 'shop_name')
        return response({'items': [account_data(r) for r in rows]})
    data = parsed(ChannelAccountInput, request.data)
    kwargs = {
        'warehouse': warehouse,
        'platform': data['platform'],
        'shop_id': data['shopId'].strip(),
        'shop_name': data['shopName'].strip(),
        'api_endpoint': data['apiEndpoint'].strip(),
        'rate_limit_per_minute': data['rateLimitPerMinute'],
        'auto_allocate': data['autoAllocate'],
        'created_by': request.user,
    }
    if data.get('webhookSecret'):
        kwargs['webhook_secret'] = data['webhookSecret'].strip()
    row = ChannelAccount.objects.create(**kwargs)
    AuditEvent.objects.create(actor=request.user, action='channel.account_created', target=f'{row.platform}:{row.shop_id}')
    return response(account_data(row, include_secret=True), 201)


@api_view(['GET', 'POST'])
@write_operation
def sku_mappings(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=request.method == 'POST', manager=request.method == 'POST')
    if request.method == 'GET':
        rows = ChannelSkuMapping.objects.filter(account__warehouse=warehouse).select_related('account', 'master_sku').order_by('account__platform', 'channel_sku')
        return response({'items': [mapping_data(r) for r in rows]})
    data = parsed(SkuMappingInput, request.data)
    account = get_object_or_404(ChannelAccount, pk=data['accountId'], warehouse=warehouse)
    sku = stock.sku_for(warehouse, data['masterSkuId'])
    row = ChannelSkuMapping.objects.create(account=account, channel_sku=data['channelSku'].strip().upper(), master_sku=sku)
    AuditEvent.objects.create(actor=request.user, action='channel.sku_mapped', target=f'{account.platform}:{row.channel_sku}->{sku.code}')
    released = release_held_orders(account)
    return response({**mapping_data(row), 'releasedHeldCount': len(released), 'releasedOrderIds': released}, 201)


@api_view(['GET'])
def sync_jobs(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    rows = ChannelSyncJob.objects.filter(account__warehouse=warehouse).select_related('account', 'sku', 'order').order_by('-created_at')[:100]
    return response({'items': [{
        'id': str(j.pk),
        'accountId': str(j.account_id),
        'platform': j.account.platform,
        'kind': j.kind,
        'status': j.status,
        'skuCode': j.sku.code if j.sku_id else None,
        'orderCode': j.order.code if j.order_id else None,
        'attemptCount': j.attempt_count,
        'maxAttempts': j.max_attempts,
        'nextAttemptAt': j.next_attempt_at.isoformat(),
        'lastError': j.last_error,
        'createdAt': j.created_at.isoformat(),
    } for j in rows]})


@api_view(['POST'])
@write_operation
def run_sync(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    simulate_failure = bool(request.data.get('simulateFailure'))
    fast_forward = bool(request.data.get('fastForward'))
    def _fail_transport(account, kind, payload):
        raise RuntimeError('Simulated marketplace network timeout (AD-3a Retry test)')
    result = process_due_sync_jobs(
        warehouse=warehouse,
        transport=_fail_transport if simulate_failure else None,
        fast_forward=fast_forward,
    )
    return response(result)


@api_view(['GET'])
def held_orders(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    rows = HeldUnmappedOrder.objects.filter(account__warehouse=warehouse).select_related('account').order_by('-created_at')[:50]
    markers = CancellationMarker.objects.filter(account__warehouse=warehouse).select_related('account').order_by('-received_at')[:30]
    return response({
        'items': [{
            'id': str(r.pk),
            'accountId': str(r.account_id),
            'platform': r.account.platform,
            'shopName': r.account.shop_name,
            'externalOrderId': r.external_order_id,
            'customerName': r.customer_name,
            'priority': r.priority,
            'status': r.status,
            'payloadLines': r.payload_lines,
            'releasedOrderId': str(r.released_order_id) if r.released_order_id else None,
            'createdAt': r.created_at.isoformat(),
        } for r in rows],
        'cancellationMarkers': [{
            'id': m.pk,
            'platform': m.account.platform,
            'externalOrderId': m.external_order_id,
            'reason': m.reason,
            'receivedAt': m.received_at.isoformat(),
            'consumedAt': m.consumed_at.isoformat() if m.consumed_at else None,
        } for m in markers],
    })


@api_view(['POST'])
@write_operation
def push_snapshot(request, warehouse_id):
    """Push a simulated marketplace stock snapshot to test FR-25 / AD-3b drift detection."""
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    data = parsed(ChannelSnapshotInput, request.data)
    mapping = get_object_or_404(ChannelSkuMapping.objects.select_related('account', 'master_sku'), pk=data['mappingId'], account__warehouse=warehouse)
    mapping.reported_channel_stock = stock.units(data['reportedChannelStock'])
    mapping.last_synced_at = timezone.now()
    mapping.save(update_fields=['reported_channel_stock', 'last_synced_at'])
    AuditEvent.objects.create(actor=request.user, action='channel.snapshot_recorded', target=f'{mapping.account.platform}:{mapping.channel_sku}')
    return response(mapping_data(mapping), 200)


@api_view(['GET'])
def reconciliation(request, warehouse_id):
    warehouse = stock.scope(request, warehouse_id)
    return response(reconciliation_report(warehouse))


@csrf_exempt
@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def webhook_receive(request, platform, account_id):
    account = get_object_or_404(ChannelAccount, pk=account_id, platform=str(platform).lower())
    result, replayed = ingest_webhook(account, request.body, request.headers)
    return response(result, 200 if replayed else 201)


def _build_mock_channel_payload(platform, *, scenario, event_id, order_id, channel_sku, quantity, customer_name, ship_to, priority):
    is_cancel = scenario in {'order_cancelled', 'cancel_marker'}
    if platform == 'tiktok':
        return {
            'event_id': event_id,
            'type': 'ORDER_CANCELLED' if is_cancel else 'ORDER_CREATED',
            'data': {
                'order_id': order_id,
                'shipping_type': 'express' if priority == 'express' else 'standard',
                'cancel_reason': 'Khách hủy trên TikTok Shop' if is_cancel else '',
                'recipient_address': {'name': customer_name, 'full_address': ship_to},
                'items': [] if is_cancel else [{'seller_sku': channel_sku, 'quantity': quantity}],
            },
        }
    if platform == 'shopee':
        return {
            'msg_id': event_id,
            'code': 'order_cancelled' if is_cancel else 'order_created',
            'data': {
                'ordersn': order_id,
                'status': 'CANCELLED' if is_cancel else 'READY_TO_SHIP',
                'shipping_carrier': 'Shopee Instant' if priority == 'express' else 'SPX Standard',
                'cancel_reason': 'Khách hủy trên Shopee' if is_cancel else '',
                'recipient_address': {'name': customer_name, 'full_address': ship_to},
                'item_list': [] if is_cancel else [{'model_sku': channel_sku, 'model_quantity_purchased': quantity}],
            },
        }
    return {
        'trace_id': event_id,
        'message_type': 'order_cancelled' if is_cancel else 'order_created',
        'data': {
            'order_number': order_id,
            'order_status': 'CANCELED' if is_cancel else 'PENDING',
            'is_express': priority == 'express',
            'reason': 'Khách hủy trên Lazada' if is_cancel else '',
            'address_shipping': {'first_name': customer_name, 'address1': ship_to, 'city': ''},
            'order_items': [] if is_cancel else [{'sku': channel_sku, 'quantity': quantity}],
        },
    }


@api_view(['POST'])
def simulate_webhook(request, warehouse_id):
    """Manager-only Mock Sales Channel (E1) trigger exercising real HMAC, Idempotency, SKU Mapping & Outbox."""
    warehouse = stock.scope(request, warehouse_id, write=True, manager=True)
    data = parsed(SimulateWebhookInput, request.data)
    account = get_object_or_404(ChannelAccount, pk=data['accountId'], warehouse=warehouse)
    adapter = get_adapter(account.platform)
    order_id = data['externalOrderId'].strip() or f'{account.platform[:2].upper()}-{uuid4().hex[:8].upper()}'
    event_id = f'SIM-{account.platform.upper()}-{data["scenario"].upper()}-{order_id}'
    channel_sku = data['channelSku'].strip().upper()
    if data['scenario'] == 'unmapped_order' and not channel_sku:
        channel_sku = f'UNMAPPED-{uuid4().hex[:5].upper()}'
    payload = _build_mock_channel_payload(
        account.platform,
        scenario=data['scenario'],
        event_id=event_id,
        order_id=order_id,
        channel_sku=channel_sku,
        quantity=data['quantity'].strip() or '1',
        customer_name=data['customerName'].strip() or 'Khách TMĐT',
        ship_to=data['shipTo'].strip() or 'TP.HCM',
        priority=data['priority'],
    )
    raw = json.dumps(payload, separators=(',', ':'), sort_keys=True).encode('utf-8')
    sig = compute_hmac_sha256(account.webhook_secret, raw)
    headers = {adapter.signature_header: sig}

    hold_unmapped = data['scenario'] == 'unmapped_order'
    first_res, first_replayed = ingest_webhook(account, raw, headers, hold_unmapped=hold_unmapped)
    if data['scenario'] == 'duplicate_order':
        second_res, second_replayed = ingest_webhook(account, raw, headers)
        return response({
            'scenario': 'duplicate_order',
            'platform': account.platform,
            'eventId': event_id,
            'externalOrderId': order_id,
            'firstAttempt': {**first_res, 'replayed': first_replayed},
            'secondAttempt': {**second_res, 'replayed': second_replayed},
            'duplicateBlocked': bool(second_replayed),
        }, 200)
    return response({
        'scenario': data['scenario'],
        'platform': account.platform,
        'eventId': event_id,
        'externalOrderId': order_id,
        'replayed': first_replayed,
        **first_res,
    }, 200 if first_replayed else 201)


MOCK_CHANNEL_PLATFORM_MAP = {'A': 'shopee', 'B': 'lazada', 'C': 'tiktok'}


@csrf_exempt
@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def mock_channels_webhook(request):
    """Unified contract receiver for the standalone Mock Sales Channels simulator (X-Channel-Id A/B/C)."""
    channel_id = str(request.headers.get('X-Channel-Id') or '').strip().upper()
    event_type = str(request.headers.get('X-Event-Type') or '').strip().lower()
    event_id = str(request.headers.get('X-Event-Id') or '').strip()
    signature = str(request.headers.get('X-Signature') or '').strip().lower()

    if channel_id not in MOCK_CHANNEL_PLATFORM_MAP:
        return response({'status': 'REJECTED', 'reason': 'Unknown or missing X-Channel-Id (expected A, B, or C)'}, 400)

    platform = MOCK_CHANNEL_PLATFORM_MAP[channel_id]
    account = (
        ChannelAccount.objects.select_related('warehouse', 'created_by')
        .filter(is_active=True, shop_id=f'SIM-CH-{channel_id}')
        .first()
        or ChannelAccount.objects.select_related('warehouse', 'created_by')
        .filter(is_active=True, platform=platform)
        .first()
    )
    if not account:
        return response({'status': 'REJECTED', 'reason': f'No active OMS-WMS channel configured for Channel {channel_id}'}, 404)

    raw_body = request.body or b''
    expected_sig = compute_hmac_sha256(account.webhook_secret, raw_body)
    if not signature or not hmac.compare_digest(expected_sig, signature):
        return response({'status': 'REJECTED', 'reason': 'Invalid HMAC signature'}, 401)

    try:
        payload = json.loads(raw_body.decode('utf-8'))
    except Exception:
        return response({'status': 'REJECTED', 'reason': 'Invalid JSON payload'}, 400)

    if event_id:
        existing_receipt = WebhookReceipt.objects.filter(account=account, event_id=event_id).first()
        if existing_receipt:
            return response({'status': 'REJECTED', 'reason': f'Duplicate event_id: {event_id}'}, 409)

    warehouse = account.warehouse
    actor = account.created_by

    if event_type == 'order.created':
        ext_id = str(payload.get('externalOrderId') or '').strip()
        lines = payload.get('lines') or []
        if not ext_id or not isinstance(lines, list) or not lines:
            return response({'status': 'REJECTED', 'reason': 'Missing externalOrderId or lines'}, 400)

        if ChannelOrderLink.objects.filter(account=account, external_order_id=ext_id).exists():
            return response({'status': 'REJECTED', 'reason': f'Duplicate externalOrderId: {ext_id}'}, 409)

        marker = CancellationMarker.objects.filter(account=account, external_order_id=ext_id).first()
        if marker:
            if not marker.consumed_at:
                marker.consumed_at = timezone.now()
                marker.save(update_fields=['consumed_at'])
                emit(warehouse.pk, 'tasks.changed', {'kind': 'cancellation_marker_consumed', 'externalOrderId': ext_id})
            return response({'status': 'REJECTED', 'reason': f'Order {ext_id} was cancelled before arrival'}, 409)

        mappings = {
            m.channel_sku.strip().upper(): m.master_sku
            for m in ChannelSkuMapping.objects.filter(account=account).select_related('master_sku')
        }
        buyer = payload.get('buyer') if isinstance(payload.get('buyer'), dict) else {}
        customer_name = f"{buyer.get('name') or 'Khách TMĐT'} {buyer.get('phone') or ''}".strip()[:150]
        ship_to = str(buyer.get('address') or 'TP.HCM')[:500]
        unmapped = []
        grouped = {}
        for item in lines:
            ch_sku = str(item.get('channelSku') or '').strip().upper()
            qty_raw = item.get('qty')
            try:
                qty = Decimal(Quantity(positive=True).run_validation(str(qty_raw)))
            except Exception:
                return response({'status': 'REJECTED', 'reason': f'Invalid quantity for {ch_sku}'}, 400)
            master_sku = mappings.get(ch_sku)
            if not master_sku:
                unmapped.append(ch_sku)
            else:
                grouped[master_sku.pk] = grouped.get(master_sku.pk, Decimal('0')) + qty

        if unmapped:
            HeldUnmappedOrder.objects.get_or_create(
                account=account,
                external_order_id=ext_id,
                defaults={
                    'customer_name': customer_name,
                    'ship_to': ship_to,
                    'priority': 'standard',
                    'external_status': str(payload.get('paymentStatus') or 'PAID')[:40],
                    'payload_lines': [{'channelSku': str(i.get('channelSku') or '').strip().upper(), 'quantity': str(i.get('qty') or 1)} for i in lines],
                },
            )
            emit(warehouse.pk, 'tasks.changed', {'kind': 'held_unmapped_order', 'externalOrderId': ext_id})
            return response({'status': 'REJECTED', 'reason': f'SKU not mapped: {", ".join(unmapped)} (held in OMS-WMS)'}, 422)

        order_code = f'{account.platform[:2].upper()}-{ext_id}'[:80]
        idem_key = f'sim-{account.pk.hex[:10]}-{hashlib.sha256(ext_id.encode()).hexdigest()[:24]}'
        try:
            with transaction.atomic():
                wh_locked = Warehouse.objects.select_for_update().get(pk=warehouse.pk)
                create_res, _ = order_services.create(wh_locked, actor, {
                    'idempotencyKey': idem_key,
                    'code': order_code,
                    'customerName': customer_name,
                    'shipTo': ship_to,
                    'reference': f'CH-{channel_id}:{ext_id}'[:200],
                    'priority': 'express' if str(payload.get('paymentStatus') or '') == 'PAID' and len(grouped) == 1 else 'standard',
                    'allowPartial': False,
                    'lines': [{'skuId': sku_id, 'quantity': qty} for sku_id, qty in grouped.items()],
                })
                order_obj = Order.objects.get(pk=create_res['order']['id'])
                ChannelOrderLink.objects.create(
                    account=account,
                    external_order_id=ext_id,
                    order=order_obj,
                    external_status=str(payload.get('paymentStatus') or 'PAID')[:40],
                )
                order_services.command(
                    wh_locked, actor, order_obj.pk, 'allocate',
                    {'idempotencyKey': f'al-{idem_key[:70]}', 'expectedRevision': order_obj.revision},
                )
                if event_id:
                    WebhookReceipt.objects.get_or_create(
                        account=account, event_id=event_id,
                        defaults={
                            'event_type': event_type,
                            'payload_sha256': hashlib.sha256(raw_body).hexdigest(),
                            'result': {'status': 'ACCEPTED', 'orderId': str(order_obj.pk)},
                        },
                    )
        except IdentityError as err:
            err_code = str(err.detail.get('code', '')) if isinstance(err.detail, dict) else ''
            err_msg = str(err.detail.get('message', err)) if isinstance(err.detail, dict) else str(err)
            if err_code in {'INSUFFICIENT_STOCK', 'NO_STOCK', 'ALLOCATION_SHORTAGE'}:
                return response({'status': 'ALLOCATION_FAILED', 'reason': err_msg}, 409)
            return response({'status': 'REJECTED', 'reason': err_msg}, 409)

        return response({
            'status': 'ACCEPTED',
            'reason': f'Order {order_code} created & allocated in OMS-WMS ({len(grouped)} SKU line{"s" if len(grouped) > 1 else ""})',
            'orderId': str(order_obj.pk),
            'orderCode': order_code,
        }, 200)

    if event_type == 'order.cancelled':
        ext_id = str(payload.get('externalOrderId') or '').strip()
        reason = str(payload.get('reason') or 'Cancelled on channel')[:500]
        if not ext_id:
            return response({'status': 'REJECTED', 'reason': 'Missing externalOrderId'}, 400)
        link = ChannelOrderLink.objects.select_related('order').filter(account=account, external_order_id=ext_id).first()
        if not link:
            CancellationMarker.objects.get_or_create(
                account=account, external_order_id=ext_id,
                defaults={'reason': reason},
            )
            emit(warehouse.pk, 'tasks.changed', {'kind': 'cancellation_marker', 'externalOrderId': ext_id})
            return response({'status': 'ACCEPTED', 'reason': f'Pre-arrival cancellation marker saved for {ext_id}'}, 200)
        try:
            with transaction.atomic():
                wh_locked = Warehouse.objects.select_for_update().get(pk=warehouse.pk)
                order_obj = Order.objects.select_for_update().get(pk=link.order_id)
                order_services.command(
                    wh_locked, actor, order_obj.pk, 'cancel',
                    {'idempotencyKey': f'sim-cx-{event_id or uuid4().hex[:16]}'[:80], 'expectedRevision': order_obj.revision, 'reason': reason},
                )
        except IdentityError as err:
            err_msg = str(err.detail.get('message', err)) if isinstance(err.detail, dict) else str(err)
            return response({'status': 'REJECTED', 'reason': err_msg}, 409)
        return response({'status': 'ACCEPTED', 'reason': f'Order {ext_id} cancelled & stock released in OMS-WMS'}, 200)

    if event_type == 'return.created':
        ext_id = str(payload.get('externalOrderId') or '').strip()
        ret_id = str(payload.get('returnId') or '').strip() or f'RMA-{uuid4().hex[:8].upper()}'
        lines = payload.get('lines') or []
        if not ext_id or not lines:
            return response({'status': 'REJECTED', 'reason': 'Missing externalOrderId or return lines'}, 400)
        link = ChannelOrderLink.objects.select_related('order').filter(account=account, external_order_id=ext_id).first()
        if not link:
            return response({'status': 'REJECTED', 'reason': f'Order not found in OMS-WMS: {ext_id}'}, 404)
        mappings = {
            m.channel_sku.strip().upper(): m.master_sku
            for m in ChannelSkuMapping.objects.filter(account=account).select_related('master_sku')
        }
        resolved_lines = []
        for item in lines:
            ch_sku = str(item.get('channelSku') or '').strip().upper()
            master_sku = mappings.get(ch_sku)
            if not master_sku:
                return response({'status': 'REJECTED', 'reason': f'SKU not mapped: {ch_sku}'}, 422)
            resolved_lines.append((master_sku, stock.units(Decimal(str(item.get('qty') or 1))), str(item.get('reason') or '')))
        with transaction.atomic():
            ret_order = ReturnOrder.objects.create(
                warehouse=warehouse,
                order=link.order,
                code=ret_id[:80].upper(),
                carrier=f'Channel {channel_id} 3PL',
                tracking_reference=f'RT-{ext_id}'[:200],
                reason=(resolved_lines[0][2] or 'Channel return')[:500],
                created_by=actor,
            )
            for master_sku, qty_units, _ in resolved_lines:
                ReturnLine.objects.create(return_order=ret_order, sku=master_sku, received_qty=qty_units)
            AuditEvent.objects.create(actor=actor, action='return.received', target=str(ret_order.pk))
        emit(warehouse.pk, 'tasks.changed', {'kind': 'return_created', 'returnId': str(ret_order.pk)})
        return response({'status': 'ACCEPTED', 'reason': f'Return {ret_order.code} created in OMS-WMS (pending QC)'}, 200)

    if event_type == 'payment.updated':
        ext_id = str(payload.get('externalOrderId') or '').strip()
        p_status = str(payload.get('paymentStatus') or '').strip().upper()
        if not ext_id or p_status not in {'PAID', 'FAILED', 'EXPIRED'}:
            return response({'status': 'REJECTED', 'reason': 'Missing externalOrderId or invalid paymentStatus'}, 400)
        link = ChannelOrderLink.objects.select_related('order').filter(account=account, external_order_id=ext_id).first()
        if not link:
            return response({'status': 'REJECTED', 'reason': f'Order not found in OMS-WMS: {ext_id}'}, 404)
        link.external_status = p_status
        link.save(update_fields=['external_status'])
        if p_status in {'FAILED', 'EXPIRED'}:
            try:
                with transaction.atomic():
                    wh_locked = Warehouse.objects.select_for_update().get(pk=warehouse.pk)
                    order_obj = Order.objects.select_for_update().get(pk=link.order_id)
                    order_services.command(
                        wh_locked, actor, order_obj.pk, 'cancel',
                        {'idempotencyKey': f'sim-pay-{event_id or uuid4().hex[:16]}'[:80], 'expectedRevision': order_obj.revision, 'reason': f'Payment {p_status}'},
                    )
            except IdentityError:
                pass
        return response({'status': 'ACCEPTED', 'reason': f'Payment updated to {p_status} for {ext_id}'}, 200)

    if event_type == 'stock.snapshot':
        items = payload.get('items') or []
        if not isinstance(items, list):
            return response({'status': 'REJECTED', 'reason': 'Missing items list'}, 400)
        updated = 0
        now = timezone.now()
        for item in items:
            ch_sku = str(item.get('channelSku') or '').strip().upper()
            mapping = ChannelSkuMapping.objects.filter(account=account, channel_sku=ch_sku).first()
            if mapping:
                mapping.reported_channel_stock = stock.units(Decimal(str(item.get('quantity') or 0)))
                mapping.last_synced_at = now
                mapping.save(update_fields=['reported_channel_stock', 'last_synced_at'])
                updated += 1
        return response({'status': 'ACCEPTED', 'reason': f'Stock snapshot updated ({updated} mapped SKUs in OMS-WMS)'}, 200)

    return response({'status': 'REJECTED', 'reason': f'Unsupported X-Event-Type: {event_type}'}, 400)
