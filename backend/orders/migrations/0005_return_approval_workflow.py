from django.conf import settings
from django.db import migrations, models
import django.db.models.deletion


class Migration(migrations.Migration):

    dependencies = [
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ('orders', '0004_return_kind_and_lost_qty'),
    ]

    operations = [
        migrations.AlterField(
            model_name='returnorder',
            name='status',
            field=models.CharField(
                choices=[
                    ('received', 'Received from 3PL'),
                    ('pending_approval', 'Pending manager approval'),
                    ('inspected', 'Approved & posted'),
                    ('rejected', 'Rejected'),
                ],
                default='received',
                max_length=20,
            ),
        ),
        migrations.AddField(
            model_name='returnorder',
            name='reviewed_by',
            field=models.ForeignKey(
                blank=True,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name='+',
                to=settings.AUTH_USER_MODEL,
            ),
        ),
        migrations.AddField(
            model_name='returnorder',
            name='reviewed_at',
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='returnorder',
            name='review_note',
            field=models.CharField(blank=True, max_length=500),
        ),
    ]
