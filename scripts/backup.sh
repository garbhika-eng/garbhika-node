#!/usr/bin/env bash
# Encrypted database backup.
#
#   MONGODB_URI=... BACKUP_GPG_RECIPIENT=ops@example.com bash scripts/backup.sh [folder]
#
# Encryption (one is required):
#   BACKUP_GPG_RECIPIENT    public key to encrypt to (preferred: the server cannot decrypt its own backups)
#   BACKUP_PASSPHRASE_FILE  file holding a long random passphrase, readable only by the backup user
# Optional:
#   BACKUP_KEEP             how many backups to keep in the folder (default 14)
#   BACKUP_REMOTE           rclone destination for an off-server copy, e.g. b2:garbhika-backups
# Keep HEALTH_DATA_KEY somewhere else: a restored database is unreadable without it.
set -euo pipefail
umask 077

: "${MONGODB_URI:?Set MONGODB_URI}"
DIR="${1:-${BACKUP_DIR:-backups}}"
KEEP="${BACKUP_KEEP:-14}"
if [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
  encrypt=(--encrypt --recipient "$BACKUP_GPG_RECIPIENT" --trust-model always)
elif [[ -n "${BACKUP_PASSPHRASE_FILE:-}" && -s "${BACKUP_PASSPHRASE_FILE:-}" ]]; then
  encrypt=(--symmetric --cipher-algo AES256 --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE")
else
  echo "Not writing an unencrypted backup. Set BACKUP_GPG_RECIPIENT or BACKUP_PASSPHRASE_FILE." >&2
  exit 1
fi
for tool in mongodump gpg sha256sum; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed." >&2; exit 1; }
done

mkdir -p "$DIR"
name="garbhika-$(date -u +%Y%m%dT%H%M%SZ).archive.gz.gpg"
work="$(mktemp -d)"
trap 'rm -rf "$work" "$DIR/.$name.partial"' EXIT
# A config file keeps the database password out of the process list.
printf "uri: '%s'\n" "${MONGODB_URI//\'/\'\'}" > "$work/mongo.yaml"

mongodump --config="$work/mongo.yaml" --archive --gzip --quiet | gpg --batch --yes "${encrypt[@]}" --output "$DIR/.$name.partial"
mv "$DIR/.$name.partial" "$DIR/$name"
(cd "$DIR" && sha256sum "$name" > "$name.sha256")
echo "Backup written: $DIR/$name ($(du -h "$DIR/$name" | cut -f1))"

# Names sort by time, so everything before the newest $KEEP can go.
mapfile -t old < <(find "$DIR" -maxdepth 1 -name 'garbhika-*.archive.gz.gpg' | sort -r | tail -n +"$((KEEP + 1))")
for file in "${old[@]}"; do rm -f -- "$file" "$file.sha256"; done

if [[ -n "${BACKUP_REMOTE:-}" ]]; then
  rclone copy "$DIR/$name" "$BACKUP_REMOTE" && rclone copy "$DIR/$name.sha256" "$BACKUP_REMOTE"
  echo "Off-server copy sent to $BACKUP_REMOTE"
else
  echo "Reminder: copy this file off the server (set BACKUP_REMOTE)."
fi
