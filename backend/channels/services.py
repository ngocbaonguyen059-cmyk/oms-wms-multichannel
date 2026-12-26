"""Marketplace webhook ingestion, SKU mapping, ATP/status sync retry engine, and reconciliation."""
from collections import deque
from datetime import timedelta
from decimal import Decimal
import hashlib
import json
import logging
from threading import Lock
import time
import urllib.request

from django.db import transaction
from django.utils import timezone

from identity.errors import IdentityError
from identity.models import AuditEvent, Warehouse
from inventory import services as stock
from inventory.models import Balance, StockPolicy
from inventory.serializers import Quantity
from orders import services as order_services
from orders.models import Order
from orders.presentation import order_data
from .adapters.base import compute_hmac_sha256
from .adapters.registry import get_adapter
from .models import CancellationMarker, ChannelAccount, ChannelOrderLink, ChannelSkuMapping, ChannelSyncJob, HeldUnmappedOrder, WebhookReceipt

logger = logging.getLogger('operations')

RETRY_BACKOFF_SECONDS = [1, 2, 4, 8, 16]


class ChannelRateLimiter:
    """Sliding 60-second per-account API call ceiling (NFR-20)."""
    def __init__(self, window_seconds=60):
        self.window_seconds = window_seconds
        self._lock = Lock()
        self._calls = {}

    def allow(self, account_id, limit_per_minute, *, now=None):
        current = time.monotonic() if now is None else float(now)
        key = str(account_id)
        with self._lock:
            bucket = self._calls.setdefault(key, deque())
            cutoff = current - self.window_seconds
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= max(1, int(limit_per_minute)):
                return False
            bucket.append(current)
            return True

    def reset(self):
        with self._lock:
            self._calls.clear()


rate_limiter = ChannelRateLimiter()


def warehouse_atp_units(warehouse, sku_id):
    """Exact ATP in integer millionths: eligible unreserved - safety_stock (FR-05)."""
    balances = Balance.objects.filter(
        location__warehouse=warehouse, sku_id=sku_id,
    ).select_related('location__bin')
    raw_available = sum(
        b.on_hand - b.reserved for b in balances if stock.eligible(b.location)
    )
    policy = StockPolicy.objects.filter(warehouse=warehouse, sku_id=sku_id).first()
    safety = policy.safety_stock if policy else 0
    return max(0, raw_available - safety)


def _mock_channel_push(account, kind, payload):
    """Format outbound sync payloads for the standalone Mock Sales Channels tool (/mock-channels/:id/*)."""
    base = account.api_endpoint.rstrip('/')
    if kind == ChannelSyncJob.Kind.ATP:
        items = []
        if isinstance(payload.get('stock_list'), list):
            for s in payload['stock_list']:
                items.append({'channelSku': s.get('model_sku', ''), 'available': float(s.get('normal_stock', 0))})
        elif isinstance(payload.get('sku_updates'), list):
            for s in payload['sku_updates']:
                items.append({'channelSku': s.get('SellerSku', ''), 'available': float(s.get('SellableQuantity', 0))})
        elif isinstance(payload.get('skus'), list):
            for s in payload['skus']:
                sku_code = s.get('seller_sku') or s.get('SellerSku') or ''
                avail = s.get('available_stock') if 'available_stock' in s else s.get('Quantity', 0)
                items.append({'channelSku': sku_code, 'available': float(avail)})
        url = f'{base}/stock' if not base.endswith('/stock') else base
        body = {'items': [i for i in items if i['channelSku']]}
    else:
        ext_id = payload.get('ordersn') or payload.get('order_id') or payload.get('order_number') or ''
        raw_status = str(payload.get('order_status') or payload.get('status') or 'RESERVED').upper()
        status_map = {
            'NEW': 'RESERVED', 'ALLOCATED': 'RESERVED', 'PICKING': 'RESERVED', 'PICKED': 'RESERVED',
            'PACKED': 'PACKED', 'DISPATCHED': 'HANDED_OVER', 'PARTIALLY_DISPATCHED': 'HANDED_OVER',
            'DELIVERED': 'HANDED_OVER', 'CANCELLED': 'CANCELLED', 'PARTIALLY_CANCELLED': 'CANCELLED',
        }
        tracking = payload.get('tracking_no') or payload.get('tracking_number') or payload.get('tracking_code') or ''
        url = f'{base}/order-status' if not base.endswith('/order-status') else base
        body = {'externalOrderId': ext_id, 'status': status_map.get(raw_status, 'RESERVED')}
        if tracking:
            body['trackingNumber'] = tracking
    return url, body


def default_transport(account, kind, payload):
    """Send outbound sync payload to configured API endpoint, or simulate success in local mode."""
    if not account.api_endpoint:
        return {'mode': 'local_simulated', 'ok': True}
    if '/mock-channels/' in account.api_endpoint:
        url, body = _mock_channel_push(account, kind, payload)
        raw = json.dumps(body, separators=(',', ':')).encode('utf-8')
        req = urllib.request.Request(
            url, data=raw, method='POST',
            headers={'Content-Type': 'application/json', 'X-OMS-Sync-Kind': kind},
        )
        with urllib.request.urlopen(req, timeout=11) as resp:
            if resp.status >= 400:
                raise RuntimeError(f'Mock channel API returned HTTP {resp.status}')
            return {'status': resp.status}
    raw = json.dumps(payload, separators=(',', ':'), sort_keys=True).encode('utf-8')
    sig = compute_hmac_sha256(account.webhook_secret, raw)
    req = urllib.request.Request(
        account.api_endpoint,
        data=raw,
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'X-OMS-Signature': sig,
            'X-OMS-Sync-Kind': kind,
        },
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        if resp.status >= 400:
            raise RuntimeError(f'Channel API returned HTTP {resp.status}')
        return {'status': resp.status}


def enqueue_atp_sync(warehouse, sku):
    """Enqueue immediate ATP push jobs for every active channel mapped to (warehouse, sku) (FR-08, FR-10)."""
    mappings = list(
        ChannelSkuMapping.objects.filter(
            account__warehouse=warehouse, account__is_active=True, master_sku=sku,
        ).select_related('account')
    )
    if not mappings:
        return []
    atp_units = warehouse_atp_units(warehouse, sku.pk)
    atp_str = stock.quantity(atp_units)
    jobs = []
    for mapping in mappings:
        adapter = get_adapter(mapping.account.platform)
        body = adapter.build_atp_payload(mapping.account, mapping.channel_sku, atp_str)
        job = ChannelSyncJob.objects.create(
            account=mapping.account,
            kind=ChannelSyncJob.Kind.ATP,
            sku=sku,
            payload={'body': body, 'mappingId': mapping.pk, 'atpUnits': atp_units},
        )
        jobs.append(job)
    return jobs


def enqueue_status_sync(order):
    """Enqueue outbound fulfillment status sync for a channel-linked order (FR-11)."""
    link = ChannelOrderLink.objects.select_related('account').filter(order=order, account__is_active=True).first()
    if not link:
        return None
    snapshot = order_data(order)
    latest_ship = snapshot['shipments'][-1] if snapshot['shipments'] else {}
    adapter = get_adapter(link.account.platform)
    body = adapter.build_status_payload(
        link.account,
        link.external_order_id,
        snapshot['status'],
        carrier=latest_ship.get('carrier', ''),
        tracking_reference=latest_ship.get('trackingReference', ''),
    )
    return ChannelSyncJob.objects.create(
        account=link.account,
        kind=ChannelSyncJob.Kind.STATUS,
        order=order,
        payload={'body': body, 'linkId': link.pk, 'internalStatus': snapshot['status']},
    )


def process_due_sync_jobs(*, warehouse=None, account=None, transport=None, now=None, rate_now=None, fast_forward=False):
    """Run due outbound sync jobs with 1s->16s exponential backoff (NFR-05) and per-channel rate ceiling (NFR-20)."""
    current = timezone.now() if now is None else now
    send = transport or default_transport
    qs = ChannelSyncJob.objects.filter(
        status=ChannelSyncJob.Status.PENDING,
        account__is_active=True,
    ).select_related('account').order_by('next_attempt_at', 'created_at')
    if not fast_forward:
        qs = qs.filter(next_attempt_at__lte=current)
    if warehouse is not None:
        qs = qs.filter(account__warehouse=warehouse)
    if account is not None:
        qs = qs.filter(account=account)

    counts = {'processed': 0, 'succeeded': 0, 'retrying': 0, 'failed': 0, 'rateLimited': 0}
    for job in list(qs[:200]):
        if not rate_limiter.allow(job.account_id, job.account.rate_limit_per_minute, now=rate_now):
            job.next_attempt_at = current + timedelta(seconds=60)
            job.last_error = 'Deferred by channel API rate limit ceiling.'
            job.save(update_fields=['next_attempt_at', 'last_error', 'updated_at'])
            counts['rateLimited'] += 1
            continue

        counts['processed'] += 1
        try:
            send(job.account, job.kind, job.payload.get('body', job.payload))
        except Exception as exc:
            job.attempt_count += 1
            job.last_error = str(exc)[:500]
            if job.attempt_count >= job.max_attempts:
                job.status = ChannelSyncJob.Status.FAILED
                counts['failed'] += 1
            else:
                delay = RETRY_BACKOFF_SECONDS[min(job.attempt_count - 1, len(RETRY_BACKOFF_SECONDS) - 1)]
                job.next_attempt_at = current + timedelta(seconds=delay)
                counts['retrying'] += 1
            job.save(update_fields=['status', 'attempt_count', 'next_attempt_at', 'last_error', 'updated_at'])
            continue

        job.status = ChannelSyncJob.Status.SUCCEEDED
        job.last_error = ''
        job.save(update_fields=['status', 'last_error', 'updated_at'])
        if job.kind == ChannelSyncJob.Kind.ATP and 'mappingId' in job.payload:
            ChannelSkuMapping.objects.filter(pk=job.payload['mappingId']).update(
                reported_channel_stock=int(job.payload.get('atpUnits', 0)),
                last_synced_at=current,
            )
        elif job.kind == ChannelSyncJob.Kind.STATUS and 'linkId' in job.payload:
            ChannelOrderLink.objects.filter(pk=job.payload['linkId']).update(
                external_status=str(job.payload.get('internalStatus', '')).upper(),
            )
        counts['succeeded'] += 1
    return counts


@transaction.atomic
def release_held_orders(account):
    """Auto-release HELD_UNMAPPED orders once all their channel SKUs are mapped (AD-7a)."""
    held_rows = list(
        HeldUnmappedOrder.objects.select_for_update().filter(
            account=account, status=HeldUnmappedOrder.Status.HELD,
        ).order_by('created_at')
    )
    if not held_rows:
        return []
    mappings = {
        m.channel_sku.strip().upper(): m.master_sku
        for m in ChannelSkuMapping.objects.filter(account=account).select_related('master_sku')
    }
    warehouse = Warehouse.objects.select_for_update().get(pk=account.warehouse_id)
    actor = account.created_by
    released_orders = []
    for held in held_rows:
        grouped = {}
        all_mapped = True
        for item in (held.payload_lines or []):
            ch_sku = str(item.get('channelSku') or '').strip().upper()
            master_sku = mappings.get(ch_sku)
            if not master_sku:
                all_mapped = False
                break
            qty = Decimal(Quantity(positive=True).run_validation(item.get('quantity') or '1'))
            grouped[master_sku.pk] = grouped.get(master_sku.pk, Decimal('0')) + qty
        if not all_mapped or not grouped:
            continue
        existing_link = ChannelOrderLink.objects.filter(account=account, external_order_id=held.external_order_id).first()
        if existing_link:
            held.status = HeldUnmappedOrder.Status.RELEASED
            held.released_order = existing_link.order
            held.released_at = timezone.now()
            held.save(update_fields=['status', 'released_order', 'released_at'])
            continue
        order_code = f'{account.platform.upper()}-{held.external_order_id}'[:80]
        idem_key = f'wh-{account.pk.hex[:12]}-{hashlib.sha256(held.external_order_id.encode()).hexdigest()[:24]}'
        create_res, _ = order_services.create(warehouse, actor, {
            'idempotencyKey': idem_key,
            'code': order_code,
            'customerName': held.customer_name[:150],
            'shipTo': held.ship_to[:500],
            'reference': f'{account.platform}:{held.external_order_id}'[:200],
            'priority': held.priority or 'standard',
            'allowPartial': False,
            'lines': [{'skuId': sku_id, 'quantity': qty} for sku_id, qty in grouped.items()],
        })
        order_obj = Order.objects.get(pk=create_res['order']['id'])
        ChannelOrderLink.objects.create(
            account=account, external_order_id=held.external_order_id, order=order_obj,
            external_status=held.external_status[:40],
        )
        if account.auto_allocate:
            try:
                with transaction.atomic():
                    order_services.command(
                        warehouse, actor, order_obj.pk, 'allocate',
                        {'idempotencyKey': f'al-{idem_key[:70]}', 'expectedRevision': order_obj.revision},
                    )
            except IdentityError:
                pass  # Insufficient ATP -> stays draft/backorder cleanly without rolling back mapping
        held.status = HeldUnmappedOrder.Status.RELEASED
        held.released_order = order_obj
        held.released_at = timezone.now()
        held.save(update_fields=['status', 'released_order', 'released_at'])
        released_orders.append(str(order_obj.pk))
    return released_orders


@transaction.atomic
def ingest_webhook(account, raw_body, headers, *, hold_unmapped=False):
    """Verify HMAC signature, filter duplicate events/orders, check cancellation markers, map SKUs, and apply lifecycle."""
    if not account.is_active:
        raise IdentityError('CHANNEL_INACTIVE', 'This marketplace channel account is disabled.', 403)
    adapter = get_adapter(account.platform)
    if not adapter.verify_signature(account.webhook_secret, raw_body, headers):
        raise IdentityError('INVALID_SIGNATURE', 'Webhook signature verification failed.', 401)
    try:
        payload = json.loads(raw_body.decode('utf-8'))
    except Exception as exc:
        raise IdentityError('INVALID_JSON', 'Webhook body must be valid UTF-8 JSON.') from exc
    if not isinstance(payload, dict):
        raise IdentityError('INVALID_JSON', 'Webhook body must be a JSON object.')

    parsed = adapter.parse_webhook(payload)
    if not parsed['externalOrderId']:
        raise IdentityError('MISSING_ORDER_ID', 'Webhook payload is missing the external order ID.')

    if not hold_unmapped:
        hdr_val = ''
        for k, v in (headers or {}).items():
            if str(k).lower() == 'x-oms-hold-unmapped':
                hdr_val = str(v).strip().lower()
                break
        hold_unmapped = hdr_val in {'1', 'true', 'yes'}

    warehouse = Warehouse.objects.select_for_update().get(pk=account.warehouse_id)
    payload_sha = hashlib.sha256(raw_body).hexdigest()

    existing_receipt = WebhookReceipt.objects.filter(account=account, event_id=parsed['eventId']).first()
    if existing_receipt:
        if existing_receipt.payload_sha256 != payload_sha:
            raise IdentityError('IDEMPOTENCY_CONFLICT', 'Webhook event ID was already received with a different payload.', 409)
        return {**existing_receipt.result, 'replayed': True}, True

    actor = account.created_by
    event_type = parsed['eventType']
    ext_order_id = parsed['externalOrderId']

    if event_type == 'order_created':
        # Pre-arrival cancellation marker check (AD-2a B03)
        marker = CancellationMarker.objects.filter(
            account=account, external_order_id=ext_order_id, consumed_at__isnull=True,
        ).first()
        if marker:
            marker.consumed_at = timezone.now()
            marker.save(update_fields=['consumed_at'])
            res = {
                'status': 'rejected_cancellation_marker',
                'externalOrderId': ext_order_id,
                'reason': marker.reason or 'Pre-arrival cancellation marker received earlier.',
                'eventType': event_type,
            }
            WebhookReceipt.objects.create(
                account=account, event_id=parsed['eventId'], event_type=event_type,
                payload_sha256=payload_sha, result=res,
            )
            AuditEvent.objects.create(actor=actor, action='channel.webhook_cancel_marker_consumed', target=f'{account.platform}:{ext_order_id}')
            return {**res, 'replayed': False}, False

        existing_link = ChannelOrderLink.objects.select_related('order').filter(
            account=account, external_order_id=ext_order_id,
        ).first()
        if existing_link:
            res = {'orderId': str(existing_link.order_id), 'externalOrderId': ext_order_id, 'eventType': event_type}
            WebhookReceipt.objects.create(
                account=account, event_id=parsed['eventId'], event_type=event_type,
                payload_sha256=payload_sha, result=res,
            )
            return {**res, 'replayed': True}, True

        if not parsed['items']:
            raise IdentityError('EMPTY_ITEMS', 'Marketplace order webhook contains no line items.')

        mappings = {
            m.channel_sku.strip().upper(): m.master_sku
            for m in ChannelSkuMapping.objects.filter(account=account).select_related('master_sku')
        }
        grouped_lines = {}
        missing_skus = []
        for item in parsed['items']:
            channel_sku = item['channelSku'].strip().upper()
            master_sku = mappings.get(channel_sku)
            if not master_sku:
                missing_skus.append(channel_sku)
                continue
            qty = Decimal(Quantity(positive=True).run_validation(item['quantity']))
            grouped_lines[master_sku.pk] = grouped_lines.get(master_sku.pk, Decimal('0')) + qty

        if missing_skus:
            if not hold_unmapped:
                raise IdentityError('UNMAPPED_SKU', f'Channel SKU {missing_skus[0]!r} is not mapped to a Master SKU.')
            held, _ = HeldUnmappedOrder.objects.get_or_create(
                account=account,
                external_order_id=ext_order_id,
                defaults={
                    'event_id': parsed['eventId'],
                    'customer_name': parsed['customerName'][:150],
                    'ship_to': parsed['shipTo'][:500],
                    'priority': parsed['priority'],
                    'external_status': parsed['externalStatus'][:40],
                    'payload_lines': parsed['items'],
                },
            )
            res = {
                'heldOrderId': str(held.pk),
                'externalOrderId': ext_order_id,
                'status': 'held_unmapped',
                'unmappedSkus': missing_skus,
                'eventType': event_type,
            }
            WebhookReceipt.objects.create(
                account=account, event_id=parsed['eventId'], event_type=event_type,
                payload_sha256=payload_sha, result=res,
            )
            AuditEvent.objects.create(actor=actor, action='channel.webhook_held_unmapped', target=f'{account.platform}:{ext_order_id}')
            return {**res, 'replayed': False}, False

        order_code = f'{account.platform.upper()}-{ext_order_id}'[:80]
        idem_key = f'wh-{account.pk.hex[:12]}-{hashlib.sha256(ext_order_id.encode()).hexdigest()[:24]}'
        create_res, _ = order_services.create(warehouse, actor, {
            'idempotencyKey': idem_key,
            'code': order_code,
            'customerName': parsed['customerName'][:150],
            'shipTo': parsed['shipTo'][:500],
            'reference': f'{account.platform}:{ext_order_id}'[:200],
            'priority': parsed['priority'],
            'allowPartial': False,
            'lines': [{'skuId': sku_id, 'quantity': qty} for sku_id, qty in grouped_lines.items()],
        })
        order_obj = Order.objects.get(pk=create_res['order']['id'])
        ChannelOrderLink.objects.create(
            account=account, external_order_id=ext_order_id, order=order_obj,
            external_status=parsed['externalStatus'][:40],
        )
        if account.auto_allocate:
            alloc_res, _ = order_services.command(
                warehouse, actor, order_obj.pk, 'allocate',
                {'idempotencyKey': f'al-{idem_key[:70]}', 'expectedRevision': order_obj.revision},
            )
            create_res = alloc_res
        res = {
            'orderId': str(order_obj.pk),
            'orderCode': order_obj.code,
            'externalOrderId': ext_order_id,
            'status': create_res['order']['status'],
            'eventType': event_type,
        }
    elif event_type == 'order_cancelled':
        link = ChannelOrderLink.objects.select_related('order').filter(
            account=account, external_order_id=ext_order_id,
        ).first()
        if not link:
            # AD-2a B03: Save pre-arrival cancellation marker so late-arriving order is rejected immediately
            CancellationMarker.objects.get_or_create(
                account=account,
                external_order_id=ext_order_id,
                defaults={'reason': parsed['reason'][:500]},
            )
            res = {
                'externalOrderId': ext_order_id,
                'status': 'cancellation_marker_recorded',
                'eventType': event_type,
            }
        else:
            order_obj = link.order
            if not order_obj.cancelled:
                cancel_key = f'cx-{account.pk.hex[:12]}-{hashlib.sha256(parsed["eventId"].encode()).hexdigest()[:24]}'
                order_services.command(
                    warehouse, actor, order_obj.pk, 'cancel',
                    {'idempotencyKey': cancel_key, 'expectedRevision': order_obj.revision, 'reason': parsed['reason'][:500]},
                )
            link.external_status = 'CANCELLED'
            link.save(update_fields=['external_status'])
            res = {
                'orderId': str(order_obj.pk),
                'externalOrderId': ext_order_id,
                'status': 'cancelled',
                'eventType': event_type,
            }
    else:
        link = ChannelOrderLink.objects.select_related('order').filter(
            account=account, external_order_id=ext_order_id,
        ).first()
        if not link:
            raise IdentityError('ORDER_NOT_FOUND', f'External order {ext_order_id!r} is not linked in this warehouse.', 404)
        link.external_status = parsed['externalStatus'][:40]
        link.save(update_fields=['external_status'])
        res = {
            'orderId': str(link.order_id),
            'externalOrderId': ext_order_id,
            'externalStatus': link.external_status,
            'eventType': event_type,
        }

    WebhookReceipt.objects.create(
        account=account, event_id=parsed['eventId'], event_type=event_type,
        payload_sha256=payload_sha, result=res,
    )
    AuditEvent.objects.create(actor=actor, action=f'channel.webhook_{event_type}', target=f'{account.platform}:{ext_order_id}')
    return {**res, 'replayed': False}, False


def reconciliation_report(warehouse):
    """Compare physical warehouse ATP vs last synced marketplace stock per mapped SKU (FR-25)."""
    mappings = list(
        ChannelSkuMapping.objects.filter(account__warehouse=warehouse, account__is_active=True)
        .select_related('account', 'master_sku__unit')
        .order_by('account__platform', 'account__shop_name', 'channel_sku')
    )
    atp_cache = {}
    items = []
    mismatches = 0
    for m in mappings:
        if m.master_sku_id not in atp_cache:
            atp_cache[m.master_sku_id] = warehouse_atp_units(warehouse, m.master_sku_id)
        wh_atp = atp_cache[m.master_sku_id]
        delta = wh_atp - m.reported_channel_stock
        matched = delta == 0
        if not matched:
            mismatches += 1
        items.append({
            'mappingId': m.pk,
            'accountId': str(m.account_id),
            'platform': m.account.platform,
            'shopName': m.account.shop_name,
            'channelSku': m.channel_sku,
            'masterSkuId': m.master_sku_id,
            'masterSkuCode': m.master_sku.code,
            'unit': m.master_sku.unit.code,
            'warehouseAtp': stock.quantity(wh_atp),
            'channelStock': stock.quantity(m.reported_channel_stock),
            'delta': stock.quantity(delta),
            'matched': matched,
            'lastSyncedAt': m.last_synced_at.isoformat() if m.last_synced_at else None,
        })
    return {
        'warehouseId': warehouse.pk,
        'totalMapped': len(items),
        'mismatchCount': mismatches,
        'consistent': mismatches == 0,
        'items': items,
    }
