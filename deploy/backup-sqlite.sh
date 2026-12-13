#!/usr/bin/env bash
# Daily SQLite WAL online backup script with 14-day retention for WeaveSync Edge Gateway.
set -euo pipefail

DB_PATH="${SQLITE_DB_PATH:-/opt/weavesync/deploy/data/sqlite/outbox.db}"
BACKUP_DIR="${SQLITE_BACKUP_DIR:-/opt/weavesync/deploy/data/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

if [ ! -f "$DB_PATH" ]; then
  echo "[BACKUP] Database file not found at $DB_PATH; skipping."
  exit 0
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/outbox-$STAMP.db"

sqlite3 "$DB_PATH" ".backup '$TARGET'"
sqlite3 "$TARGET" "PRAGMA integrity_check;" | grep -qx "ok"

find "$BACKUP_DIR" -name "outbox-*.db" -type f -mtime +"$RETENTION_DAYS" -delete
echo "[BACKUP] Verified backup created: $TARGET (retention=${RETENTION_DAYS}d)"
