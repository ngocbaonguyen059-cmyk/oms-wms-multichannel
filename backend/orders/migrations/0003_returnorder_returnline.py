import django.db.models.deletion
import uuid
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('catalog', '0003_bin_is_active'),
        ('identity', '0001_initial'),
        ('inventory', '0005_stockpolicy'),
        ('orders', '0002_order_priority_sla_and_hold_expiry'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='ReturnOrder',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('code', models.CharField(max_length=80)),
                ('carrier', models.CharField(blank=True, max_length=150)),
                ('tracking_reference', models.CharField(blank=True, max_length=200)),
                ('reason', models.CharField(blank=True, max_length=500)),
                ('status', models.CharField(choices=[('received', 'Received from 3PL'), ('inspected', 'QC inspected')], default='received', max_length=15)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('inspected_at', models.DateTimeField(blank=True, null=True)),
                ('created_by', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('inspected_by', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('order', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='returns', to='orders.order')),
                ('restock_transaction', models.OneToOneField(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='return_order', to='inventory.stocktransaction')),
                ('warehouse', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to='identity.warehouse')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('warehouse', 'code'), name='return_warehouse_code'),
                ],
            },
        ),
        migrations.CreateModel(
            name='ReturnLine',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('received_qty', models.BigIntegerField()),
                ('restock_qty', models.BigIntegerField(default=0)),
                ('damaged_qty', models.BigIntegerField(default=0)),
                ('qc_note', models.CharField(blank=True, max_length=500)),
                ('destination_location', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to='inventory.location')),
                ('return_order', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='lines', to='orders.returnorder')),
                ('sku', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to='catalog.sku')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('return_order', 'sku'), name='return_order_sku'),
                    models.CheckConstraint(condition=models.Q(('damaged_qty__gte', 0), ('received_qty__gt', 0), ('restock_qty__gte', 0)), name='return_line_quantities_valid'),
                ],
            },
        ),
    ]
