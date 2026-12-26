import channels.models
import django.db.models.deletion
import django.utils.timezone
import uuid
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    initial = True

    dependencies = [
        ('catalog', '0003_bin_is_active'),
        ('identity', '0001_initial'),
        ('orders', '0003_returnorder_returnline'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='ChannelAccount',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('platform', models.CharField(choices=[('tiktok', 'TikTok Shop'), ('shopee', 'Shopee'), ('lazada', 'Lazada')], max_length=20)),
                ('shop_id', models.CharField(max_length=120)),
                ('shop_name', models.CharField(max_length=150)),
                ('webhook_secret', models.CharField(default=channels.models.default_webhook_secret, max_length=128)),
                ('api_endpoint', models.URLField(blank=True, max_length=300)),
                ('rate_limit_per_minute', models.PositiveIntegerField(default=60)),
                ('auto_allocate', models.BooleanField(default=False)),
                ('is_active', models.BooleanField(default=True)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('created_by', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('warehouse', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='channel_accounts', to='identity.warehouse')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('warehouse', 'platform', 'shop_id'), name='channel_account_unique_shop'),
                    models.CheckConstraint(condition=models.Q(('rate_limit_per_minute__gte', 1)), name='channel_rate_limit_positive'),
                ],
            },
        ),
        migrations.CreateModel(
            name='ChannelOrderLink',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('external_order_id', models.CharField(max_length=120)),
                ('external_status', models.CharField(blank=True, max_length=40)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('account', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='order_links', to='channels.channelaccount')),
                ('order', models.OneToOneField(on_delete=django.db.models.deletion.PROTECT, related_name='channel_link', to='orders.order')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('account', 'external_order_id'), name='channel_external_order_once'),
                ],
            },
        ),
        migrations.CreateModel(
            name='ChannelSkuMapping',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('channel_sku', models.CharField(max_length=120)),
                ('reported_channel_stock', models.BigIntegerField(default=0)),
                ('last_synced_at', models.DateTimeField(blank=True, null=True)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('account', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='sku_mappings', to='channels.channelaccount')),
                ('master_sku', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='channel_mappings', to='catalog.sku')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('account', 'channel_sku'), name='channel_sku_unique_per_account'),
                    models.CheckConstraint(condition=models.Q(('reported_channel_stock__gte', 0)), name='channel_reported_stock_nonneg'),
                ],
            },
        ),
        migrations.CreateModel(
            name='ChannelSyncJob',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('kind', models.CharField(choices=[('atp', 'ATP inventory sync'), ('status', 'Order status sync')], max_length=12)),
                ('payload', models.JSONField()),
                ('status', models.CharField(choices=[('pending', 'Pending'), ('succeeded', 'Succeeded'), ('failed', 'Failed')], default='pending', max_length=12)),
                ('attempt_count', models.PositiveIntegerField(default=0)),
                ('max_attempts', models.PositiveIntegerField(default=5)),
                ('next_attempt_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('last_error', models.CharField(blank=True, max_length=500)),
                ('created_at', models.DateTimeField(auto_now_add=True)),
                ('updated_at', models.DateTimeField(auto_now=True)),
                ('account', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='sync_jobs', to='channels.channelaccount')),
                ('order', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to='orders.order')),
                ('sku', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to='catalog.sku')),
            ],
            options={
                'indexes': [
                    models.Index(fields=['status', 'next_attempt_at'], name='channels_ch_status_353294_idx'),
                    models.Index(fields=['account', 'status'], name='channels_ch_account_b52777_idx'),
                ],
            },
        ),
        migrations.CreateModel(
            name='WebhookReceipt',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('event_id', models.CharField(max_length=150)),
                ('event_type', models.CharField(max_length=40)),
                ('payload_sha256', models.CharField(max_length=64)),
                ('result', models.JSONField(default=dict)),
                ('received_at', models.DateTimeField(auto_now_add=True)),
                ('account', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='webhook_receipts', to='channels.channelaccount')),
            ],
            options={
                'constraints': [
                    models.UniqueConstraint(fields=('account', 'event_id'), name='channel_webhook_event_once'),
                ],
            },
        ),
    ]
