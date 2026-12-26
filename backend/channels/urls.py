from django.urls import path
from . import views

root = 'warehouses/<slug:warehouse_id>/channels/'
urlpatterns = [
    path(root + 'accounts', views.channel_accounts),
    path(root + 'sku-mappings', views.sku_mappings),
    path(root + 'sync-jobs', views.sync_jobs),
    path(root + 'sync/run', views.run_sync),
    path(root + 'reconciliation', views.reconciliation),
    path(root + 'held-orders', views.held_orders),
    path(root + 'snapshots', views.push_snapshot),
    path(root + 'simulate-webhook', views.simulate_webhook),
    path('channels/<slug:platform>/webhooks/<uuid:account_id>', views.webhook_receive),
    path('webhooks/channels', views.mock_channels_webhook),
]
