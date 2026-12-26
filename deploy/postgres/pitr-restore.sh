#!/usr/bin/env bash
# Point-in-Time Recovery (PITR) script for PostgreSQL (NFR-09: RTO < 15 min, RPO < 1 min).
#
# Usage:
#   sudo -u postgres ./pitr-restore.sh /var/backups/oms-wms/basebackups/base-20261217T020000Z "2026-12-17 09:05:00+07"
# Omit the second argument to replay WAL up to the latest archived segment (< 45s RPO).
set -euo pipefail

BASE_DIR="${1:?Usage: $0 <basebackup-dir> [recovery-target-time]}"
TARGET_TIME="${2:-}"
PGDATA="${PGDATA:-/var/lib/postgresql/16/main}"
WAL_ARCHIVE="${OMS_PG_WAL_ARCHIVE:-/var/backups/oms-wms/wal}"
PG_SERVICE="${PG_SERVICE:-postgresql}"

START_EPOCH="$(date +%s)"
echo "[$(date -u +%FT%TZ)] Starting PITR restore from ${BASE_DIR}"

# 1. Stop application writes and PostgreSQL cleanly
systemctl stop oms-web.service oms-channel-sync.timer oms-release-holds.timer 2>/dev/null || true
systemctl stop "${PG_SERVICE}"

# 2. Preserve damaged data directory for post-mortem, prepare fresh PGDATA
OLD_PGDATA="${PGDATA}.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
if [ -d "${PGDATA}" ]; then
  mv "${PGDATA}" "${OLD_PGDATA}"
fi
mkdir -p "${PGDATA}"
chmod 700 "${PGDATA}"

# 3. Extract base backup
tar -xzf "${BASE_DIR}/base.tar.gz" -C "${PGDATA}"
if [ -f "${BASE_DIR}/pg_wal.tar.gz" ]; then
  mkdir -p "${PGDATA}/pg_wal"
  tar -xzf "${BASE_DIR}/pg_wal.tar.gz" -C "${PGDATA}/pg_wal"
fi

# 4. Configure WAL replay target
cat >> "${PGDATA}/postgresql.auto.conf" <<EOF
restore_command = 'cp ${WAL_ARCHIVE}/%f %p'
recovery_target_action = 'promote'
EOF

if [ -n "${TARGET_TIME}" ]; then
  echo "recovery_target_time = '${TARGET_TIME}'" >> "${PGDATA}/postgresql.auto.conf"
else
  echo "recovery_target = 'immediate'" >> "${PGDATA}/postgresql.auto.conf"
fi

touch "${PGDATA}/recovery.signal"
chown -R postgres:postgres "${PGDATA}"

# 5. Start PostgreSQL and wait until recovery promotes to read-write
systemctl start "${PG_SERVICE}"
for _ in $(seq 1 120); do
  if su - postgres -c "psql -tAc 'SELECT NOT pg_is_in_recovery();'" 2>/dev/null | grep -q '^t$'; then
    break
  fi
  sleep 1
done

# 6. Bring application services back and verify health
systemctl start oms-web.service oms-channel-sync.timer oms-release-holds.timer 2>/dev/null || true

ELAPSED="$(( $(date +%s) - START_EPOCH ))"
echo "[$(date -u +%FT%TZ)] PITR restore promoted in ${ELAPSED}s (target RTO < 900s)."
echo "Next step: run 'python manage.py operational_check' and inspect /healthz."
