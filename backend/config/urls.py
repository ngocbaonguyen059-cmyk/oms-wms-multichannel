from django.contrib import admin
from django.urls import include, path
from operations.health import healthz

urlpatterns = [
    path('healthz', healthz),
    path('admin/', admin.site.urls),
    path('api/v1/', include('identity.urls')),
    path('api/v1/', include('catalog.urls')),
    path('api/v1/', include('inventory.urls')),
    path('api/v1/', include('orders.urls')),
    path('api/v1/', include('operations.urls')),
    path('api/v1/', include('channels.urls')),
    path('', include('config.frontend_routes')),
]
