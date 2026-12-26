"""Automatic outbound ATP (FR-08, FR-10) and order status (FR-11) sync triggers."""
from django.db.models.signals import post_save
from django.dispatch import receiver

from inventory.models import LedgerEntry, StockPolicy
from orders.models import OrderEvent
from .services import enqueue_atp_sync, enqueue_status_sync


@receiver(post_save, sender=LedgerEntry)
def on_ledger_entry_saved(sender, instance, created, raw=False, **kwargs):
    if created and not raw:
        balance = instance.balance
        enqueue_atp_sync(balance.location.warehouse, balance.sku)


@receiver(post_save, sender=StockPolicy)
def on_stock_policy_saved(sender, instance, raw=False, **kwargs):
    if not raw:
        enqueue_atp_sync(instance.warehouse, instance.sku)


@receiver(post_save, sender=OrderEvent)
def on_order_event_saved(sender, instance, created, raw=False, **kwargs):
    if created and not raw:
        enqueue_status_sync(instance.order)
