FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt gunicorn whitenoise

COPY . /app

WORKDIR /app/backend
RUN OMS_ENV=development python manage.py collectstatic --noinput

EXPOSE 8000
CMD ["sh", "-c", "python manage.py migrate --noinput && python manage.py seed_workspace && python -c \"import os, django; os.environ.setdefault('DJANGO_SETTINGS_MODULE','config.settings'); django.setup(); from identity.models import User, Warehouse, WarehouseMembership; em=os.environ.get('OMS_DEMO_ADMIN_EMAIL','').strip().lower(); pw=os.environ.get('OMS_DEMO_ADMIN_PASSWORD',''); u,created=(User.objects.get_or_create(email=em, defaults={'display_name':'OMS-WMS Demo Manager','is_staff':True,'is_superuser':True}) if em and pw else (None,False)); (u.set_password(pw), u.save()) if (u and created) else None; [WarehouseMembership.objects.get_or_create(user=u, warehouse=w, defaults={'role':'manager','is_active':True}) for w in Warehouse.objects.all()] if u else None\" && gunicorn config.wsgi:application --bind 0.0.0.0:${PORT:-8000} --workers 2 --threads 4 --timeout 120"]
