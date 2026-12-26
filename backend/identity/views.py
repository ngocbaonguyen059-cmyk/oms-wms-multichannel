from pathlib import Path

from django.conf import settings
from django.contrib.auth import login, logout
from django.db import IntegrityError, transaction
from django.middleware.csrf import get_token
from django.shortcuts import get_object_or_404
from rest_framework import serializers
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

from .errors import IdentityError
from .models import AuditEvent, User, Warehouse, WarehouseMembership
from .services import accept_invitation, accessible_warehouses, public_user, verify_login, warehouse_data, warehouse_role


class LoginInput(serializers.Serializer):
    email = serializers.EmailField(max_length=254)
    password = serializers.CharField(max_length=1024, trim_whitespace=False)


class InvitationInput(LoginInput):
    token = serializers.CharField(max_length=128)
    displayName = serializers.CharField(max_length=100)


def _ensure_demo_user():
    email = getattr(settings, 'OMS_DEMO_EMAIL', 'walkthrough@oms.local') or 'walkthrough@oms.local'
    user = User.objects.filter(email=email).first()
    if user is None:
        user = User.objects.create_user(email=email, password=None, display_name='Demo Manager')
    elif not user.is_active:
        user.is_active = True
        user.save(update_fields=['is_active'])
    for warehouse in Warehouse.objects.filter(is_active=True, organization__is_active=True):
        membership, created = WarehouseMembership.objects.get_or_create(
            user=user,
            warehouse=warehouse,
            defaults={'role': WarehouseMembership.Role.MANAGER, 'is_active': True},
        )
        if not created and (not membership.is_active or membership.role != WarehouseMembership.Role.MANAGER):
            membership.is_active = True
            membership.role = WarehouseMembership.Role.MANAGER
            membership.save(update_fields=['is_active', 'role'])
    return user


def session_response(request):
    response = Response({'user':public_user(request.user), 'csrfToken':get_token(request)})
    response['Cache-Control'] = 'no-store'
    return response


def _demo_auto_login_enabled():
    if getattr(settings, 'DEPLOYED', True):
        return False
    if getattr(settings, 'OMS_DEMO_AUTO_LOGIN', False):
        return True
    if getattr(settings, 'OMS_TESTING', False):
        return False
    flag = getattr(settings, 'OMS_DEV_SKIP_LOGIN_FILE', None)
    return bool(flag and Path(flag).exists())


@api_view(['GET'])
@permission_classes([AllowAny])
def session(request):
    if (
        _demo_auto_login_enabled()
        and not request.user.is_authenticated
        and not request.session.get('demo_logged_out')
    ):
        demo_user = _ensure_demo_user()
        login(request, demo_user, backend='django.contrib.auth.backends.ModelBackend')
    return session_response(request)


@api_view(['POST'])
@permission_classes([AllowAny])
def log_in(request):
    data = LoginInput(data=request.data)
    if not data.is_valid():
        raise IdentityError('INVALID_CREDENTIALS', 'Incorrect email or password', 401)
    user = verify_login(request, data.validated_data['email'].lower(), data.validated_data['password'])
    login(request, user)
    request.session.pop('demo_logged_out', None)
    AuditEvent.objects.create(actor=user, action='session.login')
    return session_response(request)


def _demo_account_email(email):
    demo_email = (getattr(settings, 'OMS_DEMO_EMAIL', 'walkthrough@oms.local') or 'walkthrough@oms.local').lower()
    return email == demo_email or email.endswith('@oms.local')


@api_view(['GET'])
@permission_classes([AllowAny])
def demo_accounts(request):
    """List demo identities a tester can switch to (local demo mode only)."""
    if not _demo_auto_login_enabled():
        return Response({'enabled': False, 'items': []})
    rows = []
    for user in User.objects.filter(is_active=True, email__endswith='@oms.local').order_by('id'):
        roles = set(WarehouseMembership.objects.filter(user=user, is_active=True).values_list('role', flat=True))
        role = 'manager' if 'manager' in roles else ('operator' if 'operator' in roles else (next(iter(roles), '') or ''))
        rows.append({'id': user.pk, 'email': user.email, 'displayName': user.display_name, 'role': role})
    response = Response({'enabled': True, 'items': rows})
    response['Cache-Control'] = 'no-store'
    return response


class DemoSwitchInput(serializers.Serializer):
    email = serializers.EmailField(max_length=254)


@api_view(['POST'])
@permission_classes([AllowAny])
def demo_switch(request):
    """Sign in as a demo staff/manager account without a password (local demo mode only)."""
    if not _demo_auto_login_enabled():
        raise IdentityError('NOT_FOUND', 'Demo account switching is not available.', 404)
    data = DemoSwitchInput(data=request.data)
    data.is_valid(raise_exception=True)
    email = data.validated_data['email'].lower()
    if not _demo_account_email(email):
        raise IdentityError('FORBIDDEN', 'Only demo accounts can be used here.', 403)
    user = User.objects.filter(email=email, is_active=True).first()
    if user is None:
        raise IdentityError('NOT_FOUND', 'Demo account not found.', 404)
    login(request, user, backend='django.contrib.auth.backends.ModelBackend')
    request.session.pop('demo_logged_out', None)
    AuditEvent.objects.create(actor=user, action='session.demo_switch')
    return session_response(request)


@api_view(['POST'])
@permission_classes([AllowAny])
def log_out(request):
    if request.user.is_authenticated:
        AuditEvent.objects.create(actor=request.user, action='session.logout')
    logout(request)
    if _demo_auto_login_enabled():
        request.session['demo_logged_out'] = True
    return session_response(request)


@api_view(['POST'])
@permission_classes([AllowAny])
def redeem_invitation(request):
    data = InvitationInput(data=request.data)
    data.is_valid(raise_exception=True)
    values = data.validated_data
    try:
        user = accept_invitation(request, values['token'], values['email'].lower(), values['displayName'], values['password'])
    except IntegrityError as exc:
        raise IdentityError('CONFLICT', 'This invitation was already handled. Log in or request a new invitation.', 409) from exc
    login(request, user, backend='django.contrib.auth.backends.ModelBackend')
    return session_response(request)


@api_view(['GET'])
def warehouses(request):
    response = Response({'warehouses':[warehouse_data(request.user, item) for item in accessible_warehouses(request.user).order_by('id')]})
    response['Cache-Control'] = 'no-store'
    return response


@api_view(['GET', 'PATCH'])
def warehouse_detail(request, warehouse_id):
    warehouse = get_object_or_404(accessible_warehouses(request.user), pk=warehouse_id)
    if request.method == 'PATCH':
        with transaction.atomic():
            # Membership changes and requests read current permissions on every operation.
            if not request.user.is_superuser:
                membership = WarehouseMembership.objects.select_for_update().filter(user=request.user, warehouse=warehouse, is_active=True).first()
                if not membership or membership.role != WarehouseMembership.Role.MANAGER:
                    raise IdentityError('FORBIDDEN', 'Warehouse manager access is required.', 403)
            name = request.data.get('name')
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > 120:
                raise IdentityError('INVALID_NAME', 'Enter a warehouse name up to 120 characters.')
            warehouse.name = name.strip()
            warehouse.save(update_fields=['name'])
            AuditEvent.objects.create(actor=request.user, action='warehouse.renamed', target=warehouse.pk)
    response = Response(warehouse_data(request.user, warehouse))
    response['Cache-Control'] = 'no-store'
    return response
