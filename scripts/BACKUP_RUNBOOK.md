# SAINT HRMS — MongoDB Backup Runbook

DB is **self-hosted MongoDB** on the VPS `103.205.64.78:27017` (db `ems_saint` + per-tenant DBs).
Backups use a **full-instance `mongodump`** so every tenant DB is captured automatically.

## One-time setup (on the DB server)

```bash
# 1. Tools
sudo apt-get update && sudo apt-get install -y mongodb-database-tools   # mongodump/mongorestore
# (optional, for off-box copy) install rclone and configure a remote:
#   curl https://rclone.org/install.sh | sudo bash && rclone config

# 2. Place the script
sudo mkdir -p /opt/saint-hrms
sudo cp backup-mongo.sh /opt/saint-hrms/backup-mongo.sh
sudo chmod 700 /opt/saint-hrms/backup-mongo.sh

# 3. Edit config block: set MONGO_PASS and ONE off-box target
sudo nano /opt/saint-hrms/backup-mongo.sh

# 4. Test run + confirm an archive is produced and copied off-box
sudo /opt/saint-hrms/backup-mongo.sh
ls -lh /var/backups/saint-hrms/
```

## Schedule (daily at 02:30 server time)

```bash
sudo crontab -e
# add:
30 2 * * * /opt/saint-hrms/backup-mongo.sh >> /var/log/saint-hrms-backup.log 2>&1
```

## Verify the backup is real (do this ONCE — untested backup ≠ backup)

Restore into a throwaway db name and check a collection count:

```bash
mongorestore --gzip --archive=/var/backups/saint-hrms/ems_saint-YYYY-MM-DD_HHMM.gz \
  --nsFrom="ems_saint.*" --nsTo="ems_saint_restoretest.*" \
  --uri="mongodb://yogi_db_user:PASS@localhost:27017/?authSource=admin"

mongosh "mongodb://yogi_db_user:PASS@localhost:27017/ems_saint_restoretest?authSource=admin" \
  --eval 'db.employees.countDocuments()'

# cleanup
mongosh "...ems_saint_restoretest..." --eval 'db.dropDatabase()'
```

## Off-box note
The script copies each archive to `RCLONE_REMOTE` (Azure Blob / S3 / B2) or `SCP_TARGET`.
A dump that stays on the same VPS disk is lost if the VPS dies — always keep one configured.

## Retention
Local dumps older than `RETENTION_DAYS` (default 7) are auto-deleted each run.
For longer history, set lifecycle/retention rules on the off-box bucket (e.g. keep 30/90 days).
