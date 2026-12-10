#!/usr/bin/env bash
# Shared library for bb-nightly-patches scripts.

set -euo pipefail

# Exit codes
export EXIT_OK=0
export EXIT_LOCK_BUSY=10
export EXIT_PREFLIGHT=11
export EXIT_EXTRACTION=12
export EXIT_CONFLICT=20
export EXIT_BUILD_TEST=30
export EXIT_ROLLED_BACK=40
export EXIT_ROLLBACK_FAILED=41

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

resolve_node22_bin() {
  local candidate
  for candidate in \
    "${NODE_BIN:-}" \
    "/opt/homebrew/opt/node@22/bin/node" \
    "/usr/local/opt/node@22/bin/node" \
    "$(command -v node 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      if "$candidate" -p 'process.versions.node' 2>/dev/null | grep -q '^22\.'; then
        printf '%s\n' "$candidate"
        return 0
      fi
    fi
  done
  printf '%s\n' "${NODE_BIN:-/opt/homebrew/opt/node@22/bin/node}"
}

resolve_pnpm_bin() {
  local candidate
  for candidate in \
    "${PNPM_BIN:-}" \
    "$(command -v pnpm 2>/dev/null || true)" \
    "/opt/homebrew/bin/pnpm" \
    "/usr/local/bin/pnpm"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  printf '%s\n' "${PNPM_BIN:-pnpm}"
}

# Load user configuration if present
CONFIG_FILE="${BB_NIGHTLY_CONFIG:-$HOME/.bb/nightly-patches/config.env}"
if [[ -f "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi

export REPO_ROOT="${REPO_ROOT:-$DEFAULT_REPO_ROOT}"
export BB_DATA_DIR="${BB_DATA_DIR:-$HOME/.bb}"
export BB_DESKTOP_USER_DATA="${BB_DESKTOP_USER_DATA:-$HOME/Library/Application Support/bb}"
export STATE_ROOT="${STATE_ROOT:-$BB_DATA_DIR/nightly-patches}"
export WORKTREE_DIR="${WORKTREE_DIR:-$STATE_ROOT/worktree}"

if [[ -z "${BB_SOURCE_REPO:-}" ]]; then
  if [[ -d "$(dirname "$REPO_ROOT")/bb/.git" ]]; then
    BB_SOURCE_REPO="$(dirname "$REPO_ROOT")/bb"
  else
    BB_SOURCE_REPO="$STATE_ROOT/bb-source"
  fi
fi
export BB_SOURCE_REPO

export CODE_MODE_PLUGIN_DIR="${CODE_MODE_PLUGIN_DIR:-$REPO_ROOT/plugins/bb-plugin-code-mode}"
export CODE_MODE_PLUGIN_ID="${CODE_MODE_PLUGIN_ID:-code-mode}"
export AUTO_REVIEWER_PLUGIN_DIR="${AUTO_REVIEWER_PLUGIN_DIR:-$REPO_ROOT/plugins/bb-plugin-auto-reviewer}"
export AUTO_REVIEWER_PLUGIN_ID="${AUTO_REVIEWER_PLUGIN_ID:-auto-reviewer}"
export BB_APP_BUNDLE="${BB_APP_BUNDLE:-/Applications/bb.app}"
export BB_APP_NODE_MODULES="${BB_APP_NODE_MODULES:-$BB_APP_BUNDLE/Contents/Resources/app.asar.unpacked/node_modules}"

NODE_BIN="$(resolve_node22_bin)"
export NODE_BIN
export NODE_BIN_DIR="${NODE_BIN_DIR:-$(dirname "$NODE_BIN")}"
PNPM_BIN="$(resolve_pnpm_bin)"
export PNPM_BIN

export UPSTREAM_SOURCE="${UPSTREAM_SOURCE:-npm-nightly}"
export NPM_PACKAGE_SPEC="${NPM_PACKAGE_SPEC:-bb-app@nightly}"
export BUILD_MODE="${BUILD_MODE:-hybrid-tarball}"
export BB_SERVER_URL="${BB_SERVER_URL:-http://127.0.0.1:38886}"
export IDLE_WAIT_TIMEOUT_SEC="${IDLE_WAIT_TIMEOUT_SEC:-1800}"
export IDLE_POLL_INTERVAL_SEC="${IDLE_POLL_INTERVAL_SEC:-15}"
export IDLE_SETTLE_SEC="${IDLE_SETTLE_SEC:-30}"
export HEALTH_CHECK_TIMEOUT_SEC="${HEALTH_CHECK_TIMEOUT_SEC:-60}"
export ALWAYS_KEEP_BB_RUNNING="${ALWAYS_KEEP_BB_RUNNING:-1}"
export KEEP_BACKUPS="${KEEP_BACKUPS:-5}"
export KEEP_RUN_LOGS="${KEEP_RUN_LOGS:-30}"
export KEEP_STAGING="${KEEP_STAGING:-3}"
export MIN_FREE_DISK_KB="${MIN_FREE_DISK_KB:-5242880}"

# Isolate git from user-specific global includes
# and prevent git status/diff from opportunistically refreshing .git/index stat cache.
export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-/dev/null}"
export GIT_OPTIONAL_LOCKS=0
export PATH="$NODE_BIN_DIR:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$BB_APP_NODE_MODULES/bb-app/host-daemon/dist:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

log_info() {
  printf '[%s] [INFO] %s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*"
}

log_warn() {
  printf '[%s] [WARN] %s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*" >&2
}

log_error() {
  printf '[%s] [ERROR] %s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*" >&2
}

ensure_state_dirs() {
  mkdir -p \
    "$STATE_ROOT/lock" \
    "$STATE_ROOT/cache/npm-tarballs" \
    "$STATE_ROOT/staging" \
    "$STATE_ROOT/backups" \
    "$STATE_ROOT/logs/runs" \
    "$STATE_ROOT/state/runs"
  chmod 0700 "$STATE_ROOT" "$STATE_ROOT/state" 2>/dev/null || true
}

verify_script_permissions() {
  local current_uid
  current_uid="$(id -u)"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const uid = Number(process.argv[1]);
    const targets = process.argv.slice(2).filter(Boolean);
    for (const target of targets) {
      if (!fs.existsSync(target)) continue;
      const st = fs.statSync(target);
      if (st.uid !== uid) {
        console.error(`Permission check failed: ${target} is owned by uid ${st.uid}, expected ${uid}`);
        process.exit(1);
      }
      if ((st.mode & 0o022) !== 0) {
        console.error(`Permission check failed: ${target} is writable by group/other (mode ${(st.mode & 0o777).toString(8)})`);
        process.exit(1);
      }
    }
  ' "$current_uid" "$CONFIG_FILE" "$REPO_ROOT/bin" "$REPO_ROOT/bin"/*.sh
}

verify_preflight_requirements() {
  ensure_state_dirs
  if [[ ! -x "$NODE_BIN" ]]; then
    log_error "Node binary not found or not executable at $NODE_BIN"
    return "$EXIT_PREFLIGHT"
  fi
  local node_ver
  node_ver="$("$NODE_BIN" -p 'process.versions.node')"
  if [[ ! "$node_ver" =~ ^22\. ]]; then
    log_error "Expected Node 22.x at $NODE_BIN, got v$node_ver"
    return "$EXIT_PREFLIGHT"
  fi
  if ! verify_script_permissions; then
    return "$EXIT_PREFLIGHT"
  fi
  local free_kb
  free_kb="$(df -k "$STATE_ROOT" | awk 'NR==2 {print $4}')"
  if [[ -n "$free_kb" ]] && (( free_kb < MIN_FREE_DISK_KB )); then
    log_error "Insufficient free disk space on $STATE_ROOT: ${free_kb}KB < ${MIN_FREE_DISK_KB}KB"
    return "$EXIT_PREFLIGHT"
  fi
  return 0
}

LOCK_DIR_PATH=""
LOCK_ACQUIRED=0

acquire_lock() {
  local run_id="${1:-manual}"
  local cmd_name="${2:-bb-nightly-sync}"
  ensure_state_dirs
  LOCK_DIR_PATH="$STATE_ROOT/lock/run.lock"

  if mkdir "$LOCK_DIR_PATH" 2>/dev/null; then
    LOCK_ACQUIRED=1
  else
    # Check if existing lock owner is still alive
    local existing_pid=""
    if [[ -f "$LOCK_DIR_PATH/owner.json" ]]; then
      existing_pid="$("$NODE_BIN" -e '
        try {
          const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          process.stdout.write(String(data.pid || ""));
        } catch {}
      ' "$LOCK_DIR_PATH/owner.json")"
    fi
    if [[ -n "$existing_pid" ]] && kill -0 "$existing_pid" 2>/dev/null; then
      log_warn "Lock busy: held by active PID $existing_pid ($LOCK_DIR_PATH)"
      return "$EXIT_LOCK_BUSY"
    fi
    log_warn "Removing stale lock at $LOCK_DIR_PATH (previous PID: ${existing_pid:-unknown})"
    rm -rf "$LOCK_DIR_PATH"
    if mkdir "$LOCK_DIR_PATH" 2>/dev/null; then
      LOCK_ACQUIRED=1
    else
      log_warn "Failed to acquire lock after stale lock cleanup"
      return "$EXIT_LOCK_BUSY"
    fi
  fi

  local lstart=""
  lstart="$(ps -p "$$" -o lstart= 2>/dev/null || true)"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [out, pid, runId, cmdName, lstart] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({
      pid: Number(pid),
      runId,
      command: cmdName,
      processStart: lstart.trim(),
      startedAt: new Date().toISOString()
    }, null, 2) + "\n");
  ' "$LOCK_DIR_PATH/owner.json" "$$" "$run_id" "$cmd_name" "$lstart"
  return 0
}

release_lock() {
  if [[ "${LOCK_ACQUIRED:-0}" -eq 1 && -n "${LOCK_DIR_PATH:-}" && -d "$LOCK_DIR_PATH" ]]; then
    rm -rf "$LOCK_DIR_PATH"
    LOCK_ACQUIRED=0
  fi
}

compute_patch_series_hash() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const repoRoot = process.argv[1];
    const pluginDir = process.argv[2];
    const hash = crypto.createHash("sha256");

    const seriesPath = path.join(repoRoot, "patches", "series");
    if (!fs.existsSync(seriesPath)) {
      console.error("Missing patches/series");
      process.exit(1);
    }
    const seriesContent = fs.readFileSync(seriesPath, "utf8");
    hash.update("series\0" + seriesContent);

    const patchFiles = seriesContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    for (const patchFile of patchFiles) {
      const fullPath = path.join(repoRoot, "patches", patchFile);
      if (fs.existsSync(fullPath)) {
        hash.update(`patch:${patchFile}\0`);
        hash.update(fs.readFileSync(fullPath));
      } else {
        hash.update(`patch-missing:${patchFile}\0`);
      }
    }

    function walkPlugin(dir, relBase = "") {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".DS_Store" || entry.name === ".turbo") continue;
        const abs = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walkPlugin(abs, rel);
        } else if (entry.isFile()) {
          hash.update(`plugin:${rel}\0`);
          hash.update(fs.readFileSync(abs));
        }
      }
    }
    walkPlugin(pluginDir);
    process.stdout.write(hash.digest("hex"));
  ' "$REPO_ROOT" "$CODE_MODE_PLUGIN_DIR"
}

verify_patch_manifests() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const repoRoot = process.argv[1];
    const seriesPath = path.join(repoRoot, "patches", "series");
    const series = fs.readFileSync(seriesPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    for (const patchFile of series) {
      const patchPath = path.join(repoRoot, "patches", patchFile);
      if (!fs.existsSync(patchPath)) {
        console.error(`Missing patch file: ${patchPath}`);
        process.exit(1);
      }
      const baseName = patchFile.replace(/\.patch$/, ".json");
      const manifestPath = path.join(repoRoot, "patches", "manifests", baseName);
      if (!fs.existsSync(manifestPath)) {
        console.error(`Missing manifest file: ${manifestPath}`);
        process.exit(1);
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const actualSha = crypto.createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex");
      if (!manifest.patchSha256 || manifest.patchSha256 !== actualSha) {
        console.error(`Checksum mismatch for ${patchFile}: manifest=${manifest.patchSha256 || "<empty>"}, actual=${actualSha}`);
        process.exit(1);
      }
    }
  ' "$REPO_ROOT"
}

check_source_checkout_drift() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const { execFileSync } = require("child_process");

    const repoRoot = process.argv[1];
    const bbSourceRepo = process.argv[2];
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

    if (!fs.existsSync(bbSourceRepo)) {
      console.log(JSON.stringify({
        sourceCheckoutAvailable: false,
        sourceCheckoutOwnedFilesModified: false,
        modifiedOwnedPaths: [],
        unownedDirtyPathsCount: 0,
        unownedDirtyPaths: []
      }));
      process.exit(0);
    }

    const manifestsDir = path.join(repoRoot, "patches", "manifests");
    const manifestFiles = fs.readdirSync(manifestsDir)
      .filter((f) => f.endsWith(".json") && f !== "source-checkout-baseline.json")
      .sort();
    const ownedSet = new Set();
    const manifests = [];
    for (const mf of manifestFiles) {
      const data = JSON.parse(fs.readFileSync(path.join(manifestsDir, mf), "utf8"));
      manifests.push(data);
      for (const p of data.ownedPaths || []) ownedSet.add(p);
    }

    const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], {
      env,
      encoding: "utf8"
    });
    const dirtyPaths = [];
    const untrackedPaths = [];
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line) continue;
      const code = line.slice(0, 2);
      const filePath = line.slice(3).trim();
      dirtyPaths.push(filePath);
      if (code === "??") untrackedPaths.push(filePath);
    }

    const unownedDirtyPaths = dirtyPaths.filter((p) => !ownedSet.has(p));
    const modifiedOwnedPaths = [];

    const baselinePath = path.join(manifestsDir, "source-checkout-baseline.json");
    if (fs.existsSync(baselinePath)) {
      const crypto = require("crypto");
      const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      const hashes = baseline.hashes || {};
      for (const relPath of ownedSet) {
        const absPath = path.join(bbSourceRepo, relPath);
        const expectedSha = hashes[relPath];
        if (!fs.existsSync(absPath)) {
          if (expectedSha) modifiedOwnedPaths.push(relPath);
          continue;
        }
        const actualSha = crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
        if (actualSha !== expectedSha) {
          modifiedOwnedPaths.push(relPath);
        }
      }
    } else {
      const tmpIdx = path.join(os.tmpdir(), `bb-drift-idx-${process.pid}-${Date.now()}`);
      try {
        fs.copyFileSync(path.join(bbSourceRepo, ".git", "index"), tmpIdx);
        const idxEnv = { ...env, GIT_INDEX_FILE: tmpIdx };
        const ownedUntracked = untrackedPaths.filter((p) => ownedSet.has(p));
        if (ownedUntracked.length > 0) {
          execFileSync("git", ["-C", bbSourceRepo, "add", "-N", "--", ...ownedUntracked], { env: idxEnv });
        }
        for (const m of manifests) {
          const patchPath = path.join(repoRoot, "patches", m.patchFile);
          if (!fs.existsSync(patchPath)) {
            modifiedOwnedPaths.push(...m.ownedPaths);
            continue;
          }
          const expectedDiff = fs.readFileSync(patchPath, "utf8");
          const actualDiff = execFileSync(
            "git",
            ["-C", bbSourceRepo, "diff", "--binary", "--full-index", "HEAD", "--", ...m.ownedPaths],
            { env: idxEnv, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
          );
          if (actualDiff !== expectedDiff) {
            modifiedOwnedPaths.push(m.patchFile);
          }
        }
      } catch (err) {
        modifiedOwnedPaths.push(`error:${err.message}`);
      } finally {
        try { fs.unlinkSync(tmpIdx); } catch {}
      }
    }

    console.log(JSON.stringify({
      sourceCheckoutAvailable: true,
      sourceCheckoutOwnedFilesModified: modifiedOwnedPaths.length > 0,
      modifiedOwnedPaths,
      unownedDirtyPathsCount: unownedDirtyPaths.length,
      unownedDirtyPaths
    }));
  ' "$REPO_ROOT" "$BB_SOURCE_REPO"
}

write_runtime_stamp() {
  local target_bb_app_dir="$1"
  local nightly_version="$2"
  local upstream_commit="$3"
  local patch_series_hash="$4"

  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const [bbAppDir, repoRoot, nightlyVersion, upstreamCommit, patchSeriesHash] = process.argv.slice(1);

    const trackedBundles = [
      "server/dist/start-server.js",
      "server/dist/plugin-sdk-runtime.js",
      "host-daemon/dist/daemon-bundle.mjs",
      "server/dist/builtin-plugins/provider-claude-code/dist/host.js",
      "server/dist/builtin-plugins/provider-codex/dist/host.js",
      "server/dist/builtin-plugins/provider-pi/dist/server.js",
      "server/dist/builtin-plugins/provider-pi/dist/host.js",
      "server/dist/builtin-plugins/provider-acp/dist/host.js",
      "server/dist/builtin-plugins/provider-usage/dist/server.js",
      "server/dist/builtin-plugins/provider-usage/dist/app.js"
    ];

    const bundleHashes = {};
    for (const rel of trackedBundles) {
      const abs = path.join(bbAppDir, rel);
      if (!fs.existsSync(abs)) {
        console.error(`Stamp generation failed: missing ${abs}`);
        process.exit(1);
      }
      bundleHashes[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    }

    const seriesPath = path.join(repoRoot, "patches", "series");
    const appliedPatches = fs.readFileSync(seriesPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    const stamp = {
      schemaVersion: 1,
      nightlyVersion,
      upstreamCommit,
      patchSeriesHash,
      appliedPatches,
      builtAt: new Date().toISOString(),
      bundleHashes
    };

    const stampPath = path.join(bbAppDir, ".bb-nightly-patch-stamp.json");
    fs.writeFileSync(stampPath, JSON.stringify(stamp, null, 2) + "\n");
  ' "$target_bb_app_dir" "$REPO_ROOT" "$nightly_version" "$upstream_commit" "$patch_series_hash"
}

verify_runtime_stamp() {
  local target_bb_app_dir="$1"
  local expected_version="${2:-}"
  local expected_commit="${3:-}"
  local expected_series_hash="${4:-}"

  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const [bbAppDir, expectedVersion, expectedCommit, expectedSeriesHash] = process.argv.slice(1);
    const stampPath = path.join(bbAppDir, ".bb-nightly-patch-stamp.json");
    if (!fs.existsSync(stampPath)) {
      process.exit(1);
    }
    let stamp;
    try {
      stamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    } catch {
      process.exit(1);
    }
    if (expectedVersion && stamp.nightlyVersion !== expectedVersion) process.exit(1);
    if (expectedCommit && stamp.upstreamCommit !== expectedCommit) process.exit(1);
    if (expectedSeriesHash && stamp.patchSeriesHash !== expectedSeriesHash) process.exit(1);

    const hashes = stamp.bundleHashes || {};
    const keys = Object.keys(hashes);
    if (keys.length === 0) process.exit(1);
    for (const rel of keys) {
      const abs = path.join(bbAppDir, rel);
      if (!fs.existsSync(abs)) process.exit(1);
      const actual = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      if (actual !== hashes[rel]) process.exit(1);
    }
  ' "$target_bb_app_dir" "$expected_version" "$expected_commit" "$expected_series_hash"
}

verify_staged_artifacts_metadata() {
  local staged_bb_app="$1"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const bbAppDir = process.argv[1];

    const startServerPath = path.join(bbAppDir, "server", "dist", "start-server.js");
    const sdkRuntimePath = path.join(bbAppDir, "server", "dist", "plugin-sdk-runtime.js");
    if (!fs.existsSync(startServerPath) || !fs.existsSync(sdkRuntimePath)) {
      console.error(`Missing server/dist/start-server.js or plugin-sdk-runtime.js`);
      process.exit(1);
    }
    const startServerContent = fs.readFileSync(startServerPath, "utf8");
    const sdkContent = fs.readFileSync(sdkRuntimePath, "utf8");
    const verMatch =
      startServerContent.match(/PLUGIN_SDK_VERSION\s*=\s*"([^"]+)"/) ||
      sdkContent.match(/PLUGIN_SDK_VERSION\s*=\s*"([^"]+)"/);
    if (!verMatch) {
      console.error("Could not extract PLUGIN_SDK_VERSION from server/dist/start-server.js");
      process.exit(1);
    }
    const expectedSdkVersion = verMatch[1];

    const plugins = ["provider-claude-code", "provider-codex", "provider-pi", "provider-acp", "provider-usage", "bb-guide", "plugin-api-docs"];
    for (const plugin of plugins) {
      const distDir = path.join(bbAppDir, "server", "dist", "builtin-plugins", plugin, "dist");
      if (!fs.existsSync(distDir)) {
        console.error(`Missing builtin plugin dist directory: ${distDir}`);
        process.exit(1);
      }
      const metaFiles = fs.readdirSync(distDir).filter((f) => f.endsWith(".meta.json"));
      if (metaFiles.length === 0) {
        console.error(`No .meta.json files in ${distDir}`);
        process.exit(1);
      }
      for (const mf of metaFiles) {
        const metaPath = path.join(distDir, mf);
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (meta.sdkVersion !== expectedSdkVersion) {
          console.error(`SDK version mismatch in ${plugin}/${mf}: ${meta.sdkVersion} !== ${expectedSdkVersion}`);
          process.exit(1);
        }
        if (mf === "host.meta.json") {
          const hostJsPath = path.join(distDir, "host.js");
          if (!fs.existsSync(hostJsPath)) {
            console.error(`Missing host.js for ${plugin}`);
            process.exit(1);
          }
          const actualHex = crypto.createHash("sha256").update(fs.readFileSync(hostJsPath)).digest("hex");
          if (meta.artifactDigest !== actualHex && meta.artifactDigest !== `sha256:${actualHex}`) {
            console.error(`artifactDigest mismatch in ${plugin}/host.meta.json: ${meta.artifactDigest} !== ${actualHex}`);
            process.exit(1);
          }
        }
      }
    }
  ' "$staged_bb_app"
}

is_target_quarantined() {
  local version="$1"
  local series_hash="$2"
  local qfile="$STATE_ROOT/state/quarantine.json"
  [[ -f "$qfile" ]] || return 1
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [qfile, version, seriesHash] = process.argv.slice(1);
    try {
      const data = JSON.parse(fs.readFileSync(qfile, "utf8"));
      const key = `${version}::${seriesHash}`;
      const found = (data.targets || []).some((t) => t.key === key);
      process.exit(found ? 0 : 1);
    } catch {
      process.exit(1);
    }
  ' "$qfile" "$version" "$series_hash"
}

quarantine_target() {
  local version="$1"
  local series_hash="$2"
  local reason="${3:-failed_health_gate}"
  ensure_state_dirs
  local qfile="$STATE_ROOT/state/quarantine.json"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [qfile, version, seriesHash, reason] = process.argv.slice(1);
    let data = { targets: [] };
    if (fs.existsSync(qfile)) {
      try { data = JSON.parse(fs.readFileSync(qfile, "utf8")); } catch {}
    }
    const key = `${version}::${seriesHash}`;
    data.targets = (data.targets || []).filter((t) => t.key !== key);
    data.targets.push({
      key,
      version,
      patchSeriesHash: seriesHash,
      reason,
      quarantinedAt: new Date().toISOString()
    });
    fs.writeFileSync(qfile, JSON.stringify(data, null, 2) + "\n");
  ' "$qfile" "$version" "$series_hash" "$reason"
}

unquarantine_target() {
  local version="$1"
  local series_hash="$2"
  local qfile="$STATE_ROOT/state/quarantine.json"
  [[ -f "$qfile" ]] || return 0
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [qfile, version, seriesHash] = process.argv.slice(1);
    try {
      const data = JSON.parse(fs.readFileSync(qfile, "utf8"));
      const key = `${version}::${seriesHash}`;
      data.targets = (data.targets || []).filter((t) => t.key !== key);
      fs.writeFileSync(qfile, JSON.stringify(data, null, 2) + "\n");
    } catch {}
  ' "$qfile" "$version" "$series_hash"
}

select_rollback_backup() {
  local requested_id="${1:-}"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const [backupsDir, requestedId] = process.argv.slice(1);
    if (!fs.existsSync(backupsDir)) process.exit(1);

    function isValidBackup(dir) {
      return (
        fs.existsSync(path.join(dir, "bb-app", "package.json")) &&
        fs.existsSync(path.join(dir, "bb-app", "server", "dist", "start-server.js"))
      );
    }

    if (requestedId) {
      const candidate = path.join(backupsDir, requestedId);
      if (isValidBackup(candidate)) {
        process.stdout.write(candidate);
        process.exit(0);
      }
      process.exit(1);
    }

    const entries = fs.readdirSync(backupsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();

    for (const name of entries) {
      const full = path.join(backupsDir, name);
      if (isValidBackup(full)) {
        process.stdout.write(full);
        process.exit(0);
      }
    }
    process.exit(1);
  ' "$STATE_ROOT/backups" "$requested_id"
}

rotate_directory_entries() {
  local dir_path="$1"
  local keep_count="$2"
  local protected_path="${3:-}"
  [[ -d "$dir_path" ]] || return 0
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const [dirPath, keepStr, protectedPath] = process.argv.slice(1);
    const keep = Number(keepStr) || 5;
    const protectedName = protectedPath ? path.basename(protectedPath) : "";
    const entries = fs.readdirSync(dirPath)
      .filter((n) => !n.startsWith("."))
      .sort()
      .reverse();
    const orderedEntries = protectedName && entries.includes(protectedName)
      ? [protectedName, ...entries.filter((n) => n !== protectedName)]
      : entries;
    for (const oldName of orderedEntries.slice(keep)) {
      fs.rmSync(path.join(dirPath, oldName), { recursive: true, force: true });
    }
  ' "$dir_path" "$keep_count" "$protected_path"
}

update_status_json() {
  local state="$1"
  local active_run_json="${2:-null}"
  local last_run_json="${3:-null}"
  local upstream_json="${4:-null}"

  ensure_state_dirs
  local drift_json
  drift_json="$(check_source_checkout_drift 2>/dev/null || echo '{"sourceCheckoutAvailable":false,"sourceCheckoutOwnedFilesModified":false,"modifiedOwnedPaths":[],"unownedDirtyPathsCount":0}')"
  local series_hash
  series_hash="$(compute_patch_series_hash 2>/dev/null || echo "")"

  local live_bb_app="$BB_APP_NODE_MODULES/bb-app"
  local stamp_valid="false"
  if verify_runtime_stamp "$live_bb_app" 2>/dev/null; then
    stamp_valid="true"
  fi

  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const [
      stateRoot,
      bbAppBundle,
      liveBbApp,
      codeModePluginDir,
      codeModePluginId,
      state,
      stampValidStr,
      currentSeriesHash,
      activeRunStr,
      lastRunStr,
      upstreamStr,
      driftStr
    ] = process.argv.slice(1);

    const statusPath = path.join(stateRoot, "state", "status.json");
    let prev = {};
    if (fs.existsSync(statusPath)) {
      try { prev = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch {}
    }

    function parseJsonOr(str, fallback) {
      if (!str || str === "null") return fallback;
      try { return JSON.parse(str); } catch { return fallback; }
    }

    let runtimeVersion = null;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(liveBbApp, "package.json"), "utf8"));
      runtimeVersion = pkg.version || null;
    } catch {}

    let stamp = null;
    try {
      stamp = JSON.parse(fs.readFileSync(path.join(liveBbApp, ".bb-nightly-patch-stamp.json"), "utf8"));
    } catch {}

    let shellVersion = prev?.installed?.shellVersion || "0.49.0";
    try {
      const infoPlist = fs.readFileSync(path.join(bbAppBundle, "Contents", "Info.plist"), "utf8");
      const m = infoPlist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
      if (m) shellVersion = m[1];
    } catch {}

    const stampValid = stampValidStr === "true";
    const driftData = parseJsonOr(driftStr, {});
    const liveAppDrift = !stampValid;

    let latestBackupId = null;
    const backupsDir = path.join(stateRoot, "backups");
    if (fs.existsSync(backupsDir)) {
      const dirs = fs.readdirSync(backupsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(backupsDir, e.name, "bb-app", "package.json")))
        .map((e) => e.name)
        .sort()
        .reverse();
      if (dirs.length > 0) latestBackupId = dirs[0];
    }

    let quarantinedTargets = [];
    const qfile = path.join(stateRoot, "state", "quarantine.json");
    if (fs.existsSync(qfile)) {
      try {
        quarantinedTargets = JSON.parse(fs.readFileSync(qfile, "utf8")).targets || [];
      } catch {}
    }

    const nextStatus = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      state,
      activeRun: parseJsonOr(activeRunStr, null),
      installed: {
        appPath: bbAppBundle,
        shellVersion,
        runtimeVersion,
        upstreamCommit: stamp?.upstreamCommit || null,
        patchSeriesHash: stamp?.patchSeriesHash || null,
        expectedPatchSeriesHash: currentSeriesHash || null,
        appliedPatches: stamp?.appliedPatches || [],
        codeModePlugin: {
          id: codeModePluginId,
          source: `path:${codeModePluginDir}`,
          status: prev?.installed?.codeModePlugin?.status || "configured"
        },
        stampValid
      },
      upstream: parseJsonOr(upstreamStr, prev.upstream || null),
      drift: {
        liveAppDrift,
        sourceCheckoutOwnedFilesModified: Boolean(driftData.sourceCheckoutOwnedFilesModified),
        modifiedOwnedPaths: driftData.modifiedOwnedPaths || [],
        unownedDirtyPathsCount: Number(driftData.unownedDirtyPathsCount || 0)
      },
      lastRun: parseJsonOr(lastRunStr, prev.lastRun || null),
      rollback: {
        availableBackupId: latestBackupId,
        lastRollbackAt: prev?.rollback?.lastRollbackAt || null,
        quarantinedTargets
      }
    };

    const tmpPath = `${statusPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(nextStatus, null, 2) + "\n");
    fs.renameSync(tmpPath, statusPath);
  ' \
    "$STATE_ROOT" \
    "$BB_APP_BUNDLE" \
    "$live_bb_app" \
    "$CODE_MODE_PLUGIN_DIR" \
    "$CODE_MODE_PLUGIN_ID" \
    "$state" \
    "$stamp_valid" \
    "$series_hash" \
    "$active_run_json" \
    "$last_run_json" \
    "$upstream_json" \
    "$drift_json"
}
