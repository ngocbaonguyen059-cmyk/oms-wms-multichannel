from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('catalog', '0004_storage_group_segregation'),
    ]

    operations = [
        migrations.AddField(
            model_name='bin',
            name='slotted_abc',
            field=models.CharField(
                blank=True,
                choices=[('', 'Not slotted'), ('A', 'Class A'), ('B', 'Class B'), ('C', 'Class C')],
                default='',
                max_length=1,
            ),
        ),
    ]
