"""Small, dependency-free backup helpers shared by management commands."""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from django.conf import settings
from django.db import connections


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def manifest_path(path):
    return Path(str(path) + '.manifest.json')


def backup_directory():
    return Path(getattr(settings, 'OMS_BACKUP_DIR', settings.BASE_DIR / 'backups')).resolve()


def create_backup(destination=None):
    database = connections['default']
    file_format = 'sqlite' if database.vendor == 'sqlite' else 'postgresql' if database.vendor == 'postgresql' else None
    if file_format is None:
        raise ValueError(f'Backup is not configured for database engine {database.vendor}.')
    if destination is None:
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        extension = '.sqlite3' if file_format == 'sqlite' else '.dump'
        destination = backup_directory() / f'oms-{settings.OMS_ENV}-{stamp}{extension}'
    destination = Path(destination).expanduser().resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() or manifest_path(destination).exists():
        raise FileExistsError(f'Backup destination already exists: {destination.name}')
    temporary = destination.with_name(destination.name + '.partial')
    if temporary.exists():
        temporary.unlink()
    try:
        if file_format == 'sqlite':
            database.ensure_connection()
            target = sqlite3.connect(temporary)
            try:
                database.connection.backup(target)
                integrity = target.execute('PRAGMA integrity_check').fetchone()[0]
                if integrity != 'ok':
                    raise RuntimeError('SQLite integrity check failed while creating the backup.')
            finally:
                target.close()
        else:
            executable = shutil.which('pg_dump')
            if not executable:
                raise RuntimeError('pg_dump is required to back up PostgreSQL.')
            config = database.settings_dict
            args = [executable, '--format=custom', '--no-owner', '--no-privileges', '--file', str(temporary)]
            for option, key in (('--host', 'HOST'), ('--port', 'PORT'), ('--username', 'USER')):
                if config.get(key):
                    args.extend([option, str(config[key])])
            args.extend(['--dbname', str(config['NAME'])])
            environment = os.environ.copy()
            if config.get('PASSWORD'):
                environment['PGPASSWORD'] = str(config['PASSWORD'])
            result = subprocess.run(args, env=environment, capture_output=True, text=True, check=False)
            if result.returncode:
                raise RuntimeError('pg_dump failed. Check database connectivity and PostgreSQL server logs.')
        if not temporary.is_file() or temporary.stat().st_size == 0:
            raise RuntimeError('The database backup file was not created.')
        os.replace(temporary, destination)
        metadata = {
            'file': destination.name, 'format': file_format, 'environment': settings.OMS_ENV,
            'databaseAlias': 'default', 'createdAt': datetime.now(timezone.utc).isoformat(),
            'sizeBytes': destination.stat().st_size, 'sha256': sha256_file(destination),
        }
        manifest_temporary = manifest_path(destination).with_name(manifest_path(destination).name + '.partial')
        manifest_temporary.write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
        os.replace(manifest_temporary, manifest_path(destination))
        return destination
    except Exception:
        if temporary.exists():
            temporary.unlink()
        raise


def verify_backup(path, *, expected_environment=None):
    path = Path(path).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(f'Backup file not found: {path}')
    manifest_file = manifest_path(path)
    if not manifest_file.is_file():
        raise ValueError('Backup manifest is missing; this archive has not been verified.')
    metadata = json.loads(manifest_file.read_text(encoding='utf-8'))
    if metadata.get('file') != path.name or metadata.get('sizeBytes') != path.stat().st_size:
        raise ValueError('Backup manifest does not match the archive name or size.')
    if metadata.get('sha256') != sha256_file(path):
        raise ValueError('Backup checksum mismatch. Do not restore this file.')
    if expected_environment and metadata.get('environment') != expected_environment:
        raise ValueError(f"Backup environment {metadata.get('environment')!r} does not match the active environment {expected_environment!r}.")
    if metadata.get('format') == 'sqlite':
        source = sqlite3.connect(path)
        try:
            integrity = source.execute('PRAGMA integrity_check').fetchone()[0]
        finally:
            source.close()
        if integrity != 'ok':
            raise ValueError('SQLite integrity check failed. Do not restore this file.')
    elif metadata.get('format') == 'postgresql':
        executable = shutil.which('pg_restore')
        if not executable:
            raise RuntimeError('pg_restore is required to inspect a PostgreSQL backup.')
        result = subprocess.run([executable, '--list', str(path)], capture_output=True, text=True, check=False)
        if result.returncode:
            raise ValueError('pg_restore could not read the PostgreSQL archive.')
    else:
        raise ValueError('Backup manifest has an unsupported database format.')
    return metadata
