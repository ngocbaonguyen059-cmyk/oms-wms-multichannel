from pathlib import Path

from django.core.management.base import BaseCommand, CommandError

from operations.backup_tools import create_backup


class Command(BaseCommand):
    help = 'Create a consistent database backup and a SHA-256 manifest.'

    def add_arguments(self, parser):
        parser.add_argument('--output', help='Optional full path for the new archive. Existing files are never overwritten.')

    def handle(self, *args, **options):
        try:
            path = create_backup(Path(options['output']) if options['output'] else None)
        except Exception as exc:
            raise CommandError(str(exc)) from exc
        self.stdout.write(self.style.SUCCESS(f'Backup created: {path}'))
        self.stdout.write(f'Manifest: {path}.manifest.json')
        return str(path)
