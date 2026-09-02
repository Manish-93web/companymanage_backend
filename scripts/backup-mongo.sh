#!/usr/bin/env bash
###############################################################################
# SAINT HRMS - MongoDB backup
#
# Runs a FULL-INSTANCE dump (every database) so that ems_saint AND every
# dynamically-created per-tenant database is captured automatically
# (see DB-per-tenant architecture). Output is a single gzip archive,
# timestamped, copied off-box, with automatic retention cleanup.
#
# WHERE TO RUN: on the DB server (103.205.64.78) via cron. Running it on the
# DB host means the dump never travels over the public network.
#
# RESTORE (full instance):
#   mongorestore --gzip --archive=/path/to/ems_saint-YYYY-MM-DD_HHMM.gz \
#     --uri="mongodb://USER:PASS@localhost:27017/?authSource=admin"
#
# RESTORE (single db into a new name, e.g. for tenant recovery):
#   mongorestore --gzip --archive=FILE \
#     --nsInclude="ems_saint.*" --nsFrom="ems_saint.*" --nsTo="ems_saint_restore.*" \
#     --uri="mongodb://USER:PASS@localhost:27017/?authSource=admin"
###############################################################################
set -euo pipefail

### ---- CONFIG (edit these on the server) -----------------------------------
MONGO_USER="yogi_db_user"
MONGO_PASS="CHANGE_ME"                       # keep the real password out of git
MONGO_HOST="localhost"                        # localhost when run ON the DB box
MONGO_PORT="27017"
AUTH_DB="admin"

BACKUP_DIR="/var/backups/saint-hrms"          # local staging dir on the server
RETENTION_DAYS=7                              # delete local dumps older than N days
LOG_FILE="/var/log/saint-hrms-backup.log"

# Off-box copy (pick ONE; leave blank to skip). Requires the tool installed.
#   rclone remote, e.g.  "azure:saint-hrms-backups"  or  "s3:my-bucket/hrms"
RCLONE_REMOTE=""
#   OR a second server via scp, e.g. "user@backup-host:/backups/hrms"
SCP_TARGET=""
### --------------------------------------------------------------------------

timestamp="$(date +%F_%H%M)"
archive="${BACKUP_DIR}/ems_saint-${timestamp}.gz"
uri="mongodb://${MONGO_USER}:${MONGO_PASS}@${MONGO_HOST}:${MONGO_PORT}/?authSource=${AUTH_DB}"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG_FILE"; }

mkdir -p "$BACKUP_DIR"
log "=== Backup start -> ${archive} ==="

# 1. Full-instance dump (all DBs) into a single gzip archive
if mongodump --uri="$uri" --gzip --archive="$archive"; then
  size="$(du -h "$archive" | cut -f1)"
  log "Dump OK (${size})"
else
  log "ERROR: mongodump failed"
  exit 1
fi

# 2. Copy off-box (a backup on the same disk is not a backup)
if [[ -n "$RCLONE_REMOTE" ]]; then
  if rclone copy "$archive" "$RCLONE_REMOTE"; then
    log "Off-box copy OK -> ${RCLONE_REMOTE}"
  else
    log "WARNING: rclone copy failed"
  fi
elif [[ -n "$SCP_TARGET" ]]; then
  if scp "$archive" "$SCP_TARGET"; then
    log "Off-box copy OK -> ${SCP_TARGET}"
  else
    log "WARNING: scp copy failed"
  fi
else
  log "WARNING: no off-box target configured (RCLONE_REMOTE / SCP_TARGET empty)"
fi

# 3. Retention: delete local dumps older than RETENTION_DAYS
deleted="$(find "$BACKUP_DIR" -name 'ems_saint-*.gz' -mtime +"$RETENTION_DAYS" -print -delete | wc -l)"
log "Retention: removed ${deleted} local dump(s) older than ${RETENTION_DAYS}d"

log "=== Backup done ==="
