from django.db import models
from inventory.models import AppendOnly
from django.conf import settings


class WarehouseEvent(AppendOnly):
    """Durable outbox. Rows commit with business data; readers see committed rows only."""
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    kind = models.CharField(max_length=40)
    payload = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=['warehouse', 'id'])]


class ShiftSignoff(AppendOnly):
    class Phase(models.TextChoices):
        OPENING = 'opening', 'Beginning of shift'
        CLOSING = 'closing', 'End of shift'

    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    shift_date = models.DateField()
    shift_code = models.CharField(max_length=40)
    phase = models.CharField(max_length=10, choices=Phase.choices)
    idempotency_key = models.CharField(max_length=80)
    request_hash = models.CharField(max_length=64)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    signed_at = models.DateTimeField(auto_now_add=True)
    note = models.CharField(max_length=500, blank=True)
    summary = models.JSONField()
    snapshot_hash = models.CharField(max_length=64)
    balance_count = models.PositiveIntegerField()
    ledger_cursor = models.PositiveBigIntegerField(default=0)
    opening_signoff = models.ForeignKey('self', null=True, on_delete=models.PROTECT, related_name='closing_signoffs')
    ledger_entry_count = models.PositiveIntegerField(default=0)
    ledger_delta = models.JSONField(default=dict)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['warehouse','shift_date','shift_code','phase'], name='shift_phase_once'),
            models.UniqueConstraint(fields=['warehouse','idempotency_key'], name='shift_idempotency'),
        ]
        indexes = [models.Index(fields=['warehouse','shift_date','shift_code'])]


class ShiftBalanceLine(AppendOnly):
    signoff = models.ForeignKey(ShiftSignoff, on_delete=models.PROTECT, related_name='balances')
    location = models.ForeignKey('inventory.Location', on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    on_hand = models.BigIntegerField()
    reserved = models.BigIntegerField()
    revision = models.PositiveBigIntegerField()

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['signoff','location','sku'], name='shift_balance_once'),
            models.CheckConstraint(condition=models.Q(on_hand__gte=0, reserved__gte=0, reserved__lte=models.F('on_hand')), name='shift_balance_valid'),
        ]
        indexes = [models.Index(fields=['signoff','location'])]
