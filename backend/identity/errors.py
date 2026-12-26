from django.http import JsonResponse
from rest_framework.exceptions import APIException
from rest_framework.views import exception_handler as drf_exception_handler


class IdentityError(APIException):
    status_code = 400

    def __init__(self, code, message, status=400):
        self.status_code = status
        super().__init__({'code':code, 'message':message})


def exception_handler(exc, context):
    response = drf_exception_handler(exc, context)
    if response is None:
        return None
    data = response.data
    if isinstance(data, dict) and 'code' in data and 'message' in data:
        return response
    message = data.get('detail') if isinstance(data, dict) else None
    if not message:
        message = ' '.join(str(item) for values in data.values() for item in (values if isinstance(values, list) else [values]))
    response.data = {'code':str(getattr(exc, 'default_code', 'INVALID_REQUEST')).upper(), 'message':str(message)}
    return response


def csrf_failure(request, reason=''):
    return JsonResponse({'code':'CSRF_FAILED', 'message':'Refresh the page and try again.'}, status=403)
