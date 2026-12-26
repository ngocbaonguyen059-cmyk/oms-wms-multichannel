from django.core.management.base import BaseCommand
from django.db import transaction
from identity.models import Organization, Warehouse


class Command(BaseCommand):
    help = 'Create the initial Northline organization and warehouse directory.'

    @transaction.atomic
    def handle(self, *args, **options):
        organization, _ = Organization.objects.get_or_create(name='Northline Logistics')
        for warehouse_id, name in [('hcm','Ho Chi Minh'),('han','Hanoi'),('dan','Da Nang')]:
            Warehouse.objects.get_or_create(id=warehouse_id, defaults={'name':name,'organization':organization})
        self.stdout.write(self.style.SUCCESS('Warehouse directory is ready.'))
