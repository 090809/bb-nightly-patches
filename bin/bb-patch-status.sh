#!/usr/bin/env bash
# Print or refresh machine-readable status.json for bb-nightly-patches.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

JSON_ONLY=0
REFRESH_LIVE=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_ONLY=1
      shift
      ;;
    --no-refresh)
      REFRESH_LIVE=0
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-patch-status.sh [--json] [--no-refresh]

Options:
  --json         Output raw JSON from status.json
  --no-refresh   Read existing status.json without re-probing live stamp/drift
EOF
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

ensure_state_dirs
STATUS_FILE="$STATE_ROOT/state/status.json"

if [[ "$REFRESH_LIVE" -eq 1 || ! -f "$STATUS_FILE" ]]; then
  CURRENT_STATE="drift_detected"
  if [[ -f "$STATUS_FILE" ]]; then
    CURRENT_STATE="$("$NODE_BIN" -e '
      try {
        const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(s.state || "drift_detected"));
      } catch {
        process.stdout.write("drift_detected");
      }
    ' "$STATUS_FILE")"
  fi
  if verify_runtime_stamp "$BB_APP_NODE_MODULES/bb-app" 2>/dev/null; then
    if [[ "$CURRENT_STATE" == "drift_detected" ]]; then
      CURRENT_STATE="healthy"
    fi
  else
    if [[ "$CURRENT_STATE" == "healthy" || "$CURRENT_STATE" == "up_to_date" ]]; then
      CURRENT_STATE="drift_detected"
    fi
  fi
  update_status_json "$CURRENT_STATE"
fi

if [[ "$JSON_ONLY" -eq 1 ]]; then
  cat "$STATUS_FILE"
  exit 0
fi

"$NODE_BIN" -e '
  const fs = require("fs");
  const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  console.log(`State:              ${s.state}`);
  console.log(`Updated At:         ${s.updatedAt}`);
  console.log(`App Path:           ${s.installed?.appPath}`);
  console.log(`Shell Version:      ${s.installed?.shellVersion}`);
  console.log(`Runtime Version:    ${s.installed?.runtimeVersion}`);
  console.log(`Upstream Commit:    ${s.installed?.upstreamCommit || "none (unpatched)"}`);
  console.log(`Stamp Valid:        ${s.installed?.stampValid}`);
  console.log(`Patch Series Hash:  ${s.installed?.patchSeriesHash || "none"}`);
  console.log(`Expected Hash:      ${s.installed?.expectedPatchSeriesHash}`);
  console.log(`Code Mode Plugin:   ${s.installed?.codeModePlugin?.id} (${s.installed?.codeModePlugin?.source})`);
  console.log(`Live App Drift:     ${s.drift?.liveAppDrift}`);
  console.log(`Source Repo Drift:  ownedModified=${s.drift?.sourceCheckoutOwnedFilesModified}, unownedCount=${s.drift?.unownedDirtyPathsCount}`);
  if (s.upstream) {
    console.log(`Latest Upstream:    ${s.upstream.latestVersion} (${s.upstream.latestCommit})`);
  }
  if (s.lastRun) {
    console.log(`Last Run:           ${s.lastRun.runId} -> ${s.lastRun.outcome} (${s.lastRun.message || ""})`);
  }
  if (s.rollback?.availableBackupId) {
    console.log(`Available Backup:   ${s.rollback.availableBackupId}`);
  }
' "$STATUS_FILE"
