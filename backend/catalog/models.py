from django.db import models
from django.conf import settings
from identity.models import Organization, Warehouse


class Unit(models.Model):
    organization = models.ForeignKey(Organization, on_delete=models.PROTECT)
    code = models.CharField(max_length=30)
    name = models.CharField(max_length=100)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['organization', 'code'], name='unit_org_code')]


STORAGE_GROUP_CHOICES = [
    ('general', 'General'),
    ('electronics', 'Electronics'),
    ('food_beverage', 'Food & Beverage'),
    ('home_apparel', 'Home & Apparel'),
    ('medical_hygiene', 'Medical & Hygiene'),
    ('chemical', 'Chemicals'),
]

BIN_STORAGE_GROUP_CHOICES = [('', 'Inherit from zone')] + STORAGE_GROUP_CHOICES


class SKU(models.Model):
    organization = models.ForeignKey(Organization, on_delete=models.PROTECT)
    code = models.CharField(max_length=60)
    name = models.CharField(max_length=150)
    unit = models.ForeignKey(Unit, on_delete=models.PROTECT)
    storage_group = models.CharField(max_length=24, choices=STORAGE_GROUP_CHOICES, default='general')

    class Meta:
        constraints = [models.UniqueConstraint(fields=['organization', 'code'], name='sku_org_code')]


class Layout(models.Model):
    warehouse = models.OneToOneField(Warehouse, primary_key=True, on_delete=models.PROTECT)
    revision = models.PositiveIntegerField(default=0)
    draft = models.JSONField(null=True)
    published = models.JSONField(null=True)


class LayoutVersion(models.Model):
    layout = models.ForeignKey(Layout, on_delete=models.PROTECT)
    revision = models.PositiveIntegerField()
    action = models.CharField(max_length=20)
    project = models.JSONField()
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['layout', 'revision'], name='layout_revision_unique')]


class Bin(models.Model):
    is_active = models.BooleanField(default=True)
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT)
    code = models.CharField(max_length=120)
    zone = models.CharField(max_length=80)
    aisle = models.CharField(max_length=80)
    rack = models.CharField(max_length=80)
    level = models.PositiveIntegerField()
    position = models.PositiveIntegerField()
    status = models.CharField(max_length=15, default='available')
    storage_group = models.CharField(max_length=24, choices=BIN_STORAGE_GROUP_CHOICES, blank=True, default='')
    slotted_abc = models.CharField(
        max_length=1,
        choices=[('', 'Not slotted'), ('A', 'Class A'), ('B', 'Class B'), ('C', 'Class C')],
        blank=True,
        default='',
    )

    class Meta:
        constraints = [models.UniqueConstraint(fields=['warehouse', 'code'], name='bin_warehouse_code'),
                       models.UniqueConstraint(fields=['warehouse','rack','level','position'], name='bin_unique_position')]
