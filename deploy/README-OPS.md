# Production Ops Quick Checklist

1. **Off-site backups:** Schedule `deploy/offsite-backup.sh` via cron (e.g. `30 2 * * *`). Set `OFFSITE_DEST`, `AGE_RECIPIENT` (recommended), and `ALERT_WEBHOOK`.
2. **Encryption keys:** Set `WEBSHOP_SECRET_KEY` (32-byte hex or base64, separate from `signing-key.pem`) in `deploy/.env`. If omitted, a local `webshop-key.bin` (0600) is created next to the SQLite database.
3. **Device-key rollout:** After users are updated, set `REQUIRE_DEVICE_KEY=1` in `deploy/.env` to reject legacy unbound bearer tokens.
4. **Docker secrets:** Ensure files mounted into `/secrets` are readable by UID 1000 (`node`) — e.g. `chown 1000:1000` or group-readable `0640`.
5. **Repo hygiene:** Move old root `.apk`, `.log`, and backup `.zip` files out to a separate archive folder before initializing Git or distributing source.
