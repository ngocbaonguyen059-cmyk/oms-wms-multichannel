import logging

from django.db import connection
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from operations.metrics import tracker

logger = logging.getLogger('operations')


@require_GET
def healthz(request):
    try:
        with connection.cursor() as cursor:
            cursor.execute('SELECT 1')
            cursor.fetchone()
    except Exception:
        logger.exception('Health check could not reach the database.')
        return JsonResponse({'status': 'unavailable'}, status=503)
    return JsonResponse({'status': 'ok', 'errorRateAlert': tracker.snapshot()['alerting']})
