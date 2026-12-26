from django.urls import path
from . import signoff_views, views

root = 'warehouses/<slug:warehouse_id>/'
urlpatterns = [
    path(root + 'staff/tasks', views.tasks),
    path(root + 'staff/orders', views.staff_orders),
    path(root + 'staff/orders/<uuid:order_id>/pack', views.staff_order_pack),
    path(root + 'staff/orders/<uuid:order_id>/label', views.staff_order_label),
    path(root + 'staff/orders/<uuid:order_id>/dispatch', views.staff_order_dispatch),
    path(root + 'staff/tasks/<int:task_id>/complete', views.complete_task),
    path(root + 'staff/batch-picks', views.batch_picks),
    path(root + 'staff/batch-picks/complete', views.complete_batch_picks),
    path(root + 'staff/putaway', views.staff_putaway),
    path(root + 'live-floor', views.floor_state),
    path(root + 'events', views.events),
    path(root + 'shift-signoffs/preview', signoff_views.shift_preview),
    path(root + 'shift-signoffs', signoff_views.shift_signoffs),
    path(root + 'shift-signoffs/<int:signoff_id>', signoff_views.shift_signoff_detail),
    path(root + 'operations/mega-sale-simulate', views.mega_sale_simulate),
    path('operations/metrics', views.metrics),
    path('operations/demo-reset', views.demo_reset),
]
