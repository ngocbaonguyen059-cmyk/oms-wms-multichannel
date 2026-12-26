from threading import Condition

from django.db import transaction
from django.db.models.signals import post_save
from django.dispatch import receiver

from catalog.models import Bin, LayoutVersion
from inventory import services as stock
from inventory.models import LedgerEntry, StockPolicy
from orders.models import OrderEvent
from .models import WarehouseEvent

wakeup = Condition()
_event_seq = 0


def current_seq():
    with wakeup:
        return _event_seq


def wait_for_change(seen_seq, timeout=1):
    with wakeup:
        if _event_seq == seen_seq:
            wakeup.wait(timeout=timeout)
        return _event_seq


def notify():
    global _event_seq
    with wakeup:
        _event_seq += 1
        wakeup.notify_all()


def emit(warehouse_id, kind, payload):
    # Never send over the network from a business transaction. Persist first;
    # on_commit only wakes local readers. Other processes poll the durable outbox.
    event = WarehouseEvent.objects.create(warehouse_id=warehouse_id, kind=kind, payload=payload)
    transaction.on_commit(notify)
    return event


@receiver(post_save, sender=LedgerEntry)
def stock_changed(sender, instance, created, raw=False, **kwargs):
    if created and not raw:
        # A warehouse opening import can contain tens of thousands of ledger
        # rows. One batch event avoids a burst of identical map refreshes.
        if instance.transaction.kind == 'opening_balance':
            return
        location = instance.balance.location
        emit(location.warehouse_id, 'stock.changed', {
            'binId': location.bin_id,
            'locationId': location.pk,
            'skuId': instance.balance.sku_id,
            'transactionId': str(instance.transaction_id),
            'onHandAfter': stock.quantity(instance.on_hand_after),
            'reservedAfter': stock.quantity(instance.reserved_after),
            'availableAfter': stock.quantity(max(0, instance.on_hand_after - instance.reserved_after)),
        })


@receiver(post_save, sender=StockPolicy)
def policy_changed(sender, instance, raw=False, **kwargs):
    if not raw:
        emit(instance.warehouse_id, 'atp.changed', {
            'skuId': instance.sku_id,
            'safetyStock': stock.quantity(instance.safety_stock),
            'reorderPoint': stock.quantity(instance.reorder_point),
        })


@receiver(post_save, sender=Bin)
def bin_changed(sender, instance, raw=False, **kwargs):
    if not raw:
        emit(instance.warehouse_id, 'bin.changed', {'binId': instance.pk})


@receiver(post_save, sender=LayoutVersion)
def layout_changed(sender, instance, created, raw=False, **kwargs):
    if created and not raw and instance.action == 'publish':
        emit(instance.layout_id, 'layout.published', {'revision': instance.revision})


@receiver(post_save, sender=OrderEvent)
def order_changed(sender, instance, created, raw=False, **kwargs):
    if created and not raw:
        emit(instance.warehouse_id, 'tasks.changed', {'orderId': str(instance.order_id), 'revision': instance.revision})
