from django.core.management.base import BaseCommand, CommandError

from operations.backup_tools import verify_backup


class Command(BaseCommand):
    help = 'Verify the checksum, manifest and database integrity of a backup archive.'

    def add_arguments(self, parser):
        parser.add_argument('file', help='Path to the SQLite or PostgreSQL backup archive.')

    def handle(self, *args, **options):
        try:
            metadata = verify_backup(options['file'], expected_environment=None)
        except Exception as exc:
            raise CommandError(str(exc)) from exc
        self.stdout.write(self.style.SUCCESS(
            f"Verified {metadata['file']} · {metadata['environment']} · SHA-256 {metadata['sha256']}"))
