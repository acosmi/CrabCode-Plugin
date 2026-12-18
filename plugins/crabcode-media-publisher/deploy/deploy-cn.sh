#!/usr/bin/env bash
# Reproducible release deployment script for CrabPublish Hub on CN production host.
# Runs locally via SSH key; never embeds secrets or touches nexus-backend binaries.
set -euo pipefail

SSH_HOST="${CRABPUBLISH_SSH_HOST:-root@59.110.139.37}"
SSH_KEY="${CRABPUBLISH_SSH_KEY:?Set CRABPUBLISH_SSH_KEY to SSH private key path}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)"
REMOTE_BASE="/opt/acosmi/crabpublish-hub"
REMOTE_RELEASE="${REMOTE_BASE}/releases/${RELEASE_ID}"

if [[ ! -f "${PLUGIN_DIR}/dist/hub-server.js" ]]; then
  echo "ERROR: ${PLUGIN_DIR}/dist/hub-server.js missing; run bun run build:hub first" >&2
  exit 1
fi

SSH_OPTS=(-i "${SSH_KEY}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new)

ssh "${SSH_OPTS[@]}" "${SSH_HOST}" "mkdir -p '${REMOTE_RELEASE}/dist' '${REMOTE_RELEASE}/migrations'"
scp "${SSH_OPTS[@]}" "${PLUGIN_DIR}/dist/hub-server.js" "${SSH_HOST}:${REMOTE_RELEASE}/dist/hub-server.js"
scp "${SSH_OPTS[@]}" "${PLUGIN_DIR}/migrations/001_initial.sql" "${SSH_HOST}:${REMOTE_RELEASE}/migrations/001_initial.sql"
scp "${SSH_OPTS[@]}" "${SCRIPT_DIR}/crabpublish-hub.service" "${SSH_HOST}:/etc/systemd/system/crabpublish-hub.service"

ssh "${SSH_OPTS[@]}" "${SSH_HOST}" "
  set -euo pipefail
  chown -R crabpublish:crabpublish '${REMOTE_RELEASE}'
  ln -sfn '${REMOTE_RELEASE}' '${REMOTE_BASE}/current'
  systemctl daemon-reload
  systemctl enable crabpublish-hub.service
  systemctl restart crabpublish-hub.service
  sleep 2
  systemctl is-active --quiet crabpublish-hub.service
  curl -fsS http://127.0.0.1:4180/publish-hub/health/live
  echo
  curl -fsS http://127.0.0.1:4180/publish-hub/health/ready
  echo
"
