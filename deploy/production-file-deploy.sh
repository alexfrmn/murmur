#!/usr/bin/env bash
# File-level production deploy for the live /opt/lifecoach/mur-mur-v2 tree.
#
# The production tree intentionally keeps local state, secrets, node_modules, and
# site glue outside a normal git checkout. This script clones main, builds dist,
# runs the non-network regression gates, then copies only an audited allowlist of
# runtime files. It never restarts the shared NATS broker.
set -euo pipefail

DST="${MURMUR_DEPLOY_DST:-/opt/lifecoach/mur-mur-v2}"
REPO="${MURMUR_DEPLOY_REPO:-https://github.com/alexfrmn/murmur.git}"
REF="${MURMUR_DEPLOY_REF:-main}"
RUN_TESTS="${MURMUR_DEPLOY_TESTS:-1}"
RESTART_SERVICES="${MURMUR_DEPLOY_RESTART:-1}"
RESTART_ORDER="${MURMUR_DEPLOY_RESTART_ORDER:-murmur-daemon-codex-volt murmur-daemon-jarvis}"

FILES=(
  "package.json"
  "package-lock.json"
  "tsconfig.json"
  "packages/core/package.json"
  "packages/core/tsconfig.json"
  "packages/core/src/index.ts"
  "packages/core/src/nats-acl.ts"
  "packages/core/dist/src/nats-acl.js"
  "packages/core/dist/src/nats-acl.d.ts"
  "packages/core/src/nats-security.ts"
  "packages/core/dist/src/nats-security.js"
  "packages/core/dist/src/nats-security.d.ts"
  "packages/core/src/installation.ts"
  "packages/core/dist/src/installation.js"
  "packages/core/dist/src/installation.d.ts"
  "packages/core/src/channel.ts"
  "packages/core/src/discovery.ts"
  "packages/core/src/lease.ts"
  "packages/core/dist/src/index.js"
  "packages/core/dist/src/index.d.ts"
  "packages/core/dist/src/channel.js"
  "packages/core/dist/src/channel.d.ts"
  "packages/core/dist/src/discovery.js"
  "packages/core/dist/src/discovery.d.ts"
  "packages/core/dist/src/lease.js"
  "packages/core/dist/src/lease.d.ts"
  "packages/core/src/private-sqlite.ts"
  "packages/core/dist/src/private-sqlite.js"
  "packages/core/dist/src/private-sqlite.d.ts"
  "packages/core/src/subjects.ts"
  "packages/core/dist/src/subjects.js"
  "packages/core/dist/src/subjects.d.ts"
  "packages/core/src/outbox-attention.ts"
  "packages/core/dist/src/outbox-attention.js"
  "packages/core/dist/src/outbox-attention.d.ts"
  "packages/broker-nats/package.json"
  "packages/broker-nats/tsconfig.json"
  "packages/broker-nats/src/index.ts"
  "packages/broker-nats/dist/src/index.js"
  "packages/broker-nats/dist/src/index.d.ts"
  "packages/broker-nats/src/link-tracker.ts"
  "packages/broker-nats/dist/src/link-tracker.js"
  "packages/broker-nats/dist/src/link-tracker.d.ts"
  "packages/mcp-server/package.json"
  "packages/mcp-server/tsconfig.json"
  "packages/mcp-server/src/index.ts"
  "packages/mcp-server/src/instructions.ts"
  "packages/mcp-server/dist/src/instructions.js"
  "packages/mcp-server/dist/src/instructions.d.ts"
  "packages/mcp-server/src/request-reply.ts"
  "packages/mcp-server/dist/src/index.js"
  "packages/mcp-server/dist/src/index.d.ts"
  "packages/mcp-server/dist/src/request-reply.js"
  "packages/mcp-server/dist/src/request-reply.d.ts"
  "packages/mcp-server/src/codex-routing.ts"
  "packages/mcp-server/dist/src/codex-routing.js"
  "packages/mcp-server/dist/src/codex-routing.d.ts"
  "packages/mcp-server/src/agent-config.ts"
  "packages/mcp-server/dist/src/agent-config.js"
  "packages/mcp-server/dist/src/agent-config.d.ts"
  "packages/broker-ws/package.json"
  "packages/broker-ws/tsconfig.json"
  "packages/broker-ws/src/index.ts"
  "packages/broker-ws/dist/src/index.js"
  "packages/broker-ws/dist/src/index.d.ts"
  "packages/security/package.json"
  "packages/security/dist/src/index.js"
  "packages/security/dist/src/index.d.ts"
  "packages/observability/package.json"
  "packages/observability/tsconfig.json"
  "packages/observability/src/index.ts"
  "packages/observability/dist/src/index.js"
  "packages/observability/dist/src/index.d.ts"
  "packages/federation/package.json"
  "packages/federation/dist/src/index.js"
  "packages/federation/dist/src/index.d.ts"
  "packages/federation-nats/package.json"
  "packages/bridge-murmur/package.json"
  "packages/bridge-openclaw/package.json"
  "packages/bridge-telegram/package.json"
  "scripts/murmur-daemon.mjs"
  "scripts/murmur-mcp-channel-server.mjs"
  "scripts/murmur-auth-token.mjs"
  "scripts/ack-security.mjs"
  "scripts/auth-security.mjs"
  "scripts/daemon-contacts.mjs"
  "scripts/daemon-flush-tick.mjs"
  "scripts/history-retention.mjs"
  "scripts/daemon-observation.mjs"
  "scripts/daemon-link-watch.mjs"
  "scripts/doctor-protocol.mjs"
  "scripts/wake-drain-claude.mjs"
  "scripts/murmur-jetstream-advisory.mjs"
  "scripts/codex-app-server-wake.mjs"
  "scripts/owner-review-store.mjs"
  "scripts/wake-monitor.mjs"
  "scripts/prometheus-exporter.mjs"
  "scripts/secure-state.mjs"
  "scripts/lease.mjs"
  "scripts/notify-router.mjs"
  "scripts/agent-config-init.mjs"
  "scripts/murmur-shell-send.mjs"
  "scripts/codex-murmur-coldstart-watch.py"
)

# Every relative import reachable from the deployed scripts must itself be in FILES.
# Without this the allowlist silently rots: a new module lands in the repo, the daemon
# starts importing it, the deploy copies the importer but not the import, and the live
# daemon dies on ERR_MODULE_NOT_FOUND at restart — after the old code is already gone.
verify_local_imports() {
  local root="$1" missing=0 f m resolved
  for f in "${FILES[@]}"; do
    case "$f" in *.mjs|*.js) ;; *) continue ;; esac
    [ -f "$root/$f" ] || continue
    # Both quote styles and parent-relative paths count: daemon-contacts.mjs imports
    # '../packages/mcp-server/dist/src/agent-config.js' with single quotes, and the
    # earlier pattern let that slip past the gate while the file was absent live.
    while IFS= read -r m; do
      resolved="$(realpath -m --relative-to="$root" "$root/$(dirname "$f")/$m")"
      if ! printf '%s\n' "${FILES[@]}" | grep -qxF "$resolved"; then
        echo "DEPLOY ABORT: $f imports $m -> '$resolved' is not in the deploy allowlist" >&2
        missing=1
      fi
    done < <(grep -ohE "from ['\"]\.\.?/[^'\"]+['\"]" "$root/$f" 2>/dev/null | grep -oE "\.\.?/[^'\"]+")
  done
  return $missing
}

require_root() {
  if [ "$(id -u)" != "0" ]; then
    echo "FAIL: must run as root" >&2
    exit 1
  fi
}

copy_one() {
  local src="$1" dst="$2" backup_dir="$3"
  if [ ! -f "$src" ]; then
    echo "FAIL: missing built source file: $src" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dst")" "$(dirname "$backup_dir/$dst")"
  if [ -f "$dst" ]; then
    cp -a "$dst" "$backup_dir/$dst"
  fi
  install -o root -g root -m 0644 "$src" "$dst"
  echo "  deployed: ${dst#$DST/}"
}

health() {
  systemctl show "$1" -p ActiveState,SubState,MainPID,NRestarts --value | paste -sd' '
}

require_root
if [ ! -d "$DST" ]; then
  echo "FAIL: destination does not exist: $DST" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== fetch =="
git clone --quiet --depth 30 --branch "$REF" "$REPO" "$tmp/repo"
cd "$tmp/repo"
echo "  source HEAD: $(git rev-parse HEAD)"

echo "== install + build =="
npm ci
npm run build

if [ "$RUN_TESTS" = "1" ]; then
  echo "== tests =="
  npm run test:unit
  npm run test:core
fi

echo "== sanity gates =="
verify_local_imports "$tmp/repo" || {
  echo "FAIL: deploy allowlist is missing a module the deployed code imports" >&2
  exit 1
}
test -f packages/core/dist/src/channel.js || { echo "FAIL: core channel dist missing"; exit 1; }
grep -q "ChannelRosterStore" packages/core/dist/src/channel.js || { echo "FAIL: core dist missing ChannelRosterStore"; exit 1; }
grep -q "./channel.js" packages/core/dist/src/index.js || { echo "FAIL: core index missing channel export"; exit 1; }
grep -q "max_deliver" packages/broker-nats/dist/src/index.js || { echo "FAIL: broker missing JetStream max_deliver"; exit 1; }
grep -q "ChannelRosterStore" scripts/murmur-daemon.mjs || { echo "FAIL: daemon missing channel roster wiring"; exit 1; }
grep -q "buildChannelThreadStartBinding" scripts/codex-app-server-wake.mjs || { echo "FAIL: wake script missing N3 binding"; exit 1; }
if grep -q "payload\\??\\.threadStartBinding\\|payload\\[.*threadStartBinding" scripts/codex-app-server-wake.mjs; then
  echo "FAIL: wake script must not trust remote payload threadStartBinding" >&2
  exit 1
fi

echo "== backup + copy allowlist =="
ts="$(date -u +%Y%m%dT%H%M%SZ)"
backup_dir="/opt/lifecoach/backups/murmur-file-deploy/$ts"
mkdir -p "$backup_dir"
printf '%s\n' "$(git rev-parse HEAD)" > "$backup_dir/source-head.txt"
for file in "${FILES[@]}"; do
  copy_one "$tmp/repo/$file" "$DST/$file" "$backup_dir"
done

echo "== runtime import smoke =="
(cd "$DST" && node --input-type=module -e "import { ChannelRosterStore, buildChannelThreadStartBinding } from '@murmurv2/core'; if (!ChannelRosterStore || !buildChannelThreadStartBinding) process.exit(1); console.log('  core channel exports ok');")

if [ "$RESTART_SERVICES" = "1" ]; then
  echo "== restart daemons (shared NATS untouched) =="
  for svc in $RESTART_ORDER; do
    systemctl restart "$svc"
    sleep 4
    echo "  $svc: $(health "$svc")"
    systemctl is-active --quiet "$svc" || { echo "FAIL: $svc not active after restart"; exit 1; }
  done
else
  echo "== restart skipped (MURMUR_DEPLOY_RESTART=0) =="
fi

echo "== DONE: production file deploy complete =="
