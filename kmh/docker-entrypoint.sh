#!/bin/sh
set -e

# A Railway volume mounts root-owned and masks whatever ownership the image
# gave the directory, so the unprivileged `node` user cannot create the per-user
# upload folders underneath it. The mount only exists at runtime, so this is the
# first moment the ownership can be corrected.
#
# Privileges are dropped immediately afterwards: the app itself never runs as
# root. `exec` keeps PID 1 so signals and shutdown still reach node.
if [ -d /app/uploads ]; then
  chown node:node /app/uploads || true
  # Only the directories LibreChat creates under the mount, not a blind -R over
  # every uploaded file, which would scale with the corpus on every boot.
  for d in /app/uploads/temp /app/uploads/images /app/uploads/public-images; do
    mkdir -p "$d" && chown node:node "$d" || true
  done

  # Pasted images, avatars and generated images go to client/public/images
  # (api/config/paths.js imageOutput), which is inside the image, not the
  # volume, so every redeploy wiped them and chats holding one failed with
  # ENOENT. Point it at the volume. Anything already written there (a container
  # that booted before this) is moved over first.
  IMG=/app/client/public/images
  if [ ! -L "$IMG" ]; then
    if [ -d "$IMG" ]; then
      cp -a "$IMG"/. /app/uploads/public-images/ 2>/dev/null || true
      rm -rf "$IMG"
    fi
    ln -s /app/uploads/public-images "$IMG"
    chown -h node:node "$IMG" || true
  fi
fi

exec su-exec node "$@"
