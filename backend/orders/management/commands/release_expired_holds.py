"""Release expired unpicked order reservations across active warehouses (FR-26)."""
from django.core.management.base import BaseCommand
from django.db import transaction

from identity.models import User, Warehouse
from orders.services import release_expired_holds


class Command(BaseCommand):
    help = 'Release unpicked order reservations whose hold_expires_at timestamp has passed.'

    def add_arguments(self, parser):
        parser.add_argument('--warehouse', help='Optional warehouse ID to restrict the sweep.')

    def handle(self, *args, **options):
        actor = User.objects.filter(is_superuser=True, is_active=True).order_by('id').first()
        if not actor:
            self.stderr.write(self.style.ERROR('No active administrator account found to attribute expired releases.'))
            return
        qs = Warehouse.objects.filter(is_active=True, organization__is_active=True)
        if options.get('warehouse'):
            qs = qs.filter(pk=options['warehouse'])
        total = 0
        for warehouse in qs.order_by('id'):
            with transaction.atomic():
                locked = Warehouse.objects.select_for_update().get(pk=warehouse.pk)
                result = release_expired_holds(locked, actor)
                total += result['releasedCount']
                if result['releasedCount']:
                    self.stdout.write(f"{warehouse.pk}: released {result['releasedCount']} expired order hold(s).")
        self.stdout.write(self.style.SUCCESS(f'Expired hold sweep complete ({total} order(s) released).'))
