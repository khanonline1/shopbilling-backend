#!/usr/bin/env bash
# Nightly off-site encrypted backup uploader + failure alert webhook.
# Required env:
#   BACKUP_DIR   (default: /data/backups)
#   OFFSITE_DEST (e.g. s3://my-bucket/shop-billing/  or rclone remote:path)
# Optional env:
#   AGE_RECIPIENT (public key for age encryption before upload)
#   ALERT_WEBHOOK (Slack/Discord/Telegram-bridge POST URL notified on failure)
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/data/backups}"
OFFSITE_DEST="${OFFSITE_DEST:?Set OFFSITE_DEST (e.g. s3://bucket/prefix/ or rclone remote:path)}"
ALERT_WEBHOOK="${ALERT_WEBHOOK:-}"

alert() {
  local msg="$1"
  echo "ERROR: $msg" >&2
  if [[ -n "$ALERT_WEBHOOK" ]]; then
    curl -fsS -X POST -H 'content-type: application/json' \
      -d "{\"text\":\"[Shop Billing Backup] ${msg//\"/\'}\"}" "$ALERT_WEBHOOK" >/dev/null || true
  fi
}

trap 'alert "Off-site backup failed on line $LINENO."' ERR

LATEST="$(ls -1t "${BACKUP_DIR}"/entitlements-*.sqlite 2>/dev/null | head -n 1 || true)"
if [[ -z "$LATEST" ]]; then
  alert "No backup file found in ${BACKUP_DIR}."
  exit 1
fi

UPLOAD_PATH="$LATEST"
TEMP_ENC=""
cleanup() { [[ -n "$TEMP_ENC" ]] && rm -f "$TEMP_ENC"; }
trap cleanup EXIT

if [[ -n "${AGE_RECIPIENT:-}" ]]; then
  TEMP_ENC="$(mktemp /tmp/sb-backup-XXXXXX.sqlite.age)"
  age -r "$AGE_RECIPIENT" -o "$TEMP_ENC" "$LATEST"
  UPLOAD_PATH="$TEMP_ENC"
  DEST_NAME="$(basename "$LATEST").age"
else
  DEST_NAME="$(basename "$LATEST")"
fi

if [[ "$OFFSITE_DEST" == s3://* ]]; then
  aws s3 cp "$UPLOAD_PATH" "${OFFSITE_DEST%/}/${DEST_NAME}" --only-show-errors
elif command -v rclone >/dev/null 2>&1; then
  rclone copyto "$UPLOAD_PATH" "${OFFSITE_DEST%/}/${DEST_NAME}"
else
  alert "Neither s3:// (aws cli) nor rclone is available for ${OFFSITE_DEST}."
  exit 1
fi

echo "Uploaded ${DEST_NAME} to ${OFFSITE_DEST%/}/"
