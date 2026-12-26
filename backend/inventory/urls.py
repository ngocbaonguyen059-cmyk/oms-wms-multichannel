from django.urls import path
from . import opening_views, views

prefix='warehouses/<slug:warehouse_id>/inventory/'
urlpatterns=[
    path(prefix+'locations',views.locations),
    path(prefix+'opening-balances',opening_views.opening_balances),
    path(prefix+'opening-balances/<int:batch_id>',opening_views.opening_balance_detail),
    path(prefix+'opening-balances/<int:batch_id>/reconcile',opening_views.reconcile_opening_balance),
    path(prefix+'opening-balances/<int:batch_id>/post',opening_views.post_opening_balance),
    path(prefix+'opening-balances/<int:batch_id>/cancel',opening_views.cancel_opening_balance),
    path(prefix+'receipts',views.receipts),
    path(prefix+'receipts/<uuid:receipt_id>',views.receipt_detail),
    path(prefix+'receipts/<uuid:receipt_id>/post',views.post_receipt),
    path(prefix+'balances',views.balances),
    path(prefix+'summary',views.summary),
    path(prefix+'policies',views.policies),
    path(prefix+'policies/recommendations',views.policy_recommendations),
    path(prefix+'policies/apply-recommendations',views.apply_policy_recommendations),
    path(prefix+'reorder-alerts',views.reorder_alerts),
    path(prefix+'abc-slotting',views.abc_slotting),
    path(prefix+'abc-slotting/optimize',views.optimize_abc_slotting),
    path(prefix+'abc-slotting/schedule',views.abc_slotting_schedule),
    path(prefix+'putaway-suggestions',views.putaway_suggestions),
    path(prefix+'count-proposals',views.count_proposals),
    path(prefix+'count-proposals/<int:proposal_id>/review',views.review_count_proposal),
    path(prefix+'ledger',views.ledger),
    path(prefix+'transactions/<uuid:transaction_id>',views.transaction_detail),
    path(prefix+'holds',views.reservations),
    path(prefix+'reservations/<uuid:reservation_id>/release',views.release),
    path(prefix+'reconcile',views.reconcile),
    path(prefix+'bins/<int:bin_id>/archive',views.archive_bin),
    path(prefix+'bins/<int:bin_id>/status',views.bin_status),
    path(prefix+'bins/<int:bin_id>/events',views.bin_events),
]
for action in ['transfers','adjustments','counts','reservations']:
    urlpatterns.append(path(prefix+action,views.command,{'action':action}))
