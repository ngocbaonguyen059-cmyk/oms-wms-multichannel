import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('catalog', '0003_bin_is_active'),
        ('identity', '0001_initial'),
        ('inventory', '0004_openingbalancebatch_openingbalanceline_and_more'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='StockPolicy',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('safety_stock', models.BigIntegerField(default=0)),
                ('reorder_point', models.BigIntegerField(default=0)),
                ('target_stock', models.BigIntegerField(default=0)),
                ('lead_time_days', models.PositiveIntegerField(default=0)),
                ('updated_at', models.DateTimeField(auto_now=True)),
                ('sku', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to='catalog.sku')),
                ('updated_by', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('warehouse', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to='identity.warehouse')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('warehouse', 'sku'), name='stock_policy_warehouse_sku'),
                    models.CheckConstraint(condition=models.Q(('reorder_point__gte', 0), ('safety_stock__gte', 0), ('target_stock__gte', 0)), name='stock_policy_nonnegative'),
                ],
            },
        ),
    ]
