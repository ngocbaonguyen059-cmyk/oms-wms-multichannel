import os
from pathlib import Path
import socket
import sys

from django.core.exceptions import ImproperlyConfigured

BASE_DIR = Path(__file__).resolve().parent.parent
OMS_ENV = os.environ.get('OMS_ENV', 'development').strip().lower()
if OMS_ENV not in {'development', 'staging', 'production'}:
    raise ImproperlyConfigured('OMS_ENV must be development, staging or production.')
STAGING = OMS_ENV == 'staging'
PRODUCTION = OMS_ENV == 'production'
DEPLOYED = STAGING or PRODUCTION
DEBUG = not DEPLOYED
SECRET_KEY = os.environ.get('DJANGO_SECRET_KEY', '')
if not SECRET_KEY:
    if DEPLOYED:
        raise ImproperlyConfigured('Set DJANGO_SECRET_KEY for staging or production.')
    key_file = BASE_DIR / '.development-secret'
    if not key_file.exists():
        from django.core.management.utils import get_random_secret_key
        try:
            with key_file.open('x', encoding='utf-8') as handle:
                handle.write(get_random_secret_key())
        except FileExistsError:
            pass
    SECRET_KEY = key_file.read_text(encoding='utf-8')

ALLOWED_HOSTS = [host.strip() for host in os.environ.get('DJANGO_ALLOWED_HOSTS', '127.0.0.1,localhost,testserver').split(',') if host.strip()]
if DEPLOYED and (not os.environ.get('DJANGO_ALLOWED_HOSTS', '').strip() or not ALLOWED_HOSTS):
    raise ImproperlyConfigured('Set DJANGO_ALLOWED_HOSTS for staging or production.')
INSTALLED_APPS = [
    'django.contrib.admin', 'django.contrib.auth', 'django.contrib.contenttypes',
    'django.contrib.sessions', 'django.contrib.messages', 'django.contrib.staticfiles',
    'rest_framework', 'identity', 'catalog', 'inventory', 'orders', 'operations.apps.OperationsConfig', 'channels.apps.ChannelsConfig',
]
MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
    'operations.metrics.ErrorRateMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]
ROOT_URLCONF = 'config.urls'
TEMPLATES = [{'BACKEND':'django.template.backends.django.DjangoTemplates', 'DIRS':[], 'APP_DIRS':True,
    'OPTIONS':{'context_processors':[
        'django.template.context_processors.request',
        'django.contrib.auth.context_processors.auth',
        'django.contrib.messages.context_processors.messages',
    ]}}]
WSGI_APPLICATION = 'config.wsgi.application'
ASGI_APPLICATION = 'config.asgi.application'
if os.environ.get('POSTGRES_DB'):
    DATABASES = {'default':{
        'ENGINE':'django.db.backends.postgresql',
        'NAME':os.environ['POSTGRES_DB'],
        'USER':os.environ.get('POSTGRES_USER',''),
        'PASSWORD':os.environ.get('POSTGRES_PASSWORD',''),
        'HOST':os.environ.get('POSTGRES_HOST','127.0.0.1'),
        'PORT':os.environ.get('POSTGRES_PORT','5432'),
        'CONN_MAX_AGE':60,
    }}
elif PRODUCTION:
    raise ImproperlyConfigured('Configure PostgreSQL for production.')
elif STAGING:
    stage_database = Path(os.environ.get('OMS_SQLITE_PATH', BASE_DIR / 'db.staging.sqlite3'))
    development_database = Path(os.environ.get('OMS_DEVELOPMENT_SQLITE_PATH', BASE_DIR / 'db.sqlite3'))
    stage_database = (stage_database if stage_database.is_absolute() else BASE_DIR / stage_database).resolve()
    development_database = (development_database if development_database.is_absolute() else BASE_DIR / development_database).resolve()
    if stage_database == development_database:
        raise ImproperlyConfigured('Staging and development must use separate database files.')
    DATABASES = {'default':{'ENGINE':'django.db.backends.sqlite3', 'NAME':stage_database}}
else:
    DATABASES = {'default':{'ENGINE':'django.db.backends.sqlite3', 'NAME':os.environ.get('OMS_SQLITE_PATH', BASE_DIR / 'db.sqlite3')}}
if STAGING and os.environ.get('POSTGRES_DB') and not os.environ['POSTGRES_DB'].lower().endswith(('_stage', '_staging')):
    raise ImproperlyConfigured('Use a dedicated staging database name ending in _stage or _staging.')
if PRODUCTION and os.environ.get('POSTGRES_DB') and os.environ['POSTGRES_DB'].lower().endswith(('_dev', '_test', '_stage', '_staging')):
    raise ImproperlyConfigured('Production cannot use a development, test or staging database name.')
AUTH_USER_MODEL = 'identity.User'
if not DEPLOYED and 'test' in sys.argv:
    PASSWORD_HASHERS = ['django.contrib.auth.hashers.MD5PasswordHasher']
AUTH_PASSWORD_VALIDATORS = [
    {'NAME':'django.contrib.auth.password_validation.UserAttributeSimilarityValidator'},
    {'NAME':'django.contrib.auth.password_validation.MinimumLengthValidator', 'OPTIONS':{'min_length':10}},
    {'NAME':'django.contrib.auth.password_validation.CommonPasswordValidator'},
    {'NAME':'django.contrib.auth.password_validation.NumericPasswordValidator'},
]
REST_FRAMEWORK = {
    'DEFAULT_AUTHENTICATION_CLASSES':['identity.authentication.CsrfSessionAuthentication'],
    'DEFAULT_PERMISSION_CLASSES':['rest_framework.permissions.IsAuthenticated'],
    'DEFAULT_RENDERER_CLASSES':['rest_framework.renderers.JSONRenderer'],
    'EXCEPTION_HANDLER':'identity.errors.exception_handler',
}
OMS_DEMO_AUTO_LOGIN = (not DEPLOYED) and os.environ.get('OMS_DEMO_AUTO_LOGIN', '0').strip().lower() in {'1', 'true', 'yes', 'on'}
OMS_DEMO_EMAIL = os.environ.get('OMS_DEMO_EMAIL', 'walkthrough@oms.local').strip().lower()
OMS_TESTING = 'test' in sys.argv
OMS_DEV_SKIP_LOGIN_FILE = BASE_DIR.parent / '.dev-skip-login'

CSRF_FAILURE_VIEW = 'identity.errors.csrf_failure'
CSRF_TRUSTED_ORIGINS = [origin.strip() for origin in os.environ.get('DJANGO_CSRF_TRUSTED_ORIGINS', '').split(',') if origin.strip()]
if not DEPLOYED:
    dev_origins = [
        f'http://{host}:{port}'
        for host in ('127.0.0.1', 'localhost')
        for port in range(5173, 5178)
    ]
    try:
        lan_ips = {ip for ip in socket.gethostbyname_ex(socket.gethostname())[2] if ip and not ip.startswith('127.')}
        for ip in sorted(lan_ips):
            for port in range(5173, 5178):
                dev_origins.append(f'http://{ip}:{port}')
    except OSError:
        pass
    dev_origins.extend([
        'https://*.trycloudflare.com',
        'https://*.ngrok-free.app',
        'https://*.ngrok.io',
    ])
    CSRF_TRUSTED_ORIGINS = list(dict.fromkeys(CSRF_TRUSTED_ORIGINS + dev_origins))
SESSION_COOKIE_NAME = 'oms_session'
CSRF_COOKIE_NAME = 'oms_csrftoken'
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = 'Lax'
SESSION_COOKIE_AGE = 8 * 60 * 60
SESSION_COOKIE_SECURE = DEPLOYED
CSRF_COOKIE_SECURE = DEPLOYED
SECURE_SSL_REDIRECT = DEPLOYED
if DEPLOYED and os.environ.get('OMS_TRUST_PROXY_SSL', '1').strip().lower() not in {'0', 'false', 'no'}:
    SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
    USE_X_FORWARDED_HOST = True
SECURE_HSTS_SECONDS = 31536000 if PRODUCTION else 3600 if STAGING else 0
SECURE_HSTS_INCLUDE_SUBDOMAINS = PRODUCTION
SECURE_HSTS_PRELOAD = PRODUCTION
SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_REFERRER_POLICY = 'same-origin'
X_FRAME_OPTIONS = 'DENY'
LANGUAGE_CODE = 'en-us'
TIME_ZONE = 'Asia/Ho_Chi_Minh'
USE_TZ = True
STATIC_URL = '/static/'
STATIC_ROOT = BASE_DIR / 'staticfiles'
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'
DATA_UPLOAD_MAX_MEMORY_SIZE = 12 * 1024 * 1024

# Capture server-side failures in a small rotating local log. Keep request bodies,
# credentials and session tokens out of these logs.
LOG_FILE = Path(os.environ.get('OMS_LOG_FILE', BASE_DIR / 'logs' / 'oms.log'))
LOG_FILE = (LOG_FILE if LOG_FILE.is_absolute() else BASE_DIR / LOG_FILE).resolve()
LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
OMS_BACKUP_DIR = Path(os.environ.get('OMS_BACKUP_DIR', BASE_DIR / 'backups'))
OMS_BACKUP_DIR = (OMS_BACKUP_DIR if OMS_BACKUP_DIR.is_absolute() else BASE_DIR / OMS_BACKUP_DIR).resolve()
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'formatters': {
        'oms': {'format': '{asctime} {levelname} {name}: {message}', 'style': '{'},
    },
    'handlers': {
        'console': {'class': 'logging.StreamHandler', 'formatter': 'oms'},
        'rotating_file': {
            'class': 'logging.handlers.RotatingFileHandler',
            'filename': str(LOG_FILE), 'maxBytes': 5 * 1024 * 1024,
            'backupCount': 5, 'encoding': 'utf-8', 'formatter': 'oms',
        },
    },
    'loggers': {
        'django.request': {'handlers': ['console', 'rotating_file'], 'level': 'ERROR', 'propagate': False},
        'django.security': {'handlers': ['console', 'rotating_file'], 'level': 'WARNING', 'propagate': False},
        'operations': {'handlers': ['console', 'rotating_file'], 'level': 'INFO', 'propagate': False},
        'inventory.opening': {'handlers': ['console', 'rotating_file'], 'level': 'INFO', 'propagate': False},
    },
}
