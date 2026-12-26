from datetime import timedelta

from django.contrib.auth.models import AbstractUser, BaseUserManager
from django.db import models
from django.db.models.functions import Lower
from django.utils import timezone


class UserManager(BaseUserManager):
    def create_user(self, email, password=None, **extra_fields):
        if not email:
            raise ValueError('Email is required.')
        user = self.model(email=email.strip().lower(), **extra_fields)
        user.set_password(password)
        user.save(using=self._db)
        return user

    def create_superuser(self, email, password=None, **extra_fields):
        extra_fields.setdefault('is_staff', True)
        extra_fields.setdefault('is_superuser', True)
        if not extra_fields['is_staff'] or not extra_fields['is_superuser']:
            raise ValueError('A superuser needs staff and superuser flags.')
        return self.create_user(email, password, **extra_fields)


class User(AbstractUser):
    username = None
    email = models.EmailField(unique=True)
    display_name = models.CharField(max_length=100)
    USERNAME_FIELD = 'email'
    REQUIRED_FIELDS = ['display_name']
    objects = UserManager()

    class Meta:
        constraints = [models.UniqueConstraint(Lower('email'), name='unique_user_email_casefold')]

    def save(self, *args, **kwargs):
        self.email = self.email.strip().lower()
        super().save(*args, **kwargs)


class Organization(models.Model):
    name = models.CharField(max_length=150)
    is_active = models.BooleanField(default=True)

    def __str__(self):
        return self.name


class Warehouse(models.Model):
    id = models.SlugField(primary_key=True, max_length=40)
    organization = models.ForeignKey(Organization, on_delete=models.PROTECT)
    name = models.CharField(max_length=120)
    is_active = models.BooleanField(default=True)

    def __str__(self):
        return f'{self.name} ({self.pk})'


class WarehouseMembership(models.Model):
    class Role(models.TextChoices):
        MANAGER = 'manager', 'Warehouse manager'
        OPERATOR = 'operator', 'Warehouse operator'
        VIEWER = 'viewer', 'Read only'

    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name='warehouse_memberships')
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT, related_name='memberships')
    role = models.CharField(max_length=15, choices=Role.choices)
    is_active = models.BooleanField(default=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['user','warehouse'], name='unique_warehouse_membership')]

    def __str__(self):
        return f'{self.user.email} — {self.warehouse_id} — {self.role}'


def invitation_expiry():
    return timezone.now() + timedelta(days=3)


class Invitation(models.Model):
    email = models.EmailField()
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT)
    role = models.CharField(max_length=15, choices=WarehouseMembership.Role.choices)
    token_hash = models.CharField(max_length=64, unique=True, editable=False)
    expires_at = models.DateTimeField(default=invitation_expiry)
    accepted_at = models.DateTimeField(null=True, blank=True, editable=False)
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name='issued_invitations')
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f'{self.email} — {self.warehouse_id}'


class AuditEvent(models.Model):
    actor = models.ForeignKey(User, null=True, on_delete=models.SET_NULL)
    action = models.CharField(max_length=60)
    target = models.CharField(max_length=150, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class LoginAttempt(models.Model):
    key = models.CharField(max_length=64, primary_key=True)
    failures = models.PositiveIntegerField(default=0)
    window_started = models.DateTimeField(default=timezone.now)
