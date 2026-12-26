"""Periodic Sync Retry Engine command for marketplace ATP & status updates (FR-09, NFR-05, NFR-20)."""
from django.core.management.base import BaseCommand

from channels.services import process_due_sync_jobs
from identity.models import Warehouse


class Command(BaseCommand):
    help = 'Process due outbound marketplace ATP and order status sync jobs with backoff and rate limiting.'

    def add_arguments(self, parser):
        parser.add_argument('--warehouse', help='Optional warehouse ID to scope sync execution.')

    def handle(self, *args, **options):
        warehouse = Warehouse.objects.get(pk=options['warehouse']) if options.get('warehouse') else None
        result = process_due_sync_jobs(warehouse=warehouse)
        self.stdout.write(self.style.SUCCESS(
            f"Channel sync complete: processed={result['processed']} succeeded={result['succeeded']} "
            f"retrying={result['retrying']} failed={result['failed']} rateLimited={result['rateLimited']}"
        ))
