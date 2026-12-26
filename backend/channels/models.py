"""Multi-channel marketplace accounts, SKU mappings, webhook dedupe, and outbound sync queue."""
import secrets
import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q
from django.utils import timezone


def default_webhook_secret():
    return secrets.token_hex(32)


class ChannelAccount(models.Model):
    class Platform(models.TextChoices):
        TIKTOK = 'tiktok', 'TikTok Shop'
        SHOPEE = 'shopee', 'Shopee'
        LAZADA = 'lazada', 'Lazada'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT, related_name='channel_accounts')
    platform = models.CharField(max_length=20, choices=Platform.choices)
    shop_id = models.CharField(max_length=120)
    shop_name = models.CharField(max_length=150)
    webhook_secret = models.CharField(max_length=128, default=default_webhook_secret)
    api_endpoint = models.URLField(max_length=300, blank=True)
    rate_limit_per_minute = models.PositiveIntegerField(default=60)
    auto_allocate = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['warehouse', 'platform', 'shop_id'], name='channel_account_unique_shop'),
            models.CheckConstraint(condition=Q(rate_limit_per_minute__gte=1), name='channel_rate_limit_positive'),
        ]


class ChannelSkuMapping(models.Model):
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='sku_mappings')
    channel_sku = models.CharField(max_length=120)
    master_sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT, related_name='channel_mappings')
    reported_channel_stock = models.BigIntegerField(default=0)
    last_synced_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['account', 'channel_sku'], name='channel_sku_unique_per_account'),
            models.CheckConstraint(condition=Q(reported_channel_stock__gte=0), name='channel_reported_stock_nonneg'),
        ]


class ChannelOrderLink(models.Model):
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='order_links')
    external_order_id = models.CharField(max_length=120)
    order = models.OneToOneField('orders.Order', on_delete=models.PROTECT, related_name='channel_link')
    external_status = models.CharField(max_length=40, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['account', 'external_order_id'], name='channel_external_order_once'),
        ]


class WebhookReceipt(models.Model):
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='webhook_receipts')
    event_id = models.CharField(max_length=150)
    event_type = models.CharField(max_length=40)
    payload_sha256 = models.CharField(max_length=64)
    result = models.JSONField(default=dict)
    received_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['account', 'event_id'], name='channel_webhook_event_once'),
        ]


class ChannelSyncJob(models.Model):
    class Kind(models.TextChoices):
        ATP = 'atp', 'ATP inventory sync'
        STATUS = 'status', 'Order status sync'

    class Status(models.TextChoices):
        PENDING = 'pending', 'Pending'
        SUCCEEDED = 'succeeded', 'Succeeded'
        FAILED = 'failed', 'Failed'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='sync_jobs')
    kind = models.CharField(max_length=12, choices=Kind.choices)
    sku = models.ForeignKey('catalog.SKU', null=True, blank=True, on_delete=models.PROTECT)
    order = models.ForeignKey('orders.Order', null=True, blank=True, on_delete=models.PROTECT)
    payload = models.JSONField()
    status = models.CharField(max_length=12, choices=Status.choices, default=Status.PENDING)
    attempt_count = models.PositiveIntegerField(default=0)
    max_attempts = models.PositiveIntegerField(default=5)
    next_attempt_at = models.DateTimeField(default=timezone.now)
    last_error = models.CharField(max_length=500, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        indexes = [
            models.Index(fields=['status', 'next_attempt_at'], name='channels_ch_status_353294_idx'),
            models.Index(fields=['account', 'status'], name='channels_ch_account_b52777_idx'),
        ]


class CancellationMarker(models.Model):
    """Records a cancellation webhook that arrived before the corresponding order (AD-2a B03)."""
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='cancellation_markers')
    external_order_id = models.CharField(max_length=120)
    reason = models.CharField(max_length=500, blank=True)
    received_at = models.DateTimeField(auto_now_add=True)
    consumed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['account', 'external_order_id'], name='channel_cancel_marker_unique'),
        ]


class HeldUnmappedOrder(models.Model):
    """Holds an incoming marketplace order with unmapped channel SKU(s) until mapped (AD-1a / AD-7a)."""
    class Status(models.TextChoices):
        HELD = 'held', 'Held (unmapped SKU)'
        RELEASED = 'released', 'Released'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    account = models.ForeignKey(ChannelAccount, on_delete=models.PROTECT, related_name='held_orders')
    event_id = models.CharField(max_length=150)
    external_order_id = models.CharField(max_length=120)
    customer_name = models.CharField(max_length=150)
    ship_to = models.CharField(max_length=500)
    priority = models.CharField(max_length=12, default='standard')
    external_status = models.CharField(max_length=40, blank=True)
    payload_lines = models.JSONField(default=list)
    status = models.CharField(max_length=12, choices=Status.choices, default=Status.HELD)
    released_order = models.ForeignKey('orders.Order', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    released_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['account', 'external_order_id'], name='channel_held_order_unique'),
        ]
