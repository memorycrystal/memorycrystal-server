#!/bin/sh
# Prepares the volume as root, then runs everything as the unprivileged user "node".
set -eu
if [ -n "${RAILWAY_ENVIRONMENT_ID:-}" ] && [ -z "${RAILWAY_VOLUME_MOUNT_PATH:-}" ]; then
  echo "[memory-crystal] No volume is attached. Every memory would be lost on the next deploy, so this server will not start. Attach a Railway volume mounted at /data and deploy again." >&2
  exit 1
fi
DATA_DIR="${RAILWAY_VOLUME_MOUNT_PATH:-${DATA_DIR:-/data}}"
if [ "${RENDER:-}" = true ] && ! mountpoint -q "$DATA_DIR"; then
  echo "[memory-crystal] No disk is attached. Every memory would be lost on the next deploy, so this server will not start. Attach a Render disk mounted at $DATA_DIR and deploy again." >&2
  exit 1
fi
export DATA_DIR HOME=/home/node
if [ "$(id -u)" = 0 ]; then
  # Only these two folders are ours; the volume itself stays as the platform made it.
  for name in memorycrystal convex-backend; do
    [ -L "$DATA_DIR/$name" ] && { echo "[memory-crystal] $DATA_DIR/$name must not be a link" >&2; exit 1; }
    [ -d "$DATA_DIR/$name" ] || install -d -m 0700 -o node -g node "$DATA_DIR/$name"
  done
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs -- node /app/server/main.mjs
fi
exec node /app/server/main.mjs
