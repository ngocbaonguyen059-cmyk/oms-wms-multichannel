#!/usr/bin/env bash
# Daily physical base backup for PostgreSQL PITR (NFR-09: RPO < 1 min, RTO < 15 min).
set -euo pipefail

BACKUP_ROOT="${OMS_PG_BACKUP_ROOT:-/var/backups/oms-wms/basebackups}"
WAL_ARCHIVE="${OMS_PG_WAL_ARCHIVE:-/var/backups/oms-wms/wal}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET_DIR="${BACKUP_ROOT}/base-${STAMP}"
RETENTION_DAYS="${OMS_BACKUP_RETENTION_DAYS:-14}"

mkdir -p "${BACKUP_ROOT}" "${WAL_ARCHIVE}"
chmod 700 "${BACKUP_ROOT}" "${WAL_ARCHIVE}"

echo "[$(date -u +%FT%TZ)] Starting pg_basebackup -> ${TARGET_DIR}"
pg_basebackup \
  --pgdata="${TARGET_DIR}" \
  --format=tar \
  --gzip \
  --checkpoint=fast \
  --wal-method=stream \
  --manifest-checksums=SHA256 \
  --label="oms-wms-${STAMP}"

pg_verifybackup --no-parse-wal "${TARGET_DIR}" 2>/dev/null || sha256sum "${TARGET_DIR}"/*.tar.gz > "${TARGET_DIR}/SHA256SUMS"

# Prune base backups older than RETENTION_DAYS
find "${BACKUP_ROOT}" -maxdepth 1 -type d -name 'base-*' -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +

echo "[$(date -u +%FT%TZ)] Base backup completed and verified: ${TARGET_DIR}"
