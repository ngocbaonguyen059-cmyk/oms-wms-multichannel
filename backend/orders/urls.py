from django.urls import path

from . import import_views, return_views, views

root = 'warehouses/<slug:warehouse_id>/'
order = root + 'orders/<uuid:order_id>/'
shipment = order + 'shipments/<uuid:shipment_id>/'
task = order + 'pick-tasks/<int:task_id>/'

urlpatterns = [
    path(root + 'orders', views.orders),
    path(root + 'orders/import-csv', import_views.import_orders_csv),
    path(root + 'orders/release-expired', views.release_expired),
    path(order.rstrip('/'), views.detail),
    path(order + 'history', views.history),
    path(order + 'allocate', views.allocate),
    path(order + 'cancel', views.cancel),
    path(task + 'assign', views.assign),
    path(task + 'pick', views.pick),
    path(shipment + 'pack', views.pack),
    path(shipment + 'dispatch', views.dispatch),
    path(shipment + 'delivery', views.delivery),
    path(shipment + 'release', views.release),
    path(root + 'pick-tasks', views.pick_tasks),
    path(root + 'pick-assignees', views.assignees),
    path(root + 'dispatch-documents/<uuid:document_id>', views.document),
    path(root + 'returns', return_views.returns),
    path(root + 'returns/<uuid:return_id>/qc', return_views.inspect_return),
    path(root + 'returns/<uuid:return_id>/review', return_views.review_return),
]
