from django.urls import path
from . import views

urlpatterns = [path('warehouse-setup', views.setup)]
for kind in ['units','skus','bins']:
    urlpatterns.append(path('warehouses/<slug:warehouse_id>/' + kind, views.catalog, {'kind':kind}))
urlpatterns += [
    path('warehouses/<slug:warehouse_id>/bins/open-slots', views.open_rack_slots),
    path('warehouses/<slug:warehouse_id>/bins/close-empty', views.close_empty_slots),
    path('warehouses/<slug:warehouse_id>/skus/<int:item_id>/storage-group', views.update_storage_group, {'kind': 'skus'}),
    path('warehouses/<slug:warehouse_id>/bins/<int:item_id>/storage-group', views.update_storage_group, {'kind': 'bins'}),
    path('warehouses/<slug:warehouse_id>/layout', views.layout),
    path('warehouses/<slug:warehouse_id>/versions', views.versions),
]
