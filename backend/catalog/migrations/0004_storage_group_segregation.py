from django.db import migrations, models


STORAGE_GROUP_CHOICES = [
    ('general', 'General'),
    ('electronics', 'Electronics'),
    ('food_beverage', 'Food & Beverage'),
    ('home_apparel', 'Home & Apparel'),
    ('medical_hygiene', 'Medical & Hygiene'),
    ('chemical', 'Chemicals'),
]

BIN_STORAGE_GROUP_CHOICES = [('', 'Inherit from zone')] + STORAGE_GROUP_CHOICES


def _infer_sku_storage_group(code, name):
    text = f'{code} {name}'.lower()
    # Food & beverage first (excluding glassware/containers like "hộp thủy tinh đựng thực phẩm")
    if any(k in text for k in ('nước đóng chai', 'water', 'beverage', 'snack', 'coffee bean', 'trà túi lọc', 'sữa tươi', 'bánh quy')) or (
        ('food' in text or 'thực phẩm' in text) and not any(c in text for c in ('hộp', 'box', 'container', 'thủy tinh'))
    ):
        return 'food_beverage'
    if any(k in text for k in ('hóa chất', 'tẩy rửa', 'chemical', 'detergent', 'bleach', 'dung môi')):
        return 'chemical'
    if any(k in text for k in ('găng tay', 'khẩu trang', 'glove', 'mask', 'y tế', 'medical', 'sát khuẩn', 'bông băng')):
        return 'medical_hygiene'
    if any(k in text for k in ('cáp sạc', 'chuột', 'đèn bàn', 'ốp lưng', 'tai nghe', 'dây điện', 'laptop', 'usb', 'bluetooth', 'led', 'electronic', 'điện tử', 'sạc pin')):
        return 'electronics'
    if any(k in text for k in ('bình giữ nhiệt', 'áo thun', 'hộp thủy tinh', 'balo', 'khăn', 'phễu pha', 'ô gấp', 'thảm tập', 'sổ tay', 'dao bếp', 'apparel', 'home', 'thời trang', 'gia dụng')):
        return 'home_apparel'
    return 'general'


def backfill_sku_storage_groups(apps, schema_editor):
    SKU = apps.get_model('catalog', 'SKU')
    for sku in SKU.objects.all():
        inferred = _infer_sku_storage_group(sku.code or '', sku.name or '')
        if inferred != sku.storage_group:
            sku.storage_group = inferred
            sku.save(update_fields=['storage_group'])


class Migration(migrations.Migration):

    dependencies = [
        ('catalog', '0003_bin_is_active'),
    ]

    operations = [
        migrations.AddField(
            model_name='sku',
            name='storage_group',
            field=models.CharField(choices=STORAGE_GROUP_CHOICES, default='general', max_length=24),
        ),
        migrations.AddField(
            model_name='bin',
            name='storage_group',
            field=models.CharField(blank=True, choices=BIN_STORAGE_GROUP_CHOICES, default='', max_length=24),
        ),
        migrations.RunPython(backfill_sku_storage_groups, migrations.RunPython.noop),
    ]
