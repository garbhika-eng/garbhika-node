#!/usr/bin/env bash
# Restore an encrypted backup, or rehearse a restore into a scratch database.
#
#   RESTORE_URI=mongodb://admin:...@host:27017/?authSource=admin bash scripts/restore.sh <backup.gpg> --into garbhika_rehearsal
#
# RESTORE_URI must not name a database. Without --into the original database names are used, and that
# (or overwriting existing data) needs CONFIRM_OVERWRITE=yes.
# BACKUP_PASSPHRASE_FILE is needed for passphrase backups; key backups use your gpg private key.
set -euo pipefail
umask 077

file="${1:-}"
[[ -f "$file" ]] || { echo "Usage: restore.sh <backup file> [--into <database>]" >&2; exit 1; }
: "${RESTORE_URI:?Set RESTORE_URI to the database server to restore into}"
into=""
if [[ "${2:-}" == "--into" ]]; then into="${3:?--into needs a database name}"; fi

if [[ -z "$into" && "${CONFIRM_OVERWRITE:-}" != yes ]]; then
  echo "Restoring over the original database replaces data. Use --into <name> to rehearse, or set CONFIRM_OVERWRITE=yes." >&2
  exit 1
fi
if [[ -f "$file.sha256" ]]; then
  (cd "$(dirname "$file")" && sha256sum --quiet -c "$(basename "$file").sha256")
else
  echo "Warning: no checksum file beside this backup." >&2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
printf "uri: '%s'\n" "${RESTORE_URI//\'/\'\'}" > "$work/mongo.yaml"
decrypt=(--batch --quiet --decrypt)
[[ -n "${BACKUP_PASSPHRASE_FILE:-}" ]] && decrypt+=(--pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE")

options=(--config="$work/mongo.yaml" --archive --gzip --stopOnError)
if [[ -n "$into" ]]; then
  options+=(--nsFrom='$source$.$collection$' --nsTo="$into"'.$collection$')
else
  options+=(--drop)
fi
gpg "${decrypt[@]}" "$file" | mongorestore "${options[@]}"
