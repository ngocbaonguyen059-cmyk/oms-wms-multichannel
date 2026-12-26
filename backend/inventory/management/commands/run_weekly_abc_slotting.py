"""Run passive weekly ABC re-slotting across all warehouses whose weekly schedule is due."""
from django.core.management.base import BaseCommand

from identity.models import Warehouse
from inventory import slotting


class Command(BaseCommand):
    help = 'Run due weekly passive ABC slotting optimizations across warehouses.'

    def add_arguments(self, parser):
        parser.add_argument('--force', action='store_true', help='Run for all enabled warehouses immediately.')

    def handle(self, *args, **options):
        force = options['force']
        ran = 0
        for wh in Warehouse.objects.all().order_by('id'):
            sched = slotting.get_slotting_schedule(wh)
            if not sched.enabled:
                continue
            if force:
                from identity.models import Membership, User
                mgr = Membership.objects.filter(warehouse=wh, role='manager').select_related('user').first()
                actor = (mgr.user if mgr else None) or User.objects.filter(is_superuser=True).first()
                if actor:
                    res = slotting.optimize_slotting(wh, actor, mode='scheduled')
                    ran += 1
                    self.stdout.write(f'{wh.pk}: optimized {res["optimizedSkuCount"]} SKU(s) ({res["transferCount"]} transfers)')
            else:
                res = slotting.run_due_weekly_slotting(wh)
                if res is not None:
                    ran += 1
                    self.stdout.write(f'{wh.pk}: weekly auto-slotting optimized {res["optimizedSkuCount"]} SKU(s)')
        self.stdout.write(self.style.SUCCESS(f'Completed weekly ABC slotting check ({ran} warehouse(s) executed).'))
