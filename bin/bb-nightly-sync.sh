#!/usr/bin/env bash
# Main orchestrator for bb-nightly-patches:
# Lock -> Preflight -> Upstream Check -> Isolated Worktree Build & Test ->
# Idle Gate (runningThreadCount == 0) -> Backup -> Atomic Cutover ->
# 6-Step Health Gate -> Commit or Automatic Rollback.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

DRY_RUN=0
DETACH=0
FORCE_REBUILD=0
REAPPLY_FROM_CACHE=0
NO_WAIT_IDLE=0
IGNORE_QUARANTINE=0
TARGET_VERSION=""
TARGET_COMMIT=""
TARBALL_URL=""
TARBALL_INTEGRITY=""
INJECT_FAULT=""
FORWARD_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --detach)
      DETACH=1
      shift
      ;;
    --dry-run|--prepare-only)
      DRY_RUN=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --force-rebuild)
      FORCE_REBUILD=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --reapply-from-cache)
      REAPPLY_FROM_CACHE=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --no-wait-idle)
      NO_WAIT_IDLE=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --ignore-quarantine)
      IGNORE_QUARANTINE=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --target-version)
      TARGET_VERSION="$2"
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    --target-commit)
      TARGET_COMMIT="$2"
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    --tarball-url)
      TARBALL_URL="$2"
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    --tarball-integrity)
      TARBALL_INTEGRITY="$2"
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    --inject-fault)
      INJECT_FAULT="$2"
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-nightly-sync.sh [options]

Options:
  --detach                    Spawn bb-nightly-sync.sh in a new detached OS session (setsid) and return immediately
  --dry-run, --prepare-only   Build, test, and stage runtime without touching live /Applications/bb.app
  --force-rebuild             Rebuild staging image even if cached staging exists
  --reapply-from-cache        Reapply cached staging image if live stamp was overwritten
  --no-wait-idle              Defer immediately if runningThreadCount > 0 instead of polling
  --ignore-quarantine         Proceed even if targetVersion + patchSeriesHash is in quarantine
  --target-version <ver>      Override target bb-app version
  --target-commit <sha>       Override target git commit SHA
  --inject-fault <type>       Fault injection for automated tests: conflict|build|tests|metadata|health-gate
EOF
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

if [[ "$DETACH" -eq 1 ]]; then
  ensure_state_dirs
  SELF_SCRIPT="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
  SPAWNED_PID="$("$NODE_BIN" -e '
    const { spawn } = require("child_process");
    const [scriptPath, ...args] = process.argv.slice(1);
    const child = spawn("/bin/bash", [scriptPath, ...args], {
      detached: true,
      stdio: "ignore",
      env: process.env
    });
    child.unref();
    process.stdout.write(String(child.pid));
  ' "$SELF_SCRIPT" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"})"
  log_info "Spawned detached bb-nightly-sync.sh (pid: $SPAWNED_PID). Logs will be written under $STATE_ROOT/logs/runs/."
  exit 0
fi

ensure_state_dirs

START_EPOCH="$(date +%s)"
STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
RUN_ID="$(date -u +"%Y%m%dT%H%M%SZ")-$$"
RUN_LOG_PATH="$STATE_ROOT/logs/runs/${RUN_ID}.log"
RUN_STATE_DIR="$STATE_ROOT/state/runs/${RUN_ID}"
mkdir -p "$RUN_STATE_DIR"

# Redirect output to both console and bounded run log
exec > >(tee -a "$RUN_LOG_PATH") 2>&1

if ! acquire_lock "$RUN_ID" "bb-nightly-sync"; then
  exit "$EXIT_LOCK_BUSY"
fi
trap 'release_lock' EXIT

write_run_summary_and_status() {
  local final_state="$1"
  local outcome="$2"
  local failed_phase="$3"
  local message="$4"
  local upstream_json="${5:-null}"

  local end_epoch
  end_epoch="$(date +%s)"
  local duration_ms=$(( (end_epoch - START_EPOCH) * 1000 ))
  local finished_at
  finished_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  local last_run_json
  last_run_json="$("$NODE_BIN" -e '
    const [runId, startedAt, finishedAt, durationMs, outcome, failedPhase, message, logPath] = process.argv.slice(1);
    const obj = {
      runId,
      startedAt,
      finishedAt,
      durationMs: Number(durationMs),
      outcome,
      failedPhase: failedPhase === "null" ? null : failedPhase,
      message,
      logPath
    };
    process.stdout.write(JSON.stringify(obj));
  ' "$RUN_ID" "$STARTED_AT" "$finished_at" "$duration_ms" "$outcome" "$failed_phase" "$message" "$RUN_LOG_PATH")"

  printf '%s\n' "$last_run_json" > "$RUN_STATE_DIR/summary.json"
  update_status_json "$final_state" "null" "$last_run_json" "$upstream_json"
  rotate_directory_entries "$STATE_ROOT/logs/runs" "$KEEP_RUN_LOGS"
  rotate_directory_entries "$STATE_ROOT/state/runs" "$KEEP_RUN_LOGS"
}

set_active_phase() {
  local phase="$1"
  local upstream_json="${2:-null}"
  local active_json
  active_json="$("$NODE_BIN" -e '
    const [runId, startedAt, phase, logPath] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ runId, startedAt, phase, logPath }));
  ' "$RUN_ID" "$STARTED_AT" "$phase" "$RUN_LOG_PATH")"
  update_status_json "running" "$active_json" "null" "$upstream_json"
}

log_info "=== Starting bb-nightly-sync (runId: $RUN_ID) ==="
set_active_phase "preflight"

if ! verify_preflight_requirements; then
  write_run_summary_and_status "failed_tests" "failed_preflight" "preflight" "Preflight requirements failed."
  exit "$EXIT_PREFLIGHT"
fi

if ! verify_patch_manifests; then
  write_run_summary_and_status "failed_tests" "failed_preflight" "preflight" "Patch manifest checksum verification failed."
  exit "$EXIT_PREFLIGHT"
fi

PATCH_SERIES_HASH="$(compute_patch_series_hash)"

# Step 2: Resolve upstream version & commit
set_active_phase "check_upstream"
if [[ -z "$TARGET_VERSION" || -z "$TARGET_COMMIT" ]]; then
  if [[ "$REAPPLY_FROM_CACHE" -eq 1 && -f "$STATE_ROOT/state/last-good.json" ]]; then
    eval "$("$NODE_BIN" -e '
      const fs = require("fs");
      try {
        const lg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        console.log(`TARGET_VERSION=${JSON.stringify(lg.nightlyVersion || "")}`);
        console.log(`TARGET_COMMIT=${JSON.stringify(lg.upstreamCommit || "")}`);
      } catch {}
    ' "$STATE_ROOT/state/last-good.json")"
  fi
fi

if [[ -z "$TARGET_VERSION" || -z "$TARGET_COMMIT" ]]; then
  if [[ "$UPSTREAM_SOURCE" == "git-main" ]]; then
    if [[ "${SKIP_GIT_FETCH:-0}" != "1" ]]; then
      git -C "$BB_SOURCE_REPO" fetch --quiet origin main
    fi
    TARGET_COMMIT="$(git -C "$BB_SOURCE_REPO" rev-parse origin/main)"
    BASE_VER="$("$NODE_BIN" -p 'require(process.argv[1]).version' "$BB_SOURCE_REPO/packages/bb-app/package.json")"
    TARGET_VERSION="${BASE_VER}-nightly.local.${TARGET_COMMIT:0:12}"
  else
    NPM_META_JSON="$(npm view "$NPM_PACKAGE_SPEC" version gitHead dist.tarball dist.integrity --json)"
    eval "$("$NODE_BIN" -e '
      const data = JSON.parse(process.argv[1]);
      const sh = (v) => JSON.stringify(String(v || ""));
      console.log(`TARGET_VERSION=${sh(data.version)}`);
      console.log(`TARGET_COMMIT=${sh(data.gitHead)}`);
      console.log(`TARBALL_URL=${sh(data["dist.tarball"] || (data.dist && data.dist.tarball))}`);
      console.log(`TARBALL_INTEGRITY=${sh(data["dist.integrity"] || (data.dist && data.dist.integrity))}`);
    ' "$NPM_META_JSON")"
  fi
fi

UPSTREAM_JSON="$("$NODE_BIN" -e '
  const [channel, latestVersion, latestCommit] = process.argv.slice(1);
  process.stdout.write(JSON.stringify({
    channel,
    latestVersion,
    latestCommit,
    checkedAt: new Date().toISOString()
  }));
' "nightly" "$TARGET_VERSION" "$TARGET_COMMIT")"

LIVE_BB_APP="$BB_APP_NODE_MODULES/bb-app"

# Check if already installed and stamp valid
if [[ "$FORCE_REBUILD" -eq 0 && -z "$INJECT_FAULT" ]]; then
  if verify_runtime_stamp "$LIVE_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH" 2>/dev/null; then
    log_info "Live runtime at $LIVE_BB_APP is already at $TARGET_VERSION ($TARGET_COMMIT) with valid patch stamp."
    write_run_summary_and_status "healthy" "up_to_date" "null" "Runtime $TARGET_VERSION is already patched and up to date." "$UPSTREAM_JSON"
    exit 0
  fi
fi

# Check quarantine
if [[ "$IGNORE_QUARANTINE" -eq 0 ]] && is_target_quarantined "$TARGET_VERSION" "$PATCH_SERIES_HASH"; then
  log_warn "Target $TARGET_VERSION ($PATCH_SERIES_HASH) is quarantined due to previous health gate failure."
  write_run_summary_and_status "rolled_back" "skipped_quarantined" "quarantine_check" "Target $TARGET_VERSION ($PATCH_SERIES_HASH) is quarantined." "$UPSTREAM_JSON"
  exit "$EXIT_PREFLIGHT"
fi

# Step 3-6: Run offline verification and staging builder
set_active_phase "verify_and_stage" "$UPSTREAM_JSON"
VERIFY_ARGS=(
  --run-id "$RUN_ID"
  --target-version "$TARGET_VERSION"
  --target-commit "$TARGET_COMMIT"
)
[[ -n "$TARBALL_URL" ]] && VERIFY_ARGS+=(--tarball-url "$TARBALL_URL")
[[ -n "$TARBALL_INTEGRITY" ]] && VERIFY_ARGS+=(--tarball-integrity "$TARBALL_INTEGRITY")
[[ "$FORCE_REBUILD" -eq 1 ]] && VERIFY_ARGS+=(--force-rebuild)
if [[ -n "$INJECT_FAULT" && "$INJECT_FAULT" != "health-gate" ]]; then
  VERIFY_ARGS+=(--inject-fault "$INJECT_FAULT")
fi

set +e
"$SCRIPT_DIR/bb-patch-verify.sh" "${VERIFY_ARGS[@]}"
VERIFY_RC=$?
set -e

if [[ "$VERIFY_RC" -eq "$EXIT_CONFLICT" ]]; then
  write_run_summary_and_status "blocked_conflict" "blocked_conflict" "apply_patches" "Patch series failed to apply cleanly onto $TARGET_COMMIT. Live BB untouched." "$UPSTREAM_JSON"
  exit "$EXIT_CONFLICT"
elif [[ "$VERIFY_RC" -ne 0 ]]; then
  write_run_summary_and_status "failed_tests" "failed_tests" "build_or_test" "Offline build or test gate failed (exit $VERIFY_RC). Live BB untouched." "$UPSTREAM_JSON"
  exit "$EXIT_BUILD_TEST"
fi

STAGING_BB_APP="$STATE_ROOT/staging/${TARGET_VERSION}-${PATCH_SERIES_HASH}/bb-app"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "Dry-run / prepare-only mode complete. Staged image verified at $STAGING_BB_APP"
  CURRENT_LIVE_STATE="drift_detected"
  if verify_runtime_stamp "$LIVE_BB_APP" 2>/dev/null; then
    CURRENT_LIVE_STATE="healthy"
  fi
  write_run_summary_and_status "$CURRENT_LIVE_STATE" "staged_only" "null" "Staged and verified runtime $TARGET_VERSION without cutover (--dry-run)." "$UPSTREAM_JSON"
  exit 0
fi

# Step 7: Idle Gate (never interrupt active threads!)
set_active_phase "idle_gate" "$UPSTREAM_JSON"
get_running_thread_count() {
  if [[ -n "${MOCK_RUNNING_THREADS:-}" ]]; then
    printf '%s\n' "$MOCK_RUNNING_THREADS"
    return 0
  fi
  if ! curl -fsS --max-time 3 "$BB_SERVER_URL/health" >/dev/null 2>&1; then
    printf '0\n'
    return 0
  fi
  bb updates app status --json 2>/dev/null | "$NODE_BIN" -e '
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
  ' || printf '0\n'
}

IDLE_START_WAIT="$(date +%s)"
IDLE_STREAK_SEC=0
while true; do
  RUNNING_THREADS="$(get_running_thread_count)"
  if [[ "${RUNNING_THREADS:-0}" -eq 0 ]]; then
    if [[ "$IDLE_SETTLE_SEC" -le 0 ]]; then
      break
    fi
    IDLE_STREAK_SEC=$(( IDLE_STREAK_SEC + IDLE_POLL_INTERVAL_SEC ))
    log_info "Idle check: runningThreadCount=0 (settled ${IDLE_STREAK_SEC}s / ${IDLE_SETTLE_SEC}s)"
    if (( IDLE_STREAK_SEC >= IDLE_SETTLE_SEC )); then
      break
    fi
  else
    IDLE_STREAK_SEC=0
    if [[ "$NO_WAIT_IDLE" -eq 1 ]]; then
      log_info "Active threads detected (runningThreadCount=$RUNNING_THREADS) and --no-wait-idle set; deferring cutover."
      write_run_summary_and_status "deferred_busy_threads" "deferred_busy_threads" "idle_gate" "Staged $TARGET_VERSION ready; cutover deferred because runningThreadCount=$RUNNING_THREADS." "$UPSTREAM_JSON"
      exit 0
    fi
    NOW_EPOCH="$(date +%s)"
    ELAPSED_WAIT=$(( NOW_EPOCH - IDLE_START_WAIT ))
    if (( ELAPSED_WAIT >= IDLE_WAIT_TIMEOUT_SEC )); then
      log_info "Idle wait timeout (${IDLE_WAIT_TIMEOUT_SEC}s) reached while runningThreadCount=$RUNNING_THREADS; deferring cutover."
      write_run_summary_and_status "deferred_busy_threads" "deferred_busy_threads" "idle_gate" "Staged $TARGET_VERSION ready; cutover deferred after ${ELAPSED_WAIT}s because runningThreadCount=$RUNNING_THREADS." "$UPSTREAM_JSON"
      exit 0
    fi
    log_info "Waiting for active threads to finish (runningThreadCount=$RUNNING_THREADS, elapsed=${ELAPSED_WAIT}s/${IDLE_WAIT_TIMEOUT_SEC}s)..."
  fi
  sleep "$IDLE_POLL_INTERVAL_SEC"
done

# Step 8: Backup, Stop BB, and Atomic Swap
set_active_phase "cutover" "$UPSTREAM_JSON"
CURRENT_VER="unknown"
if [[ -f "$LIVE_BB_APP/package.json" ]]; then
  CURRENT_VER="$("$NODE_BIN" -p 'require(process.argv[1]).version || "unknown"' "$LIVE_BB_APP/package.json" 2>/dev/null || echo "unknown")"
fi
BACKUP_ID="${RUN_ID}-${CURRENT_VER}"
BACKUP_DIR="$STATE_ROOT/backups/$BACKUP_ID"
mkdir -p "$BACKUP_DIR"

if [[ -d "$LIVE_BB_APP" ]]; then
  log_info "Creating full runtime backup at $BACKUP_DIR/bb-app..."
  cp -a "$LIVE_BB_APP" "$BACKUP_DIR/bb-app"
fi

if [[ -f "$BB_DATA_DIR/bb.db" ]] && command -v sqlite3 >/dev/null 2>&1; then
  log_info "Creating online SQLite backup at $BACKUP_DIR/bb.db.bak..."
  sqlite3 "$BB_DATA_DIR/bb.db" ".backup '$BACKUP_DIR/bb.db.bak'" 2>/dev/null || cp -a "$BB_DATA_DIR/bb.db" "$BACKUP_DIR/bb.db.bak"
fi

WAS_RUNNING=0
if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" != "1" ]]; then
  if pgrep -f "$BB_APP_BUNDLE/Contents/MacOS/bb" >/dev/null 2>&1 || curl -fsS --max-time 2 "$BB_SERVER_URL/health" >/dev/null 2>&1; then
    WAS_RUNNING=1
    log_info "Stopping $BB_APP_BUNDLE cleanly..."
    pkill -TERM -f "$BB_APP_BUNDLE/Contents/MacOS/bb" 2>/dev/null || true
    for _ in $(seq 1 15); do
      if ! pgrep -f "$BB_APP_BUNDLE/Contents/MacOS/bb" >/dev/null 2>&1 && \
         ! curl -fsS --max-time 1 "$BB_SERVER_URL/health" >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
  fi

  # Clear any pending Squirrel/electron-updater downloaded update cache
  rm -rf "$BB_DESKTOP_USER_DATA/Caches/bb-updater" "$HOME/Library/Caches/dev.bb.desktop.ShipIt" 2>/dev/null || true
fi

log_info "Performing atomic swap of $LIVE_BB_APP..."
mkdir -p "$BB_APP_NODE_MODULES"
rm -rf "$BB_APP_NODE_MODULES/bb-app.next.$$"
cp -a "$STAGING_BB_APP" "$BB_APP_NODE_MODULES/bb-app.next.$$"

if [[ "$INJECT_FAULT" == "health-gate" ]]; then
  log_warn "Fault injection triggered: corrupting server/dist/start-server.js in next runtime."
  echo "throw new Error('Injected health-gate failure');" > "$BB_APP_NODE_MODULES/bb-app.next.$$/server/dist/start-server.js"
fi

if [[ -d "$LIVE_BB_APP" ]]; then
  mv "$LIVE_BB_APP" "$BB_APP_NODE_MODULES/bb-app.prev.$$"
fi
mv "$BB_APP_NODE_MODULES/bb-app.next.$$" "$LIVE_BB_APP"
rm -rf "$BB_APP_NODE_MODULES/bb-app.prev.$$"

if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" != "1" && ( "$WAS_RUNNING" -eq 1 || "$ALWAYS_KEEP_BB_RUNNING" == "1" ) ]]; then
  log_info "Starting $BB_APP_BUNDLE..."
  /usr/bin/open -g -a "$BB_APP_BUNDLE"
fi

# Step 9: Post-Start 6-Step Health Gate
set_active_phase "health_gate" "$UPSTREAM_JSON"
run_post_start_health_gate() {
  if [[ "${MOCK_DESKTOP_LIFECYCLE:-0}" == "1" ]]; then
    if [[ "$INJECT_FAULT" == "health-gate" ]]; then
      return 1
    fi
    verify_runtime_stamp "$LIVE_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH"
    return $?
  fi

  # 1. HTTP /health
  log_info "Health Gate [1/6]: Checking $BB_SERVER_URL/health..."
  local health_ok=0
  for _ in $(seq 1 "$HEALTH_CHECK_TIMEOUT_SEC"); do
    if curl -fsS --max-time 2 "$BB_SERVER_URL/health" 2>/dev/null | grep -q '"ok":true'; then
      health_ok=1
      break
    fi
    sleep 1
  done
  [[ "$health_ok" -eq 1 ]] || { log_error "Health Gate [1/6] failed: /health did not become ready."; return 1; }

  # 2. HTTP /api/v1/system/config
  log_info "Health Gate [2/6]: Checking $BB_SERVER_URL/api/v1/system/config..."
  local sys_cfg
  sys_cfg="$(curl -fsS --max-time 5 "$BB_SERVER_URL/api/v1/system/config" 2>/dev/null || true)"
  "$NODE_BIN" -e '
    const j = JSON.parse(process.argv[1]);
    if (!j || typeof j.hostDaemonPort !== "number") process.exit(1);
  ' "$sys_cfg" || { log_error "Health Gate [2/6] failed: invalid /api/v1/system/config."; return 1; }

  # 3. Runtime stamp on disk
  log_info "Health Gate [3/6]: Verifying .bb-nightly-patch-stamp.json..."
  verify_runtime_stamp "$LIVE_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH" || {
    log_error "Health Gate [3/6] failed: runtime stamp invalid."
    return 1
  }

  # 4. Register/reload bb-plugin-code-mode and verify capability
  log_info "Health Gate [4/6]: Verifying $CODE_MODE_PLUGIN_ID plugin..."
  local plugins_json
  plugins_json="$(bb plugin list --json 2>/dev/null || echo "[]")"
  local need_install
  need_install="$("$NODE_BIN" -e '
    const list = JSON.parse(process.argv[1]);
    const targetSource = `path:${process.argv[2]}`;
    const p = ( Array.isArray(list) ? list : (list.plugins || []) ).find((x) => x.id === process.argv[3]);
    process.stdout.write(!p || p.source !== targetSource ? "1" : "0");
  ' "$plugins_json" "$CODE_MODE_PLUGIN_DIR" "$CODE_MODE_PLUGIN_ID")"
  if [[ "$need_install" == "1" ]]; then
    bb plugin install "$CODE_MODE_PLUGIN_DIR" --yes >/dev/null
  else
    bb plugin reload "$CODE_MODE_PLUGIN_ID" >/dev/null
  fi

  # Reload auto-reviewer too if it is installed and enabled
  local auto_reviewer_active
  auto_reviewer_active="$("$NODE_BIN" -e '
    const raw = JSON.parse(process.argv[1]);
    const list = Array.isArray(raw) ? raw : (raw.plugins || []);
    const p = list.find((x) => x.id === process.argv[2]);
    process.stdout.write(p && p.status !== "disabled" ? "1" : "0");
  ' "$plugins_json" "$AUTO_REVIEWER_PLUGIN_ID")"
  if [[ "$auto_reviewer_active" == "1" ]]; then
    bb plugin reload "$AUTO_REVIEWER_PLUGIN_ID" >/dev/null || true
  fi

  # 5. Verify code-mode, active auto-reviewer (if enabled), and patched builtin plugins are running
  log_info "Health Gate [5/6]: Verifying running state of code-mode and patched builtin plugins..."
  local plugins_ready=0
  local plugin_wait_deadline=$((SECONDS + 30))
  local last_plugin_check_err=""
  while true; do
    plugins_json="$(bb plugin list --json 2>/dev/null || echo "[]")"
    local check_out
    local check_rc=0
    check_out="$("$NODE_BIN" -e '
      const raw = JSON.parse(process.argv[1]);
      const list = Array.isArray(raw) ? raw : (raw.plugins || []);
      const required = [process.argv[2], "provider-pi", "provider-acp", "bb--provider-usage"];
      if (process.argv[4] === "1") {
        required.push(process.argv[3]);
      }
      const waiting = [];
      const failed = [];
      for (const id of required) {
        const p = list.find((x) => x.id === id);
        if (!p) {
          waiting.push(`${id} (missing)`);
        } else if (p.status === "running") {
          continue;
        } else if (p.status === "starting" || p.status === "reloading" || p.status === "installing") {
          waiting.push(`${id} (status=${p.status})`);
        } else {
          failed.push(`${id} (status=${p.status})`);
        }
      }
      if (failed.length > 0) {
        console.error(`Plugin failed: ${failed.join(", ")}`);
        process.exit(2);
      }
      if (waiting.length > 0) {
        console.error(`Waiting for plugins: ${waiting.join(", ")}`);
        process.exit(1);
      }
    ' "$plugins_json" "$CODE_MODE_PLUGIN_ID" "$AUTO_REVIEWER_PLUGIN_ID" "$auto_reviewer_active" 2>&1)" || check_rc=$?
    if [[ "$check_rc" -eq 0 ]]; then
      plugins_ready=1
      break
    fi
    last_plugin_check_err="$check_out"
    if [[ "$check_rc" -eq 2 || "$SECONDS" -ge "$plugin_wait_deadline" ]]; then
      break
    fi
    sleep 2
  done
  if [[ "$plugins_ready" -ne 1 ]]; then
    log_error "Health Gate [5/6] failed: $last_plugin_check_err"
    return 1
  fi

  # 6. Verify bb settings usage --json returns valid JSON structure (never log raw account emails/tokens)
  log_info "Health Gate [6/6]: Verifying provider usage endpoint..."
  local usage_ok=0
  if bb settings usage --json 2>/dev/null | "$NODE_BIN" -e '
    let s = "";
    process.stdin.on("data", (d) => s += d);
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        if (!j || typeof j !== "object") process.exit(1);
        process.exit(0);
      } catch {
        process.exit(1);
      }
    });
  '; then
    usage_ok=1
  fi
  [[ "$usage_ok" -eq 1 ]] || { log_error "Health Gate [6/6] failed: bb settings usage --json failed."; return 1; }
  return 0
}

if run_post_start_health_gate; then
  log_info "All 6 Health Gate checks passed!"
  unquarantine_target "$TARGET_VERSION" "$PATCH_SERIES_HASH"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [out, nightlyVersion, upstreamCommit, patchSeriesHash, backupId] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({
      updatedAt: new Date().toISOString(),
      nightlyVersion,
      upstreamCommit,
      patchSeriesHash,
      previousBackupId: backupId
    }, null, 2) + "\n");
  ' "$STATE_ROOT/state/last-good.json" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH" "$BACKUP_ID"

  rotate_directory_entries "$STATE_ROOT/backups" "$KEEP_BACKUPS"
  APPLIED_PATCH_COUNT="$(grep -Ev '^[[:space:]]*(#|$)' "$REPO_ROOT/patches/series" | wc -l | tr -d ' ')"
  write_run_summary_and_status "healthy" "updated" "null" "Updated runtime to $TARGET_VERSION with ${APPLIED_PATCH_COUNT} patches and verified health gate." "$UPSTREAM_JSON"
  log_info "=== bb-nightly-sync completed (state=healthy, version=$TARGET_VERSION) ==="
  exit 0
else
  log_error "Post-start Health Gate FAILED! Initiating automatic rollback to $BACKUP_ID..."
  quarantine_target "$TARGET_VERSION" "$PATCH_SERIES_HASH" "failed_health_gate"
  if "$SCRIPT_DIR/bb-patch-rollback.sh" --auto --backup-id "$BACKUP_ID"; then
    write_run_summary_and_status "rolled_back" "failed_health_gate" "health_gate" "Health gate failed for $TARGET_VERSION; automatically rolled back to $BACKUP_ID." "$UPSTREAM_JSON"
    exit "$EXIT_ROLLED_BACK"
  else
    write_run_summary_and_status "drift_detected" "rollback_failed" "rollback" "Health gate failed for $TARGET_VERSION and automatic rollback to $BACKUP_ID also failed!" "$UPSTREAM_JSON"
    exit "$EXIT_ROLLBACK_FAILED"
  fi
fi
