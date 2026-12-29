#!/usr/bin/env bash
# Self-contained unit & integration test suite for bb-nightly-patches.
# Runs entirely in a temporary directory using synthetic fixtures and
# MOCK_DESKTOP_LIFECYCLE=1 so the live /Applications/bb.app and
# BB_SOURCE_REPO are never modified.

set -euo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_REPO_ROOT="$(cd "$TESTS_DIR/.." && pwd)"

if [[ -z "${NODE_BIN:-}" ]]; then
  for candidate in "/opt/homebrew/opt/node@22/bin/node" "/usr/local/opt/node@22/bin/node" "$(command -v node 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]] && "$candidate" -p 'process.versions.node' 2>/dev/null | grep -q '^22\.'; then
      NODE_BIN="$candidate"
      break
    fi
  done
  NODE_BIN="${NODE_BIN:-/opt/homebrew/opt/node@22/bin/node}"
fi

if [[ -z "${PNPM_BIN:-}" ]]; then
  PNPM_BIN="$(command -v pnpm 2>/dev/null || echo "/opt/homebrew/bin/pnpm")"
fi

TMP_ROOT="$(mktemp -d -t bb-nightly-tests.XXXXXX)"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

pass_count=0
fail_count=0

assert_eq() {
  local actual="$1"
  local expected="$2"
  local msg="$3"
  if [[ "$actual" != "$expected" ]]; then
    printf '  [FAIL] %s: expected "%s", got "%s"\n' "$msg" "$expected" "$actual" >&2
    fail_count=$(( fail_count + 1 ))
    return 1
  fi
  printf '  [PASS] %s\n' "$msg"
  pass_count=$(( pass_count + 1 ))
}

# Create isolated test fixture environment
FIXTURE_REPO="$TMP_ROOT/repo"
FIXTURE_SOURCE="$TMP_ROOT/bb-source"
FIXTURE_STATE="$TMP_ROOT/state-root"
FIXTURE_APP="$TMP_ROOT/bb.app"
FIXTURE_NODE_MODULES="$FIXTURE_APP/Contents/Resources/app.asar.unpacked/node_modules"

mkdir -p "$FIXTURE_REPO/bin" "$FIXTURE_REPO/patches/manifests" "$FIXTURE_REPO/plugins/bb-plugin-code-mode" "$FIXTURE_REPO/config/antigravity/agents/bb" "$FIXTURE_REPO/config/workflows"
cp -a "$REAL_REPO_ROOT/bin/"*.sh "$FIXTURE_REPO/bin/"
cp -a "$REAL_REPO_ROOT/config/antigravity/agents/bb/agent.md" "$FIXTURE_REPO/config/antigravity/agents/bb/agent.md"
cp -a "$REAL_REPO_ROOT/config/workflows/"*.js "$FIXTURE_REPO/config/workflows/"
chmod 0755 "$FIXTURE_REPO/bin" "$FIXTURE_REPO/bin/"*.sh
echo '{"name":"bb-plugin-code-mode","version":"0.1.0"}' > "$FIXTURE_REPO/plugins/bb-plugin-code-mode/package.json"

# Helper to populate a valid mock bb-app directory
populate_mock_bb_app() {
  local dir="$1"
  local ver="${2:-0.49.0}"
  mkdir -p \
    "$dir/host-daemon/dist" \
    "$dir/server/dist/builtin-plugins/provider-claude-code/dist" \
    "$dir/server/dist/builtin-plugins/provider-codex/dist" \
    "$dir/server/dist/builtin-plugins/provider-pi/dist" \
    "$dir/server/dist/builtin-plugins/provider-acp/dist" \
    "$dir/server/dist/builtin-plugins/provider-usage/dist" \
    "$dir/server/dist/builtin-plugins/bb-guide/dist" \
    "$dir/server/dist/builtin-plugins/plugin-api-docs/dist"
  printf '{"name":"bb-app","version":"%s"}\n' "$ver" > "$dir/package.json"
  printf 'export const SERVER = "%s";\n' "$ver" > "$dir/server/dist/start-server.js"
  printf 'export const PLUGIN_SDK_VERSION = "0.6.132";\n' > "$dir/server/dist/plugin-sdk-runtime.js"
  printf 'export const DAEMON = "%s";\n' "$ver" > "$dir/host-daemon/dist/daemon-bundle.mjs"

  for p in provider-claude-code provider-codex provider-pi provider-acp provider-usage bb-guide plugin-api-docs; do
    local pdir="$dir/server/dist/builtin-plugins/$p/dist"
    printf 'export const plugin = "%s-%s";\n' "$p" "$ver" > "$pdir/server.js"
    printf 'export const app = "%s-%s";\n' "$p" "$ver" > "$pdir/app.js"
    printf 'export const host = "%s-%s";\n' "$p" "$ver" > "$pdir/host.js"
    local host_sha
    host_sha="$(shasum -a 256 "$pdir/host.js" | awk '{print $1}')"
    printf '{"pluginId":"%s","sdkVersion":"0.6.132"}\n' "$p" > "$pdir/server.meta.json"
    printf '{"pluginId":"%s","sdkVersion":"0.6.132","artifactDigest":"sha256:%s"}\n' "$p" "$host_sha" > "$pdir/host.meta.json"
  done
}

mkdir -p "$FIXTURE_APP/Contents"
cat > "$FIXTURE_APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>0.49.0</string>
</dict>
</plist>
EOF

populate_mock_bb_app "$FIXTURE_NODE_MODULES/bb-app" "0.49.0"

# Initialize mock upstream git repo
export GIT_CONFIG_GLOBAL=/dev/null
git init --quiet "$FIXTURE_SOURCE"
git -C "$FIXTURE_SOURCE" config user.email "test@example.com"
git -C "$FIXTURE_SOURCE" config user.name "Test"
populate_mock_bb_app "$FIXTURE_SOURCE/mock-bb-app" "0.49.1-nightly.1"
mkdir -p "$FIXTURE_SOURCE/packages/bb-app" "$FIXTURE_SOURCE/src"
echo '{"name":"bb-app","version":"0.49.0"}' > "$FIXTURE_SOURCE/packages/bb-app/package.json"
echo 'export const x = 1;' > "$FIXTURE_SOURCE/src/feature.ts"
git -C "$FIXTURE_SOURCE" add .
git -C "$FIXTURE_SOURCE" commit --quiet -m "initial commit"
BASE_SHA="$(git -C "$FIXTURE_SOURCE" rev-parse HEAD)"

# Make a dirty change in FIXTURE_SOURCE and extract patch via bb-patch-extract.sh
echo 'export const x = 2;' > "$FIXTURE_SOURCE/src/feature.ts"
echo 'export const y = 3;' > "$FIXTURE_SOURCE/src/new-file.ts"

cat > "$FIXTURE_REPO/patches/series" <<'EOF'
0001-test-feature.patch
EOF

cat > "$FIXTURE_REPO/patches/manifests/0001-test-feature.json" <<EOF
{
  "id": "test-feature",
  "patchFile": "0001-test-feature.patch",
  "patchSha256": "",
  "originBaseCommit": "$BASE_SHA",
  "ownedPaths": [
    "src/feature.ts",
    "src/new-file.ts"
  ],
  "buildTargets": [],
  "testCommands": []
}
EOF

FIXTURE_CONFIG="$TMP_ROOT/config.env"
cat > "$FIXTURE_CONFIG" <<EOF
REPO_ROOT="$FIXTURE_REPO"
BB_SOURCE_REPO="$FIXTURE_SOURCE"
CODE_MODE_PLUGIN_DIR="$FIXTURE_REPO/plugins/bb-plugin-code-mode"
CODE_MODE_PLUGIN_ID="code-mode"
BB_APP_BUNDLE="$FIXTURE_APP"
BB_APP_NODE_MODULES="$FIXTURE_NODE_MODULES"
BB_DATA_DIR="$TMP_ROOT/bb-data"
BB_DESKTOP_USER_DATA="$TMP_ROOT/desktop-user-data"
STATE_ROOT="$FIXTURE_STATE"
WORKTREE_DIR="$FIXTURE_STATE/worktree"
NODE_BIN="$NODE_BIN"
NODE_BIN_DIR="$(dirname "$NODE_BIN")"
PNPM_BIN="$PNPM_BIN"
UPSTREAM_SOURCE="npm-nightly"
BUILD_MODE="hybrid-tarball"
IDLE_WAIT_TIMEOUT_SEC="2"
IDLE_POLL_INTERVAL_SEC="1"
IDLE_SETTLE_SEC="0"
HEALTH_CHECK_TIMEOUT_SEC="2"
ALWAYS_KEEP_BB_RUNNING="0"
KEEP_BACKUPS="3"
KEEP_RUN_LOGS="5"
KEEP_STAGING="2"
MIN_FREE_DISK_KB="1024"
EOF
chmod 0600 "$FIXTURE_CONFIG"

export BB_NIGHTLY_CONFIG="$FIXTURE_CONFIG"
export SKIP_GIT_FETCH=1
export SYNTHETIC_WORKTREE_BUILD=1
export MOCK_DESKTOP_LIFECYCLE=1

echo "=== Test 1: Extraction & Round-Trip Verification on Fixture Repo ==="
"$FIXTURE_REPO/bin/bb-patch-extract.sh"
assert_eq "$?" "0" "bb-patch-extract.sh succeeded on fixture repo"

echo "=== Test 2: Source Checkout Drift Detection ==="
# shellcheck disable=SC1091
source "$FIXTURE_REPO/bin/bb-patch-lib.sh"
drift_clean="$(check_source_checkout_drift)"
owned_mod="$("$NODE_BIN" -p 'JSON.parse(process.argv[1]).sourceCheckoutOwnedFilesModified' "$drift_clean")"
assert_eq "$owned_mod" "false" "No drift when source checkout matches extracted patch"

echo 'export const x = 999;' > "$FIXTURE_SOURCE/src/feature.ts"
echo 'untracked unowned' > "$FIXTURE_SOURCE/src/unowned.ts"
drift_dirty="$(check_source_checkout_drift)"
owned_mod_dirty="$("$NODE_BIN" -p 'JSON.parse(process.argv[1]).sourceCheckoutOwnedFilesModified' "$drift_dirty")"
unowned_cnt="$("$NODE_BIN" -p 'JSON.parse(process.argv[1]).unownedDirtyPathsCount' "$drift_dirty")"
assert_eq "$owned_mod_dirty" "true" "Detects modified owned file in source checkout"
assert_eq "$unowned_cnt" "1" "Counts unowned dirty files accurately"
# Restore clean fixture source state
echo 'export const x = 2;' > "$FIXTURE_SOURCE/src/feature.ts"
rm -f "$FIXTURE_SOURCE/src/unowned.ts"

echo "=== Test 3: Locking (Contention & Stale Lock Recovery) ==="
acquire_lock "test-lock-1" "unit-test"
assert_eq "$LOCK_ACQUIRED" "1" "Acquired initial lock"

set +e
(
  LOCK_ACQUIRED=0
  acquire_lock "test-lock-2" "unit-test-contender"
)
contender_rc=$?
set -e
assert_eq "$contender_rc" "$EXIT_LOCK_BUSY" "Second process gets EXIT_LOCK_BUSY (10)"
release_lock

# Create a stale lock with a non-existent PID (999999)
mkdir -p "$FIXTURE_STATE/lock/run.lock"
echo '{"pid":999999,"runId":"stale"}' > "$FIXTURE_STATE/lock/run.lock/owner.json"
acquire_lock "test-lock-recovered" "unit-test"
assert_eq "$LOCK_ACQUIRED" "1" "Recovered stale lock automatically"
release_lock

echo "=== Test 4: Patch Conflict Drill (--inject-fault conflict) ==="
set +e
"$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.1" \
  --target-commit "$BASE_SHA" \
  --inject-fault conflict >/dev/null 2>&1
conflict_rc=$?
set -e
assert_eq "$conflict_rc" "$EXIT_CONFLICT" "Returns EXIT_CONFLICT (20) on patch conflict"
state_val="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$FIXTURE_STATE/state/status.json")"
assert_eq "$state_val" "blocked_conflict" "status.json state is blocked_conflict"

echo "=== Test 5: Failed Build / Tests / Metadata Drill ==="
set +e
"$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.1" \
  --target-commit "$BASE_SHA" \
  --inject-fault metadata >/dev/null 2>&1
meta_rc=$?
set -e
assert_eq "$meta_rc" "$EXIT_BUILD_TEST" "Returns EXIT_BUILD_TEST (30) on metadata digest mismatch"
state_val="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$FIXTURE_STATE/state/status.json")"
assert_eq "$state_val" "failed_tests" "status.json state is failed_tests"

echo "=== Test 6: Idle Gate Deferral when runningThreadCount > 0 ==="
MOCK_RUNNING_THREADS=2 "$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.1" \
  --target-commit "$BASE_SHA" \
  --no-wait-idle >/dev/null 2>&1
state_val="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$FIXTURE_STATE/state/status.json")"
live_ver="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installed.runtimeVersion' "$FIXTURE_STATE/state/status.json")"
assert_eq "$state_val" "deferred_busy_threads" "Defers cutover when threads are running"
assert_eq "$live_ver" "0.49.0" "Live bb-app remains untouched at 0.49.0 during deferral"

echo "=== Test 7: Successful Cutover when Idle (runningThreadCount == 0) ==="
rm -rf "$FIXTURE_STATE/staging/0.49.1-nightly.1-"*
mkdir -p \
  "$FIXTURE_STATE/staging/9.0.0-nightly.newer-a" \
  "$FIXTURE_STATE/staging/9.0.0-nightly.newer-b"
set +e
MOCK_RUNNING_THREADS=0 "$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.1" \
  --target-commit "$BASE_SHA" >/dev/null 2>&1
cutover_rc=$?
set -e
assert_eq "$cutover_rc" "0" "Cutover retains a freshly staged older target when newer cache entries exist"
state_val="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$FIXTURE_STATE/state/status.json")"
stamp_valid="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installed.stampValid' "$FIXTURE_STATE/state/status.json")"
assert_eq "$state_val" "healthy" "Cutover succeeds when idle and state becomes healthy"
assert_eq "$stamp_valid" "true" "Installed runtime stamp is valid"

install_invocation="$(grep -E '^[[:space:]]*bb plugin install' "$FIXTURE_REPO/bin/bb-nightly-sync.sh" | awk '{$1=$1};1')"
assert_eq "$install_invocation" 'bb plugin install "$CODE_MODE_PLUGIN_DIR" --yes >/dev/null' "Plugin install is non-interactive in headless runs"

echo "=== Test 8: Failed Health Gate, Automatic Rollback & Quarantine ==="
set +e
MOCK_RUNNING_THREADS=0 "$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.2" \
  --target-commit "$BASE_SHA" \
  --inject-fault health-gate >/dev/null 2>&1
hg_rc=$?
set -e
assert_eq "$hg_rc" "$EXIT_ROLLED_BACK" "Returns EXIT_ROLLED_BACK (40) when health gate fails"
state_val="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$FIXTURE_STATE/state/status.json")"
q_count="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).rollback.quarantinedTargets.length' "$FIXTURE_STATE/state/status.json")"
assert_eq "$state_val" "rolled_back" "State is rolled_back after automatic rollback"
assert_eq "$q_count" "1" "Failed target is added to quarantine list"

# Verify quarantined target is skipped on next run
set +e
MOCK_RUNNING_THREADS=0 "$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.2" \
  --target-commit "$BASE_SHA" >/dev/null 2>&1
q_rc=$?
set -e
assert_eq "$q_rc" "$EXIT_PREFLIGHT" "Quarantined target is rejected with EXIT_PREFLIGHT (11)"

MOCK_RUNNING_THREADS=0 "$FIXTURE_REPO/bin/bb-nightly-sync.sh" \
  --target-version "0.49.1-nightly.2" \
  --target-commit "$BASE_SHA" \
  --ignore-quarantine >/dev/null 2>&1
retry_rc=$?
q_count_after_retry="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).rollback.quarantinedTargets.length' "$FIXTURE_STATE/state/status.json")"
assert_eq "$retry_rc" "0" "A repaired target succeeds after an explicit quarantine override"
assert_eq "$q_count_after_retry" "0" "Successful health gate clears the target quarantine"

echo "=== Test 9: Rollback Backup Selection & Status CLI ==="
mkdir -p "$FIXTURE_STATE/backups/99999999T999999Z-corrupt/bb-app"
selected_bkp="$("$FIXTURE_REPO/bin/bb-patch-rollback.sh" --select-only)"
if [[ "$selected_bkp" == *"corrupt"* ]]; then
  printf '  [FAIL] select_rollback_backup picked corrupt backup: %s\n' "$selected_bkp" >&2
  exit 1
fi
printf '  [PASS] select_rollback_backup skipped incomplete backup and chose %s\n' "$(basename "$selected_bkp")"
pass_count=$(( pass_count + 1 ))

status_out="$("$FIXTURE_REPO/bin/bb-patch-status.sh" --json --no-refresh)"
schema_ver="$("$NODE_BIN" -p 'JSON.parse(process.argv[1]).schemaVersion' "$status_out")"
assert_eq "$schema_ver" "1" "bb-patch-status.sh --json outputs valid schemaVersion=1"

echo "=== Test 10: Profile Snapshot Export, Privacy Filter, Diff & Apply ==="
PROFILE_DB="$TMP_ROOT/profile-bb.db"
sqlite3 "$PROFILE_DB" <<'SQL'
CREATE TABLE plugin_settings (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(plugin_id, key));
CREATE TABLE plugin_kv (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(plugin_id, key));
CREATE TABLE user_plugin_choices (plugin_id TEXT PRIMARY KEY NOT NULL, removed_at INTEGER, enabled INTEGER, updated_at INTEGER NOT NULL);
CREATE TABLE app_settings_values (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO plugin_settings VALUES ('provider-codex', 'memoryEnabled', 'false', 1);
INSERT INTO plugin_settings VALUES ('custom-instructions', 'instructions', '"TOP SECRET INSTRUCTIONS"', 1);
INSERT INTO plugin_settings VALUES ('share', 'publicBaseUrl', '"https://private.example.invalid"', 1);
INSERT INTO plugin_kv VALUES ('auto-reviewer', 'config:v1', '{"enabled":true,"judgeModel":"fast-model","customRulesPrompt":"PRIVATE RULE"}', 1);
INSERT INTO plugin_kv VALUES ('burn', 'usage-secret', '"SUPER-SECRET-TOKEN"', 1);
INSERT INTO plugin_kv VALUES ('connect', 'credential', '"CONNECT-CREDENTIAL"', 1);
INSERT INTO plugin_kv VALUES ('spaces', 'switcherStyle', '"menu"', 1);
INSERT INTO user_plugin_choices VALUES ('keep-awake', NULL, 0, 1);
INSERT INTO app_settings_values VALUES ('defaultProviderId', '"acp-antigravity"', 1);
INSERT INTO app_settings_values VALUES ('serverId', '"srv_private_123"', 1);
SQL

MOCK_PLUGINS_JSON="$TMP_ROOT/mock-plugins.json"
cat > "$MOCK_PLUGINS_JSON" <<EOF
{
  "plugins": [
    { "id": "code-mode", "source": "path:$FIXTURE_REPO/plugins/bb-plugin-code-mode", "enabled": true, "provenance": "local" },
    { "id": "private-tool", "source": "path:/tmp/outside-repo/private-tool", "enabled": true, "provenance": "local" },
    { "id": "burn", "source": "git:https://github.com/example/burn.git@semver:^0.1.0", "enabled": true, "provenance": "catalog" },
    { "id": "disabled-ext", "source": "git:https://github.com/example/disabled.git@semver:^0.1.0", "enabled": false, "provenance": "catalog" }
  ]
}
EOF
MOCK_ACP_JSON="$TMP_ROOT/mock-acp.json"
echo '{"agents":["kimi-code"]}' > "$MOCK_ACP_JSON"
MOCK_AUTO_JSON="$TMP_ROOT/mock-automations.json"
cat > "$MOCK_AUTO_JSON" <<EOF
{
  "projects": [
    { "id": "proj_personal", "name": "Personal" },
    { "id": "proj_bb_secret", "name": "bb" },
    { "id": "proj_work", "name": "work-internal" }
  ],
  "automations": [
    {
      "id": "auto_1",
      "projectId": "proj_personal",
      "projectName": "Personal",
      "name": "Daily memory extraction",
      "enabled": true,
      "trigger": { "triggerType": "schedule", "cron": "0 23 * * *", "timezone": "Europe/Moscow" },
      "execution": { "mode": "agent", "prompt": "Search PR/MR/issue/Kaiten ID in threads", "providerId": "acp-antigravity", "model": "fast", "permissionMode": "full" }
    },
    {
      "id": "auto_2",
      "projectId": "proj_bb_secret",
      "projectName": "bb",
      "name": "Ночное обновление BB, плагинов, ACP и патчей",
      "enabled": true,
      "trigger": { "triggerType": "schedule", "cron": "15 4 * * *", "timezone": "Europe/Moscow" },
      "execution": { "mode": "agent", "prompt": "Check proj_bb_secret at $FIXTURE_REPO and $FIXTURE_SOURCE and $FIXTURE_STATE", "providerId": "acp-antigravity", "model": "fast", "permissionMode": "full" }
    },
    {
      "id": "auto_3",
      "projectId": "proj_work",
      "projectName": "work-internal",
      "name": "Private work sync",
      "enabled": true,
      "trigger": { "triggerType": "schedule", "cron": "0 9 * * *", "timezone": "Europe/Moscow" },
      "execution": { "mode": "agent", "prompt": "Sync private corp data" }
    }
  ]
}
EOF

PUBLIC_PROFILE="$TMP_ROOT/public-profile.json"
LOCAL_PROFILE="$TMP_ROOT/local-profile.json"

BB_DB_PATH="$PROFILE_DB" \
BB_PROFILE_MOCK_PLUGINS_JSON="$MOCK_PLUGINS_JSON" \
BB_PROFILE_MOCK_ACP_JSON="$MOCK_ACP_JSON" \
BB_PROFILE_MOCK_AUTOMATIONS_JSON="$MOCK_AUTO_JSON" \
"$FIXTURE_REPO/bin/bb-profile-sync.sh" export --output "$PUBLIC_PROFILE" >/dev/null

BB_DB_PATH="$PROFILE_DB" \
BB_PROFILE_MOCK_PLUGINS_JSON="$MOCK_PLUGINS_JSON" \
BB_PROFILE_MOCK_ACP_JSON="$MOCK_ACP_JSON" \
BB_PROFILE_MOCK_AUTOMATIONS_JSON="$MOCK_AUTO_JSON" \
"$FIXTURE_REPO/bin/bb-profile-sync.sh" export --local --output "$LOCAL_PROFILE" >/dev/null

pub_check="$("$NODE_BIN" -e '
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const p = JSON.parse(raw);
const nightly = (p.automations || []).find((a) => a.name.includes("Ночное обновление"));
const memAuto = (p.automations || []).find((a) => a.name === "Daily memory extraction");
const ok =
  !raw.includes("TOP SECRET") &&
  !raw.includes("SUPER-SECRET") &&
  !raw.includes("CONNECT-CREDENTIAL") &&
  !raw.includes("srv_private_123") &&
  !raw.includes("private.example.invalid") &&
  !raw.includes("PRIVATE RULE") &&
  !raw.includes("outside-repo") &&
  !raw.includes("proj_bb_secret") &&
  !raw.includes("Europe/Moscow") &&
  !raw.includes("Private work sync") &&
  !raw.includes("Kaiten ID") &&
  p.plugins.local.length === 1 &&
  p.plugins.local[0].path === "plugins/bb-plugin-code-mode" &&
  p.plugins.external.length === 1 &&
  p.automations.length === 2 &&
  Boolean(nightly) &&
  nightly.trigger.timezone === "{{TIMEZONE}}" &&
  nightly.execution.prompt.includes("{{PROJECT_ID}}") &&
  nightly.execution.prompt.includes("{{REPO_ROOT}}") &&
  nightly.execution.prompt.includes("{{BB_SOURCE_REPO}}") &&
  nightly.execution.prompt.includes("{{STATE_ROOT}}") &&
  Boolean(memAuto) &&
  memAuto.execution.prompt.includes("PR/MR/issue/ticket ID") &&
  p.pluginKv["auto-reviewer"]["config:v1"].customRulesPrompt === "" &&
  p.appSettings.defaultProviderId === "acp-antigravity";
console.log(ok ? "ok" : "fail");
' "$PUBLIC_PROFILE")"
assert_eq "$pub_check" "ok" "Public profile export strips secrets, private settings, out-of-repo plugins, and templatizes automations"

loc_mode="$(stat -f '%Lp' "$LOCAL_PROFILE")"
assert_eq "$loc_mode" "600" "Local profile snapshot is written with chmod 0600"

loc_check="$("$NODE_BIN" -e '
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const p = JSON.parse(raw);
const ok =
  !raw.includes("SUPER-SECRET") &&
  !raw.includes("CONNECT-CREDENTIAL") &&
  !raw.includes("srv_private_123") &&
  p.pluginSettings["custom-instructions"].instructions === "TOP SECRET INSTRUCTIONS" &&
  p.pluginSettings.share.publicBaseUrl === "https://private.example.invalid" &&
  p.plugins.localExternal.length === 1 &&
  p.automations.length === 3;
console.log(ok ? "ok" : "fail");
' "$LOCAL_PROFILE")"
assert_eq "$loc_check" "ok" "Local profile preserves personal settings and all automations while excluding credentials and serverId"

# Apply exported public profile into a fresh DB and verify zero diff
FRESH_DB="$TMP_ROOT/fresh-bb.db"
sqlite3 "$FRESH_DB" <<'SQL'
CREATE TABLE plugin_settings (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(plugin_id, key));
CREATE TABLE plugin_kv (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(plugin_id, key));
CREATE TABLE user_plugin_choices (plugin_id TEXT PRIMARY KEY NOT NULL, removed_at INTEGER, enabled INTEGER, updated_at INTEGER NOT NULL);
CREATE TABLE app_settings_values (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO user_plugin_choices VALUES ('keep-awake', NULL, 0, 1);
SQL

BB_DB_PATH="$FRESH_DB" \
BB_BIN="/usr/bin/false" \
BB_PROFILE_HOME="$TMP_ROOT/mock-home" \
BB_PROFILE_MOCK_PLUGINS_JSON="$MOCK_PLUGINS_JSON" \
BB_PROFILE_MOCK_ACP_JSON="$MOCK_ACP_JSON" \
BB_PROFILE_MOCK_AUTOMATIONS_JSON="$MOCK_AUTO_JSON" \
"$FIXTURE_REPO/bin/bb-profile-sync.sh" apply --profile "$PUBLIC_PROFILE" --skip-plugins --skip-acp --skip-automations >/dev/null

set +e
BB_DB_PATH="$FRESH_DB" \
BB_PROFILE_HOME="$TMP_ROOT/mock-home" \
BB_PROFILE_MOCK_PLUGINS_JSON="$MOCK_PLUGINS_JSON" \
BB_PROFILE_MOCK_ACP_JSON="$MOCK_ACP_JSON" \
BB_PROFILE_MOCK_AUTOMATIONS_JSON="$MOCK_AUTO_JSON" \
"$FIXTURE_REPO/bin/bb-profile-sync.sh" diff --profile "$PUBLIC_PROFILE" --exit-code >/dev/null
diff_rc=$?
set -e
assert_eq "$diff_rc" "0" "Profile apply writes whitelisted settings and providerConfigs cleanly and diff returns 0"
assert_eq "$(test -f "$TMP_ROOT/mock-home/.gemini/config/agents/bb/agent.md" && echo yes || echo no)" "yes" "Profile apply installs Antigravity bb agent.md"
assert_eq "$(test -f "$TMP_ROOT/mock-home/.bb/workflows/parallel-recon.js" && test -f "$TMP_ROOT/mock-home/.bb/workflows/verify-diff.js" && test -f "$TMP_ROOT/mock-home/.bb/workflows/red-team-panel.js" && echo yes || echo no)" "yes" "Profile apply installs all 3 read-only workflow templates"

printf '\nAll %d assertions passed (%d failed).\n' "$pass_count" "$fail_count"
