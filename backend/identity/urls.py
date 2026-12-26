from django.urls import path
from . import views

urlpatterns = [
    path('auth/session', views.session),
    path('auth/login', views.log_in),
    path('auth/logout', views.log_out),
    path('auth/accept-invitation', views.redeem_invitation),
    path('auth/demo-accounts', views.demo_accounts),
    path('auth/demo-switch', views.demo_switch),
    path('warehouses', views.warehouses),
    path('warehouses/<slug:warehouse_id>', views.warehouse_detail),
]
