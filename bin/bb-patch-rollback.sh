#!/usr/bin/env bash
# Rollback /Applications/bb.app runtime (node_modules/bb-app) to a verified backup.
# Refuses to stop a healthy BB instance while runningThreadCount > 0.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

REQUESTED_BACKUP_ID=""
AUTO_MODE=0
SELECT_ONLY=0
RESTORE_DB=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup-id)
      REQUESTED_BACKUP_ID="$2"
      shift 2
      ;;
    --auto)
      AUTO_MODE=1
      shift
      ;;
    --select-only)
      SELECT_ONLY=1
      shift
      ;;
    --restore-db)
      RESTORE_DB=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-patch-rollback.sh [--backup-id <id>] [--auto] [--select-only] [--restore-db]

Options:
  --backup-id <id>   Specific backup directory name in $STATE_ROOT/backups
  --auto             Triggered automatically after post-start health gate failure
  --select-only      Only resolve and print the target backup directory without modifying anything
  --restore-db       Also restore bb.db.bak from the selected backup
EOF
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

BACKUP_DIR="$(select_rollback_backup "$REQUESTED_BACKUP_ID" || true)"
if [[ -z "$BACKUP_DIR" || ! -d "$BACKUP_DIR/bb-app" ]]; then
  log_error "No valid rollback backup found in $STATE_ROOT/backups"
  exit "$EXIT_ROLLBACK_FAILED"
fi

if [[ "$SELECT_ONLY" -eq 1 ]]; then
  printf '%s\n' "$BACKUP_DIR"
  exit 0
fi

# Safety check: if BB is healthy, ensure runningThreadCount == 0 before stopping
if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" != "1" ]] && curl -fsS --max-time 3 "$BB_SERVER_URL/health" >/dev/null 2>&1; then
  RUNNING_THREADS="$(bb updates app status --json 2>/dev/null | "$NODE_BIN" -e '
    let s = "";
    process.stdin.on("data", (d) => s += d);
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        process.stdout.write(String(j.runningThreadCount ?? 0));
      } catch {
        process.stdout.write("0");
      }
    });
  ' || echo "0")"
  if [[ "$AUTO_MODE" -eq 0 && "${RUNNING_THREADS:-0}" -gt 0 ]]; then
    log_error "Refusing manual rollback while runningThreadCount=$RUNNING_THREADS (> 0)."
    exit "$EXIT_PREFLIGHT"
  fi
fi

log_info "Rolling back runtime from backup: $BACKUP_DIR"

# Stop BB if running and not in mock test mode
if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" != "1" ]]; then
  if pgrep -f "$BB_APP_BUNDLE/Contents/MacOS/bb" >/dev/null 2>&1; then
    log_info "Stopping $BB_APP_BUNDLE..."
    pkill -TERM -f "$BB_APP_BUNDLE/Contents/MacOS/bb" 2>/dev/null || true
    for _ in $(seq 1 15); do
      if ! pgrep -f "$BB_APP_BUNDLE/Contents/MacOS/bb" >/dev/null 2>&1 && \
         ! curl -fsS --max-time 1 "$BB_SERVER_URL/health" >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
  fi
fi

# Atomic swap on same filesystem
mkdir -p "$BB_APP_NODE_MODULES"
rm -rf "$BB_APP_NODE_MODULES/bb-app.rollback.$$"
cp -a "$BACKUP_DIR/bb-app" "$BB_APP_NODE_MODULES/bb-app.rollback.$$"

if [[ -d "$BB_APP_NODE_MODULES/bb-app" ]]; then
  mv "$BB_APP_NODE_MODULES/bb-app" "$BB_APP_NODE_MODULES/bb-app.failed.$$"
fi
mv "$BB_APP_NODE_MODULES/bb-app.rollback.$$" "$BB_APP_NODE_MODULES/bb-app"
rm -rf "$BB_APP_NODE_MODULES/bb-app.failed.$$"

if [[ "$RESTORE_DB" -eq 1 && -f "$BACKUP_DIR/bb.db.bak" ]]; then
  log_info "Restoring SQLite database from $BACKUP_DIR/bb.db.bak..."
  cp -a "$BACKUP_DIR/bb.db.bak" "$BB_DATA_DIR/bb.db"
fi

if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" != "1" && "$ALWAYS_KEEP_BB_RUNNING" == "1" ]]; then
  log_info "Starting $BB_APP_BUNDLE..."
  /usr/bin/open -g -a "$BB_APP_BUNDLE"
  healthy=0
  for _ in $(seq 1 "$HEALTH_CHECK_TIMEOUT_SEC"); do
    if curl -fsS --max-time 2 "$BB_SERVER_URL/health" 2>/dev/null | grep -q '"ok":true'; then
      healthy=1
      break
    fi
    sleep 1
  done
  if [[ "$healthy" -ne 1 ]]; then
    log_error "Rollback completed on disk, but post-rollback /health check failed!"
    exit "$EXIT_ROLLBACK_FAILED"
  fi
fi

# Record rollback timestamp in status.json
"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const [stateRoot, backupId] = process.argv.slice(1);
  const statusPath = path.join(stateRoot, "state", "status.json");
  let data = {};
  if (fs.existsSync(statusPath)) {
    try { data = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch {}
  }
  data.rollback = data.rollback || {};
  data.rollback.availableBackupId = backupId;
  data.rollback.lastRollbackAt = new Date().toISOString();
  fs.writeFileSync(statusPath, JSON.stringify(data, null, 2) + "\n");
' "$STATE_ROOT" "$(basename "$BACKUP_DIR")"

update_status_json "rolled_back"
log_info "Rollback to $(basename "$BACKUP_DIR") completed."
exit 0
