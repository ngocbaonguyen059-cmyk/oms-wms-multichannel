import hashlib
import secrets
from datetime import timedelta

from django.contrib.auth import authenticate
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from .errors import IdentityError
from .models import AuditEvent, Invitation, LoginAttempt, User, Warehouse, WarehouseMembership


def token_digest(token):
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def accessible_warehouses(user):
    if not user.is_authenticated or not user.is_active:
        return Warehouse.objects.none()
    available = Warehouse.objects.filter(is_active=True, organization__is_active=True)
    if user.is_superuser:
        return available
    return available.filter(memberships__user=user, memberships__is_active=True)


def warehouse_role(user, warehouse):
    if user.is_superuser:
        return WarehouseMembership.Role.MANAGER
    membership = WarehouseMembership.objects.filter(user=user, warehouse=warehouse, is_active=True).first()
    if not membership:
        raise IdentityError('FORBIDDEN', 'Warehouse access has been revoked.', 403)
    return membership.role


def warehouse_data(user, warehouse):
    return {'id':warehouse.pk, 'name':warehouse.name, 'role':warehouse_role(user, warehouse)}


def public_user(user):
    if not user.is_authenticated or not user.is_active:
        return None
    return {'id':str(user.pk), 'email':user.email, 'displayName':user.display_name,
            'isAdmin':user.is_superuser,
            'warehouses':[warehouse_data(user, item) for item in accessible_warehouses(user).order_by('id')]}


@transaction.atomic
def issue_invitation(email, warehouse, role, created_by):
    if not created_by.is_active or not created_by.is_superuser:
        raise IdentityError('FORBIDDEN', 'Administrator access is required.', 403)
    if not warehouse.is_active or not warehouse.organization.is_active:
        raise IdentityError('INVALID_WAREHOUSE', 'Choose an active warehouse.')
    if role not in WarehouseMembership.Role.values:
        raise IdentityError('INVALID_ROLE', 'Choose a valid warehouse role.')
    email = email.strip().lower()
    # Serialise issuance by warehouse, including simultaneous first invitations.
    Warehouse.objects.select_for_update().get(pk=warehouse.pk)
    Invitation.objects.filter(email=email, warehouse=warehouse, accepted_at=None, revoked_at=None).update(revoked_at=timezone.now())
    token = secrets.token_urlsafe(32)
    invitation = Invitation.objects.create(email=email, warehouse=warehouse, role=role,
        token_hash=token_digest(token), created_by=created_by)
    AuditEvent.objects.create(actor=created_by, action='invitation.created', target=str(invitation.pk))
    return invitation, token


def invalid_invitation():
    raise IdentityError('INVALID_INVITATION', 'This invitation is invalid or has expired.')


def accept_invitation(request, token, email, display_name, password):
    existing = User.objects.filter(email=email).first()
    verified = None
    if existing and not (request.user.is_authenticated and request.user.pk == existing.pk):
        # Persist failed-attempt counters outside the invitation transaction.
        verified = verify_login(request, email, password)
    return _accept_invitation(request, token, email, display_name, password, verified)


@transaction.atomic
def _accept_invitation(request, token, email, display_name, password, verified):
    invitation = Invitation.objects.select_for_update().select_related('warehouse__organization','created_by').filter(token_hash=token_digest(token)).first()
    now = timezone.now()
    if not invitation or invitation.accepted_at or invitation.revoked_at or invitation.expires_at <= now:
        invalid_invitation()
    if invitation.email != email or not invitation.warehouse.is_active or not invitation.warehouse.organization.is_active:
        invalid_invitation()
    if not invitation.created_by.is_active or not invitation.created_by.is_superuser:
        invalid_invitation()
    existing = User.objects.select_for_update().filter(email=email).first()
    if existing:
        same_session = request.user.is_authenticated and request.user.pk == existing.pk
        verified_password = verified and verified.pk == existing.pk and verified.password == existing.password
        if not existing.is_active or not (same_session or verified_password):
            raise IdentityError('INVALID_CREDENTIALS', 'Incorrect email or password', 401)
        user = existing
    else:
        user = User(email=email, display_name=display_name)
        try:
            validate_password(password, user)
        except ValidationError as exc:
            raise IdentityError('INVALID_PASSWORD', ' '.join(exc.messages)) from exc
        user.set_password(password)
        user.save()
    # The conditional update prevents re-use even if a database lacks row locks.
    consumed = Invitation.objects.filter(pk=invitation.pk, accepted_at=None, revoked_at=None).update(accepted_at=now)
    if not consumed:
        invalid_invitation()
    WarehouseMembership.objects.update_or_create(user=user, warehouse=invitation.warehouse,
        defaults={'role':invitation.role, 'is_active':True})
    AuditEvent.objects.create(actor=user, action='invitation.accepted', target=str(invitation.pk))
    return user


def credential_key(request, email):
    return token_digest((request.META.get('REMOTE_ADDR','') + '|' + email).lower())


def verify_login(request, email, password):
    key = credential_key(request, email)
    now = timezone.now()
    cutoff = now - timedelta(minutes=15)
    attempt, _ = LoginAttempt.objects.get_or_create(key=key)
    if attempt.window_started <= cutoff:
        LoginAttempt.objects.filter(pk=key).update(failures=0, window_started=now)
        attempt.failures = 0
    if attempt.failures >= 8:
        raise IdentityError('TOO_MANY_ATTEMPTS', 'Too many attempts. Try again in 15 minutes.', 429)
    user = authenticate(request, email=email, password=password)
    if user is None:
        from django.db.models import F
        LoginAttempt.objects.filter(pk=key).update(failures=F('failures') + 1)
        raise IdentityError('INVALID_CREDENTIALS', 'Incorrect email or password', 401)
    LoginAttempt.objects.filter(pk=key).delete()
    return user
