"""Production Gunicorn configuration for OMS-WMS (NFR-06, NFR-07).

Start with:
    gunicorn config.wsgi:application -c ../deploy/gunicorn.conf.py
or for ASGI (recommended when holding many concurrent SSE /events streams):
    gunicorn config.asgi:application -k uvicorn.workers.UvicornWorker -c ../deploy/gunicorn.conf.py
"""
import multiprocessing
import os

bind = os.environ.get('OMS_BIND', '127.0.0.1:8000')
workers = int(os.environ.get('OMS_WORKERS', max(2, multiprocessing.cpu_count() * 2 + 1)))
threads = int(os.environ.get('OMS_THREADS', '4'))
worker_class = os.environ.get('OMS_WORKER_CLASS', 'gthread')

# Keep SSE event streams healthy while reclaiming wedged workers quickly
timeout = 60
graceful_timeout = 30
keepalive = 5

# Recycle workers periodically to bound memory growth during flash-sale traffic bursts (NFR-07)
max_requests = 2000
max_requests_jitter = 250

# Structured logs (never log request bodies or secrets)
accesslog = '-'
errorlog = '-'
loglevel = os.environ.get('OMS_LOG_LEVEL', 'info')
forwarded_allow_ips = os.environ.get('OMS_FORWARDED_ALLOW_IPS', '127.0.0.1')
