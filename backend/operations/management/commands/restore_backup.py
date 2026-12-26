import shutil
import uuid
from pathlib import Path

from django.conf import settings
from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import connections

from operations.backup_tools import create_backup, verify_backup


class Command(BaseCommand):
    help = 'Restore a verified same-environment database backup after the app has been stopped.'

    def add_arguments(self, parser):
        parser.add_argument('file', help='Verified archive path produced by backup_db.')
        parser.add_argument('--confirm-replace', action='store_true', help='Confirm that the active database will be replaced.')
        parser.add_argument('--app-stopped', action='store_true', help='Confirm that all application workers are stopped.')

    def handle(self, *args, **options):
        if not options['confirm_replace'] or not options['app_stopped']:
            raise CommandError('Restore requires both --confirm-replace and --app-stopped after a maintenance window is announced.')
        archive = Path(options['file']).expanduser().resolve()
        try:
            metadata = verify_backup(archive, expected_environment=settings.OMS_ENV)
        except Exception as exc:
            raise CommandError(str(exc)) from exc

        database = connections['default']
        target_format = 'sqlite' if database.vendor == 'sqlite' else 'postgresql' if database.vendor == 'postgresql' else None
        if metadata['format'] != target_format:
            raise CommandError('Backup and active database engines do not match.')

        try:
            safety_copy = create_backup()
        except Exception as exc:
            raise CommandError(f'Could not create the required pre-restore safety backup: {exc}') from exc
        self.stdout.write(f'Pre-restore safety backup: {safety_copy}')

        replacement = None
        try:
            if target_format == 'sqlite':
                target = Path(database.settings_dict['NAME']).expanduser().resolve()
                if target == archive:
                    raise CommandError('The selected archive is the active database file.')
                target.parent.mkdir(parents=True, exist_ok=True)
                replacement = target.with_name(target.name + f'.restore-{uuid.uuid4().hex}.partial')
                database.close()
                shutil.copyfile(archive, replacement)
                import sqlite3
                check = sqlite3.connect(replacement)
                try:
                    integrity = check.execute('PRAGMA integrity_check').fetchone()[0]
                finally:
                    check.close()
                if integrity != 'ok':
                    raise CommandError('The replacement copy failed SQLite integrity_check.')
                replacement.replace(target)
            else:
                import os
                import subprocess
                import shutil as path_tools
                executable = path_tools.which('pg_restore')
                if not executable:
                    raise CommandError('pg_restore is required to restore PostgreSQL.')
                config = database.settings_dict
                command = [executable, '--clean', '--if-exists', '--exit-on-error', '--no-owner', '--no-privileges']
                for option, key in (('--host', 'HOST'), ('--port', 'PORT'), ('--username', 'USER')):
                    if config.get(key):
                        command.extend([option, str(config[key])])
                command.extend(['--dbname', str(config['NAME']), str(archive)])
                environment = os.environ.copy()
                if config.get('PASSWORD'):
                    environment['PGPASSWORD'] = str(config['PASSWORD'])
                result = subprocess.run(command, env=environment, capture_output=True, text=True, check=False)
                if result.returncode:
                    raise CommandError('pg_restore failed. The pre-restore safety backup is available for recovery.')
            connections.close_all()
            call_command('migrate', interactive=False, verbosity=0)
            call_command('check', verbosity=0)
        except Exception as exc:
            if replacement and replacement.exists():
                replacement.unlink()
            if isinstance(exc, CommandError):
                raise
            raise CommandError(f'Restore did not complete cleanly. Keep the app stopped and use the safety backup if needed: {exc}') from exc
        self.stdout.write(self.style.SUCCESS(
            f"Restored {archive.name} ({metadata['environment']}); migrations and Django checks completed."))
