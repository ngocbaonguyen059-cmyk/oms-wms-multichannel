import tempfile
from pathlib import Path

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

from operations.backup_tools import verify_backup


class Command(BaseCommand):
    help = 'Check database integrity, pending migrations, log path and the newest backup.'

    def handle(self, *args, **options):
        failures, notices = [], []
        try:
            connection.ensure_connection()
            with connection.cursor() as cursor:
                cursor.execute('SELECT 1')
                cursor.fetchone()
            self.stdout.write(self.style.SUCCESS(f'Database reachable: {connection.vendor}'))
        except Exception as exc:
            failures.append(f'Database unavailable: {exc}')

        try:
            executor = MigrationExecutor(connection)
            pending = executor.migration_plan(executor.loader.graph.leaf_nodes())
            if pending:
                failures.append(f'{len(pending)} database migration(s) have not been applied.')
            else:
                self.stdout.write(self.style.SUCCESS('Database migrations: current'))
        except Exception as exc:
            failures.append(f'Could not inspect migrations: {exc}')

        if connection.vendor == 'sqlite' and connection.connection:
            try:
                integrity = connection.connection.execute('PRAGMA integrity_check').fetchone()[0]
                if integrity != 'ok':
                    failures.append(f'SQLite integrity check failed: {integrity}')
                else:
                    self.stdout.write(self.style.SUCCESS('SQLite integrity: ok'))
            except Exception as exc:
                failures.append(f'SQLite integrity check failed: {exc}')

        log_path = Path(settings.LOG_FILE)
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(prefix='.oms-write-check-', dir=log_path.parent, delete=False) as probe_file:
                probe = Path(probe_file.name)
            probe.unlink()
            self.stdout.write(self.style.SUCCESS(f'Error log writable: {log_path}'))
        except Exception as exc:
            failures.append(f'Error log directory is not writable: {exc}')

        backups = Path(settings.OMS_BACKUP_DIR)
        try:
            backups.mkdir(parents=True, exist_ok=True)
            manifests = sorted(backups.glob('oms-*.manifest.json'), key=lambda item: item.stat().st_mtime, reverse=True)
            if not manifests:
                message = f'No backup archive is available in {backups}.'
                if settings.OMS_ENV in {'staging', 'production'}:
                    failures.append(message)
                else:
                    notices.append(message)
            else:
                latest_manifest = manifests[0]
                archive = Path(str(latest_manifest)[:-len('.manifest.json')])
                metadata = verify_backup(archive, expected_environment=settings.OMS_ENV)
                self.stdout.write(self.style.SUCCESS(f"Newest backup verified: {metadata['file']}"))
        except Exception as exc:
            failures.append(f'Newest backup could not be verified: {exc}')

        self.stdout.write(f'Environment: {settings.OMS_ENV} (DEBUG={settings.DEBUG})')
        for notice in notices:
            self.stderr.write(self.style.WARNING('WARNING: ' + notice))
        if failures:
            for failure in failures:
                self.stderr.write(self.style.ERROR('ERROR: ' + failure))
            raise CommandError('Operational checks failed. Resolve the messages above before the pilot.')
        self.stdout.write(self.style.SUCCESS('Operational check complete.'))
