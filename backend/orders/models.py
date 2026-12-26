"""Order fulfillment references the inventory ledger; it never owns a second stock balance."""
import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q

from inventory.models import AppendOnly


class Order(models.Model):
    class Priority(models.TextChoices):
        STANDARD = 'standard', 'Standard'
        EXPRESS = 'express', 'Express'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    code = models.CharField(max_length=80)
    customer_name = models.CharField(max_length=150)
    ship_to = models.CharField(max_length=500)
    reference = models.CharField(max_length=200, blank=True)
    priority = models.CharField(max_length=12, choices=Priority.choices, default=Priority.STANDARD)
    sla_deadline = models.DateTimeField(null=True, blank=True)
    hold_expires_at = models.DateTimeField(null=True, blank=True)
    allow_partial = models.BooleanField(default=False)
    cancelled = models.BooleanField(default=False)
    revision = models.PositiveBigIntegerField(default=0)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse', 'code'], name='order_warehouse_code')]


class OrderLine(models.Model):
    order = models.ForeignKey(Order, related_name='lines', on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    quantity = models.BigIntegerField()

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['order', 'sku'], name='order_sku'),
            models.CheckConstraint(condition=Q(quantity__gt=0, quantity__lte=999999999999999), name='order_quantity_valid'),
        ]


class Shipment(models.Model):
    class Status(models.TextChoices):
        ALLOCATED = 'allocated', 'Allocated'
        PICKING = 'picking', 'Picking'
        PICKED = 'picked', 'Picked'
        PACKED = 'packed', 'Packed'
        DISPATCHED = 'dispatched', 'Dispatched'
        DELIVERED = 'delivered', 'Delivered'
        DELIVERY_FAILED = 'delivery_failed', 'Delivery failed'
        CANCELLED = 'cancelled', 'Cancelled'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    order = models.ForeignKey(Order, related_name='shipments', on_delete=models.PROTECT)
    status = models.CharField(max_length=20, choices=Status.choices, default=Status.ALLOCATED)
    package_count = models.PositiveIntegerField(default=0)
    carrier = models.CharField(max_length=150, blank=True)
    tracking_reference = models.CharField(max_length=200, blank=True)
    delivered_to = models.CharField(max_length=150, blank=True)
    delivery_reference = models.CharField(max_length=200, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    packed_at = models.DateTimeField(null=True)
    dispatched_at = models.DateTimeField(null=True)
    delivered_at = models.DateTimeField(null=True)


class Allocation(models.Model):
    shipment = models.ForeignKey(Shipment, related_name='allocations', on_delete=models.PROTECT)
    line = models.ForeignKey(OrderLine, related_name='allocations', on_delete=models.PROTECT)
    reservation = models.OneToOneField('inventory.Reservation', related_name='order_allocation', on_delete=models.PROTECT)


class DispatchDocument(AppendOnly):
    """Immutable goods-issue snapshot, exactly one per shipment (not a tax invoice)."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    shipment = models.OneToOneField(Shipment, related_name='document', on_delete=models.PROTECT)
    number = models.CharField(max_length=40, unique=True)
    transaction = models.OneToOneField('inventory.StockTransaction', on_delete=models.PROTECT)
    snapshot = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)


class OrderEvent(AppendOnly):
    order = models.ForeignKey(Order, related_name='events', on_delete=models.PROTECT)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    kind = models.CharField(max_length=30)
    idempotency_key = models.CharField(max_length=80)
    request_hash = models.CharField(max_length=64)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    reason = models.CharField(max_length=500, blank=True)
    revision = models.PositiveBigIntegerField()
    result = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['warehouse', 'idempotency_key'], name='order_idempotency'),
            models.UniqueConstraint(fields=['order', 'revision'], name='order_event_revision'),
        ]


class ReturnOrder(models.Model):
    class Kind(models.TextChoices):
        RETURN = 'return', '3PL return'
        CANCELLED = 'cancelled', 'Cancelled order'
        LOST = 'lost', 'Lost goods'

    class Status(models.TextChoices):
        RECEIVED = 'received', 'Received from 3PL'
        PENDING_APPROVAL = 'pending_approval', 'Pending manager approval'
        INSPECTED = 'inspected', 'Approved & posted'
        REJECTED = 'rejected', 'Rejected'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    warehouse = models.ForeignKey('identity.Warehouse', on_delete=models.PROTECT)
    order = models.ForeignKey(Order, null=True, blank=True, related_name='returns', on_delete=models.PROTECT)
    code = models.CharField(max_length=80)
    kind = models.CharField(max_length=15, choices=Kind.choices, default=Kind.RETURN)
    carrier = models.CharField(max_length=150, blank=True)
    tracking_reference = models.CharField(max_length=200, blank=True)
    reason = models.CharField(max_length=500, blank=True)
    status = models.CharField(max_length=20, choices=Status.choices, default=Status.RECEIVED)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='+')
    created_at = models.DateTimeField(auto_now_add=True)
    inspected_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    inspected_at = models.DateTimeField(null=True, blank=True)
    reviewed_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    reviewed_at = models.DateTimeField(null=True, blank=True)
    review_note = models.CharField(max_length=500, blank=True)
    restock_transaction = models.OneToOneField(
        'inventory.StockTransaction', null=True, blank=True, on_delete=models.PROTECT, related_name='return_order'
    )

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse', 'code'], name='return_warehouse_code')]


class ReturnLine(models.Model):
    return_order = models.ForeignKey(ReturnOrder, related_name='lines', on_delete=models.PROTECT)
    sku = models.ForeignKey('catalog.SKU', on_delete=models.PROTECT)
    received_qty = models.BigIntegerField()
    restock_qty = models.BigIntegerField(default=0)
    damaged_qty = models.BigIntegerField(default=0)
    lost_qty = models.BigIntegerField(default=0)
    qc_note = models.CharField(max_length=500, blank=True)
    destination_location = models.ForeignKey('inventory.Location', null=True, blank=True, on_delete=models.PROTECT)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['return_order', 'sku'], name='return_order_sku'),
            models.CheckConstraint(
                condition=Q(received_qty__gt=0, restock_qty__gte=0, damaged_qty__gte=0, lost_qty__gte=0),
                name='return_line_quantities_valid',
            ),
        ]
