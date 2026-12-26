"""Stock quantities are exact integer millionths of the SKU's base unit.

The integer representation avoids SQLite floating-point decimal aggregation.
Balances are projections; the append-only ledger is the source of stock history.
"""
import uuid
from django.conf import settings
from django.db import models
from django.db.models import F, Q


class Location(models.Model):
    class Kind(models.TextChoices):
        BIN = 'bin', 'Storage bin'
        RECEIVING = 'receiving', 'Receiving'
        TRANSIT = 'transit', 'Transit / staging'
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    code = models.CharField(max_length=120)
    kind = models.CharField(max_length=12, choices=Kind.choices)
    bin = models.OneToOneField('catalog.Bin', null=True, blank=True, on_delete=models.PROTECT)
    is_active = models.BooleanField(default=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['warehouse', 'code'], name='stock_location_code'),
            models.CheckConstraint(condition=(Q(kind='bin', bin__isnull=False) | Q(kind__in=['receiving','transit'], bin__isnull=True)), name='stock_location_kind_bin'),
        ]


class Balance(models.Model):
    location = models.ForeignKey(Location, on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    on_hand = models.BigIntegerField(default=0)
    reserved = models.BigIntegerField(default=0)
    revision = models.PositiveBigIntegerField(default=0)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['location','sku'], name='stock_balance_position'),
            models.CheckConstraint(condition=Q(on_hand__gte=0, reserved__gte=0, reserved__lte=F('on_hand')), name='stock_balance_valid'),
            models.CheckConstraint(condition=Q(on_hand__lte=999999999999999), name='stock_balance_max'),
        ]


class Receipt(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    code = models.CharField(max_length=80)
    supplier_reference = models.CharField(max_length=200, blank=True)
    status = models.CharField(max_length=10, default='draft', choices=[('draft','Draft'),('posted','Posted')])
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)
    posted_at = models.DateTimeField(null=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse','code'], name='receipt_warehouse_code')]


class ReceiptLine(models.Model):
    receipt = models.ForeignKey(Receipt, on_delete=models.PROTECT, related_name='lines')
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    quantity = models.BigIntegerField()

    class Meta:
        constraints = [models.UniqueConstraint(fields=['receipt','sku'], name='receipt_sku'),
                       models.CheckConstraint(condition=Q(quantity__gt=0), name='receipt_positive')]


class AppendOnlyQuerySet(models.QuerySet):
    def update(self, **kwargs):
        raise ValueError('Stock history is append-only. Post a correcting transaction.')
    def delete(self):
        raise ValueError('Stock history cannot be deleted.')


class AppendOnly(models.Model):
    objects = AppendOnlyQuerySet.as_manager()
    class Meta:
        abstract = True
    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError('Stock history is append-only.')
        return super().save(*args, **kwargs)
    def delete(self, *args, **kwargs):
        raise ValueError('Stock history cannot be deleted.')


class StockTransaction(AppendOnly):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    kind = models.CharField(max_length=20)
    idempotency_key = models.CharField(max_length=80)
    request_hash = models.CharField(max_length=64)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    reason = models.CharField(max_length=500)
    reference = models.CharField(max_length=200, blank=True)
    receipt = models.OneToOneField(Receipt, null=True, on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse','idempotency_key'], name='stock_idempotency')]


class LedgerEntry(AppendOnly):
    transaction = models.ForeignKey(StockTransaction, on_delete=models.PROTECT, related_name='entries')
    balance = models.ForeignKey(Balance, on_delete=models.PROTECT)
    on_hand_delta = models.BigIntegerField()
    reserved_delta = models.BigIntegerField()
    on_hand_after = models.BigIntegerField()
    reserved_after = models.BigIntegerField()
    revision = models.PositiveBigIntegerField()

    class Meta:
        constraints = [models.UniqueConstraint(fields=['balance','revision'], name='ledger_balance_revision')]
        indexes = [models.Index(fields=['balance','id'])]


class Reservation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    balance = models.ForeignKey(Balance, on_delete=models.PROTECT)
    quantity = models.BigIntegerField()
    order_reference = models.CharField(max_length=200)
    status = models.CharField(max_length=12, default='active', choices=[('active','Active'),('released','Released'),('consumed','Consumed')])
    created_transaction = models.ForeignKey(StockTransaction, on_delete=models.PROTECT, related_name='created_reservations')
    released_transaction = models.ForeignKey(StockTransaction, null=True, on_delete=models.PROTECT, related_name='+')

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(quantity__gt=0), name='reservation_positive')]


class PickTask(models.Model):
    """One whole-reservation pick. Orders manage assignment and completion."""
    reservation = models.OneToOneField(Reservation, on_delete=models.PROTECT)
    bin = models.ForeignKey('catalog.Bin', on_delete=models.PROTECT)
    status = models.CharField(max_length=12, default='pending', choices=[('pending','Pending'),('cancelled','Cancelled'),('completed','Completed')])
    assigned_to = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name='+')
    completed_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name='+')
    completed_at = models.DateTimeField(null=True)
    revision = models.PositiveBigIntegerField(default=1)


class BinEvent(AppendOnly):
    bin = models.ForeignKey('catalog.Bin', on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    action = models.CharField(max_length=20)
    status = models.CharField(max_length=15)
    reason = models.CharField(max_length=500)
    created_at = models.DateTimeField(auto_now_add=True)


class OpeningBalanceBatch(models.Model):
    class Status(models.TextChoices):
        DRAFT = 'draft', 'Draft'
        RECONCILED = 'reconciled', 'Reconciled'
        POSTED = 'posted', 'Posted'
        CANCELLED = 'cancelled', 'Cancelled'

    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    code = models.CharField(max_length=80)
    status = models.CharField(max_length=12, choices=Status.choices, default=Status.DRAFT)
    source_filename = models.CharField(max_length=255)
    source_sha256 = models.CharField(max_length=64)
    content_sha256 = models.CharField(max_length=64, blank=True)
    line_count = models.PositiveIntegerField(default=0)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    reconciled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name='+')
    reconciled_at = models.DateTimeField(null=True)
    posted_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name='+')
    posted_at = models.DateTimeField(null=True)
    cancelled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name='+')
    cancelled_at = models.DateTimeField(null=True)
    transaction = models.OneToOneField('inventory.StockTransaction', null=True, on_delete=models.PROTECT, related_name='opening_batch')

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse','code'], name='opening_batch_warehouse_code')]
        indexes = [models.Index(fields=['warehouse','status','created_at'])]


class OpeningBalanceLine(models.Model):
    batch = models.ForeignKey(OpeningBalanceBatch, on_delete=models.PROTECT, related_name='lines')
    location = models.ForeignKey(Location, on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    quantity = models.BigIntegerField()

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['batch','location','sku'], name='opening_line_position_sku'),
            models.CheckConstraint(condition=Q(quantity__gte=0), name='opening_line_nonnegative'),
        ]


class StockPolicy(models.Model):
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    safety_stock = models.BigIntegerField(default=0)
    reorder_point = models.BigIntegerField(default=0)
    target_stock = models.BigIntegerField(default=0)
    lead_time_days = models.PositiveIntegerField(default=0)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='+')
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['warehouse', 'sku'], name='stock_policy_warehouse_sku'),
            models.CheckConstraint(
                condition=Q(safety_stock__gte=0, reorder_point__gte=0, target_stock__gte=0),
                name='stock_policy_nonnegative',
            ),
        ]


class CycleCountProposal(models.Model):
    """Maker-checker variance proposal submitted by staff (Blind Cycle Count / Picking Shortage — AD-6, NFR-10)."""
    class Status(models.TextChoices):
        PENDING = 'pending', 'Pending manager approval'
        APPROVED = 'approved', 'Approved'
        REJECTED = 'rejected', 'Rejected'

    class Source(models.TextChoices):
        CYCLE_COUNT = 'cycle_count', 'Blind cycle count'
        PICKING_SHORTAGE = 'picking_shortage', 'Picking shortage'

    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    location = models.ForeignKey(Location, on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    system_qty = models.BigIntegerField()
    counted_qty = models.BigIntegerField()
    variance_qty = models.BigIntegerField()
    source = models.CharField(max_length=24, choices=Source.choices, default=Source.CYCLE_COUNT)
    reason = models.CharField(max_length=500, blank=True)
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.PENDING)
    submitted_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='+')
    reviewed_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    adjustment_transaction = models.ForeignKey(StockTransaction, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    reviewed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=['warehouse', 'status', 'created_at'], name='inv_ccprop_wh_st_idx'),
        ]


class SlottingSchedule(models.Model):
    """Per-warehouse passive weekly ABC re-slotting schedule (off-peak automation)."""
    warehouse = models.OneToOneField('identity.Warehouse', on_delete=models.PROTECT, related_name='slotting_schedule')
    enabled = models.BooleanField(default=True)
    day_of_week = models.PositiveSmallIntegerField(default=6)  # 0=Mon .. 6=Sun
    hour = models.PositiveSmallIntegerField(default=2)         # 0..23 (default 02:00 off-peak)
    last_run_at = models.DateTimeField(null=True, blank=True)
    last_run_mode = models.CharField(max_length=16, blank=True, default='')
    last_optimized_skus = models.PositiveIntegerField(default=0)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(day_of_week__gte=0, day_of_week__lte=6), name='slotting_sched_dow_valid'),
            models.CheckConstraint(condition=Q(hour__gte=0, hour__lte=23), name='slotting_sched_hour_valid'),
        ]
