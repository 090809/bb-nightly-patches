#!/usr/bin/env bash
# Offline verification and staging builder for bb-nightly-patches.
# Prepares isolated git worktree at target upstream commit, applies patches,
# builds affected core and builtin-plugin artifacts, runs targeted tests,
# assembles the staged bb-app image, and validates SDK metadata and digests.
# Never stops or modifies the live /Applications/bb.app.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

TARGET_VERSION=""
TARGET_COMMIT=""
TARBALL_URL=""
TARBALL_INTEGRITY=""
FORCE_REBUILD=0
SKIP_TESTS=0
INJECT_FAULT=""
RUN_ID="${RUN_ID:-verify-$(date -u +"%Y%m%dT%H%M%SZ")}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-version)
      TARGET_VERSION="$2"
      shift 2
      ;;
    --target-commit)
      TARGET_COMMIT="$2"
      shift 2
      ;;
    --tarball-url)
      TARBALL_URL="$2"
      shift 2
      ;;
    --tarball-integrity)
      TARBALL_INTEGRITY="$2"
      shift 2
      ;;
    --run-id)
      RUN_ID="$2"
      shift 2
      ;;
    --force-rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --inject-fault)
      INJECT_FAULT="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-patch-verify.sh [options]

Options:
  --target-version <ver>       Target bb-app version (default: resolved from npm bb-app@nightly)
  --target-commit <sha>        Target git commit SHA (default: gitHead from npm bb-app@nightly)
  --tarball-url <url>          Optional tarball URL override
  --tarball-integrity <sha512> Optional Subresource Integrity sha512-... override
  --run-id <id>                Run identifier for reports
  --force-rebuild              Rebuild staging image even if cached staging exists
  --skip-tests                 Skip Vitest execution (for fixture tests only)
  --inject-fault <type>        Fault injection for automated tests: conflict|build|tests|metadata
EOF
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

verify_preflight_requirements || exit "$?"
verify_patch_manifests || {
  log_error "Patch manifest checksum verification failed."
  exit "$EXIT_PREFLIGHT"
}

PATCH_SERIES_HASH="$(compute_patch_series_hash)"
RUN_STATE_DIR="$STATE_ROOT/state/runs/$RUN_ID"
mkdir -p "$RUN_STATE_DIR"

# Resolve upstream target if not explicitly passed
if [[ -z "$TARGET_VERSION" || -z "$TARGET_COMMIT" ]]; then
  if [[ "$UPSTREAM_SOURCE" == "git-main" ]]; then
    if [[ "${SKIP_GIT_FETCH:-0}" != "1" ]]; then
      git -C "$BB_SOURCE_REPO" fetch --quiet origin main
    fi
    TARGET_COMMIT="$(git -C "$BB_SOURCE_REPO" rev-parse origin/main)"
    BASE_VER="$("$NODE_BIN" -p 'require(process.argv[1]).version' "$BB_SOURCE_REPO/packages/bb-app/package.json")"
    TARGET_VERSION="${BASE_VER}-nightly.local.${TARGET_COMMIT:0:12}"
  else
    log_info "Querying npm registry for $NPM_PACKAGE_SPEC..."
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

if [[ -z "$TARGET_VERSION" || -z "$TARGET_COMMIT" ]]; then
  log_error "Could not resolve targetVersion or targetCommit."
  exit "$EXIT_PREFLIGHT"
fi

log_info "Target version: $TARGET_VERSION"
log_info "Target commit:  $TARGET_COMMIT"
log_info "Patch series:   $PATCH_SERIES_HASH"

STAGING_SLOT_DIR="$STATE_ROOT/staging/${TARGET_VERSION}-${PATCH_SERIES_HASH}"
STAGING_BB_APP="$STAGING_SLOT_DIR/bb-app"

# Check if cached staging already exists and is valid
if [[ "$FORCE_REBUILD" -eq 0 && -z "$INJECT_FAULT" && -d "$STAGING_BB_APP" ]]; then
  if verify_runtime_stamp "$STAGING_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH" 2>/dev/null && \
     verify_staged_artifacts_metadata "$STAGING_BB_APP" 2>/dev/null; then
    log_info "Valid cached staging image already exists at $STAGING_BB_APP"
    exit 0
  fi
fi

# Ensure BB_SOURCE_REPO exists and targetCommit is present in local git object store
if [[ ! -d "$BB_SOURCE_REPO/.git" ]]; then
  log_error "BB upstream repository not found at $BB_SOURCE_REPO."
  log_error "Clone https://github.com/get-bb/bb.git into $BB_SOURCE_REPO or set BB_SOURCE_REPO in $CONFIG_FILE."
  exit "$EXIT_PREFLIGHT"
fi

if [[ "${SKIP_GIT_FETCH:-0}" != "1" ]]; then
  log_info "Fetching origin/main in $BB_SOURCE_REPO (read-only)..."
  git -C "$BB_SOURCE_REPO" fetch --quiet origin main
fi

if ! git -C "$BB_SOURCE_REPO" cat-file -e "${TARGET_COMMIT}^{commit}" 2>/dev/null; then
  if [[ "${SKIP_GIT_FETCH:-0}" != "1" ]]; then
    git -C "$BB_SOURCE_REPO" fetch --quiet origin "$TARGET_COMMIT" || true
  fi
  if ! git -C "$BB_SOURCE_REPO" cat-file -e "${TARGET_COMMIT}^{commit}" 2>/dev/null; then
    log_error "Commit $TARGET_COMMIT not found in $BB_SOURCE_REPO"
    exit "$EXIT_PREFLIGHT"
  fi
fi

# Prepare isolated worktree
log_info "Preparing isolated worktree at $WORKTREE_DIR..."
if [[ ! -d "$WORKTREE_DIR/.git" && ! -f "$WORKTREE_DIR/.git" ]]; then
  rm -rf "$WORKTREE_DIR"
  git -C "$BB_SOURCE_REPO" worktree prune >/dev/null 2>&1 || true
  git -C "$BB_SOURCE_REPO" worktree add --detach --quiet "$WORKTREE_DIR" "$TARGET_COMMIT"
else
  git -C "$WORKTREE_DIR" reset --hard --quiet
  git -C "$WORKTREE_DIR" clean -fd --quiet
  git -C "$WORKTREE_DIR" checkout --detach --quiet "$TARGET_COMMIT"
fi

AUTO_REVIEWER_SDK_LINKED=0
restore_auto_reviewer_sdk() {
  if [[ "$AUTO_REVIEWER_SDK_LINKED" -eq 1 && -d "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb" ]]; then
    rm -rf "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk"
    if [[ -e "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/.plugin-sdk.orig" || -L "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/.plugin-sdk.orig" ]]; then
      mv "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/.plugin-sdk.orig" "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk"
    fi
    AUTO_REVIEWER_SDK_LINKED=0
  fi
}

link_auto_reviewer_patched_sdk() {
  if [[ -d "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb" && -d "$WORKTREE_DIR/packages/plugin-sdk" ]]; then
    if [[ "$AUTO_REVIEWER_SDK_LINKED" -eq 0 ]]; then
      rm -rf "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/.plugin-sdk.orig"
      if [[ -e "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk" || -L "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk" ]]; then
        mv "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk" "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/.plugin-sdk.orig"
      fi
      ln -s "$WORKTREE_DIR/packages/plugin-sdk" "$AUTO_REVIEWER_PLUGIN_DIR/node_modules/@get-bb/plugin-sdk"
      AUTO_REVIEWER_SDK_LINKED=1
    fi
  fi
}

reset_worktree_clean() {
  restore_auto_reviewer_sdk
  if [[ -d "$WORKTREE_DIR" ]]; then
    git -C "$WORKTREE_DIR" reset --hard --quiet >/dev/null 2>&1 || true
    git -C "$WORKTREE_DIR" clean -fd --quiet >/dev/null 2>&1 || true
  fi
}
trap 'restore_auto_reviewer_sdk' EXIT

# Apply patch series
log_info "Applying patch series in worktree..."
if [[ "$INJECT_FAULT" == "conflict" ]]; then
  log_error "Fault injection triggered: simulating patch conflict."
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [out, commit] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({
      createdAt: new Date().toISOString(),
      failedPatch: "injected-conflict.patch",
      upstreamCommit: commit,
      conflictingFiles: ["injected/conflict.ts"],
      gitApplyStderr: "error: patch failed: injected/conflict.ts:1",
      gitLogRange: []
    }, null, 2) + "\n");
  ' "$RUN_STATE_DIR/conflict-report.json" "$TARGET_COMMIT"
  reset_worktree_clean
  exit "$EXIT_CONFLICT"
fi

while IFS= read -r patch_file; do
  [[ -z "$patch_file" || "$patch_file" =~ ^# ]] && continue
  patch_abs="$REPO_ROOT/patches/$patch_file"
  log_info "  Applying $patch_file..."
  apply_err_file="$(mktemp -t bb-apply-err.XXXXXX)"
  if ! git -C "$WORKTREE_DIR" apply --3way "$patch_abs" 2>"$apply_err_file"; then
    apply_err="$(cat "$apply_err_file")"
    rm -f "$apply_err_file"
    log_error "Patch conflict while applying $patch_file on $TARGET_COMMIT:"
    log_error "$apply_err"

    "$NODE_BIN" -e '
      const fs = require("fs");
      const path = require("path");
      const { execFileSync } = require("child_process");
      const [repoRoot, worktreeDir, reportPath, patchFile, targetCommit, applyErr] = process.argv.slice(1);
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

      const manifestName = patchFile.replace(/\.patch$/, ".json");
      let manifest = {};
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "patches", "manifests", manifestName), "utf8"));
      } catch {}

      let statusShort = "";
      try {
        statusShort = execFileSync("git", ["-C", worktreeDir, "status", "--porcelain=v1"], { env, encoding: "utf8" });
      } catch {}

      const conflictingFiles = statusShort
        .split(/\r?\n/)
        .filter((l) => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(l))
        .map((l) => l.slice(3).trim());

      let gitLogRange = [];
      if (manifest.originBaseCommit && Array.isArray(manifest.ownedPaths) && manifest.ownedPaths.length > 0) {
        try {
          const logOut = execFileSync(
            "git",
            ["-C", worktreeDir, "log", "--oneline", `${manifest.originBaseCommit}..${targetCommit}`, "--", ...manifest.ownedPaths],
            { env, encoding: "utf8" }
          );
          gitLogRange = logOut.split(/\r?\n/).filter(Boolean);
        } catch {}
      }

      fs.writeFileSync(reportPath, JSON.stringify({
        createdAt: new Date().toISOString(),
        failedPatch: patchFile,
        originBaseCommit: manifest.originBaseCommit || null,
        upstreamCommit: targetCommit,
        conflictingFiles,
        gitApplyStderr: applyErr,
        gitLogRange
      }, null, 2) + "\n");
    ' "$REPO_ROOT" "$WORKTREE_DIR" "$RUN_STATE_DIR/conflict-report.json" "$patch_file" "$TARGET_COMMIT" "$apply_err"

    reset_worktree_clean
    exit "$EXIT_CONFLICT"
  fi
  rm -f "$apply_err_file"
done < "$REPO_ROOT/patches/series"

# Synchronize target version in worktree
if [[ -f "$WORKTREE_DIR/scripts/bump-version.mjs" ]]; then
  log_info "Setting worktree lockstep version to $TARGET_VERSION..."
  (cd "$WORKTREE_DIR" && "$NODE_BIN" scripts/bump-version.mjs "$TARGET_VERSION")
fi

if [[ "$INJECT_FAULT" == "build" ]]; then
  log_error "Fault injection triggered: simulating build failure."
  reset_worktree_clean
  exit "$EXIT_BUILD_TEST"
fi

# Build and test in worktree (unless running against a minimal synthetic fixture)
if [[ "${SYNTHETIC_WORKTREE_BUILD:-0}" == "1" ]]; then
  log_info "Running in synthetic fixture build mode..."
  mkdir -p "$STAGING_BB_APP/server/dist/builtin-plugins"
  cp -R "$WORKTREE_DIR/mock-bb-app/"* "$STAGING_BB_APP/"
else
  log_info "Checking dependencies and native modules in worktree..."
  LOCK_SHA="$(shasum -a 256 "$WORKTREE_DIR/pnpm-lock.yaml" | awk '{print $1}')"
  PREV_LOCK_SHA="$(cat "$WORKTREE_DIR/node_modules/.bb-lock-sha256" 2>/dev/null || true)"
  if [[ ! -d "$WORKTREE_DIR/node_modules" || "$LOCK_SHA" != "$PREV_LOCK_SHA" ]]; then
    "$PNPM_BIN" --dir "$WORKTREE_DIR" install --frozen-lockfile --prefer-offline || \
      "$PNPM_BIN" --dir "$WORKTREE_DIR" install --no-frozen-lockfile --prefer-offline
    (cd "$WORKTREE_DIR" && "$NODE_BIN" scripts/ensure-native-modules.mjs)
    printf '%s\n' "$LOCK_SHA" > "$WORKTREE_DIR/node_modules/.bb-lock-sha256"
  fi

  log_info "Running prepare and building @get-bb/plugin, @get-bb/plugin-sdk, @bb/plugin-build, @bb/provider-bridge-acp, @bb/host-daemon, @bb/server..."
  "$PNPM_BIN" --dir "$WORKTREE_DIR" run prepare || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
  "$PNPM_BIN" --dir "$WORKTREE_DIR" exec turbo run build \
    --filter=@get-bb/plugin \
    --filter=@get-bb/plugin-sdk \
    --filter=@bb/plugin-build \
    --filter=@bb/provider-bridge-acp \
    --filter=@bb/host-daemon \
    --filter=@bb/server \
    --filter=@bb/app || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }

  log_info "Building bundled runtime artifacts for patched builtin plugins..."
  for plugin in provider-acp provider-claude-code provider-codex provider-pi provider-usage bb-guide plugin-api-docs; do
    "$PNPM_BIN" --dir "$WORKTREE_DIR/plugins/$plugin" run prepare:bundled || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
  done

  log_info "Building standalone plugin at $CODE_MODE_PLUGIN_DIR..."
  if [[ ! -d "$CODE_MODE_PLUGIN_DIR/node_modules" ]]; then
    "$PNPM_BIN" --dir "$CODE_MODE_PLUGIN_DIR" install --frozen-lockfile --prefer-offline
  fi
  "$PNPM_BIN" --dir "$CODE_MODE_PLUGIN_DIR" run build

  if [[ -d "$AUTO_REVIEWER_PLUGIN_DIR" ]]; then
    log_info "Building standalone plugin at $AUTO_REVIEWER_PLUGIN_DIR..."
    if [[ ! -d "$AUTO_REVIEWER_PLUGIN_DIR/node_modules" ]]; then
      "$PNPM_BIN" --dir "$AUTO_REVIEWER_PLUGIN_DIR" install --frozen-lockfile --prefer-offline || \
        "$PNPM_BIN" --dir "$AUTO_REVIEWER_PLUGIN_DIR" install --prefer-offline
    fi
    link_auto_reviewer_patched_sdk
    "$PNPM_BIN" --dir "$AUTO_REVIEWER_PLUGIN_DIR" run build || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
  fi

  if [[ "$SKIP_TESTS" -eq 0 ]]; then
    if [[ "$INJECT_FAULT" == "tests" ]]; then
      log_error "Fault injection triggered: simulating test failure."
      reset_worktree_clean
      exit "$EXIT_BUILD_TEST"
    fi
    log_info "Running pre-cutover test gate under Node $("$NODE_BIN" -v)..."
    if [[ ! -f "$WORKTREE_DIR/packages/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts" || "$REPO_ROOT/patches/0001-code-mode-core.patch" -nt "$WORKTREE_DIR/packages/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts" ]]; then
      "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @get-bb/plugin-sdk run build:types || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    fi
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @get-bb/plugin-sdk exec vitest run \
      src/__tests__/public-types.test.ts \
      src/testing/__tests__/fake-plugin-host.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/server exec vitest run \
      test/internal/internal-tool-call-regressions.test.ts \
      test/internal/interaction-approval-hooks.test.ts \
      test/internal/internal-interactive-requests.test.ts \
      test/services/pending-interactions.test.ts \
      test/services/plugins/first-party-provider-plugins.test.ts \
      test/services/plugins/plugin-agent-tools.test.ts \
      test/threads/thread-recovery-context.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/host-daemon exec vitest run \
      src/command-handlers/thread-recovery.test.ts \
      src/server-connection.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/cli exec vitest run \
      src/__tests__/command-output/thread-update.test.ts \
      src/__tests__/command-output/file.test.ts \
      src/__tests__/command-output/terminal-script.test.ts \
      src/__tests__/bb-cli-skill-coverage.test.ts \
      src/__tests__/failing-server-guard.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-bb-guide exec vitest run \
      server.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/thread-view exec vitest run \
      test/completed-turn-grouping.test.ts \
      test/step-summary-pending.test.ts \
      test/timeline-row-title.test.ts \
      test/timeline-view.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/client-core exec vitest run \
      test/timeline-auto-expand.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/app exec vitest run \
      src/components/thread/timeline/QuestionAnswerCard.test.tsx \
      src/components/thread/timeline/ThreadTimelineRows.dim.test.ts \
      src/components/thread/timeline/ThreadTimelineSurface.test.tsx \
      src/components/thread/timeline/active-turn-status.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter @bb/provider-bridge-acp exec vitest run \
      src/bridge/antigravity-token-usage.test.ts \
      src/bridge/antigravity-usage.test.ts \
      src/bridge/kimi-code-usage.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-provider-acp exec vitest run \
      src/agents.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-provider-claude-code exec vitest run \
      src/interactions.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-provider-codex exec vitest run \
      src/bridge/app-server-launch.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-provider-pi exec vitest run \
      src/session-params.test.ts || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$WORKTREE_DIR" --filter bb-plugin-bb--provider-usage test || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    "$PNPM_BIN" --dir "$CODE_MODE_PLUGIN_DIR" test || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    if [[ -d "$AUTO_REVIEWER_PLUGIN_DIR" ]]; then
      "$PNPM_BIN" --dir "$AUTO_REVIEWER_PLUGIN_DIR" test || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    fi
    restore_auto_reviewer_sdk
  fi

  # Assemble staging image
  log_info "Assembling staging image at $STAGING_BB_APP..."
  rm -rf "$STAGING_SLOT_DIR.tmp"
  mkdir -p "$STAGING_SLOT_DIR.tmp/bb-app"

  if [[ "$BUILD_MODE" == "full-source" ]]; then
    "$PNPM_BIN" --dir "$WORKTREE_DIR" run build || { reset_worktree_clean; exit "$EXIT_BUILD_TEST"; }
    cp -a "$WORKTREE_DIR/packages/bb-app/." "$STAGING_SLOT_DIR.tmp/bb-app/"
  else
    TARBALL_PATH="$STATE_ROOT/cache/npm-tarballs/bb-app-${TARGET_VERSION}.tgz"
    if [[ ! -f "$TARBALL_PATH" ]]; then
      if [[ -z "$TARBALL_URL" ]]; then
        log_error "Missing tarball URL for $TARGET_VERSION"
        reset_worktree_clean
        exit "$EXIT_BUILD_TEST"
      fi
      log_info "Downloading $TARBALL_URL..."
      curl -fsSL "$TARBALL_URL" -o "$TARBALL_PATH.tmp.$$"
      mv "$TARBALL_PATH.tmp.$$" "$TARBALL_PATH"
    fi

    if [[ -n "$TARBALL_INTEGRITY" ]]; then
      "$NODE_BIN" -e '
        const fs = require("fs");
        const crypto = require("crypto");
        const [tarPath, expected] = process.argv.slice(1);
        const [algo, expectedB64] = expected.split("-");
        const actualB64 = crypto.createHash(algo).update(fs.readFileSync(tarPath)).digest("base64");
        if (actualB64 !== expectedB64) {
          console.error(`Tarball integrity mismatch: expected ${expectedB64}, got ${actualB64}`);
          process.exit(1);
        }
      ' "$TARBALL_PATH" "$TARBALL_INTEGRITY" || {
        rm -f "$TARBALL_PATH"
        reset_worktree_clean
        exit "$EXIT_BUILD_TEST"
      }
      log_info "Verified npm tarball integrity ($TARBALL_INTEGRITY)"
    fi

    tar -xzf "$TARBALL_PATH" -C "$STAGING_SLOT_DIR.tmp/bb-app" --strip-components=1
  fi

  # Overlay rebuilt server artifacts
  for item in index.js start-server.js plugin-sdk-runtime.js zod-runtime.js drizzle assets builtin-skills; do
    if [[ -e "$WORKTREE_DIR/apps/server/dist/$item" ]]; then
      rm -rf "$STAGING_SLOT_DIR.tmp/bb-app/server/dist/$item"
      cp -a "$WORKTREE_DIR/apps/server/dist/$item" "$STAGING_SLOT_DIR.tmp/bb-app/server/dist/$item"
    fi
  done

  # Overlay rebuilt frontend app artifacts
  if [[ -d "$WORKTREE_DIR/apps/app/dist" ]]; then
    rm -rf "$STAGING_SLOT_DIR.tmp/bb-app/app/dist"
    cp -a "$WORKTREE_DIR/apps/app/dist" "$STAGING_SLOT_DIR.tmp/bb-app/app/dist"
  fi

  # Overlay rebuilt host-daemon artifacts
  for item in bb bb-chunks bb-parcel-watcher-child.mjs bb-plugin-host-worker.mjs bb-provider-bridge-worker.mjs bb.cmd daemon-bundle.mjs; do
    if [[ -e "$WORKTREE_DIR/apps/host-daemon/dist/$item" ]]; then
      rm -rf "$STAGING_SLOT_DIR.tmp/bb-app/host-daemon/dist/$item"
      cp -a "$WORKTREE_DIR/apps/host-daemon/dist/$item" "$STAGING_SLOT_DIR.tmp/bb-app/host-daemon/dist/$item"
    fi
  done

  # Overlay rebuilt builtin plugins
  for plugin in provider-acp provider-claude-code provider-codex provider-pi provider-usage bb-guide plugin-api-docs; do
    rm -rf "$STAGING_SLOT_DIR.tmp/bb-app/server/dist/builtin-plugins/$plugin"
    cp -a "$WORKTREE_DIR/plugins/$plugin/.bundled-runtime" "$STAGING_SLOT_DIR.tmp/bb-app/server/dist/builtin-plugins/$plugin"
  done

  rm -rf "$STAGING_SLOT_DIR"
  mv "$STAGING_SLOT_DIR.tmp" "$STAGING_SLOT_DIR"
fi

if [[ "$INJECT_FAULT" == "metadata" ]]; then
  echo '{"sdkVersion":"0.0.0-broken"}' > "$STAGING_BB_APP/server/dist/builtin-plugins/provider-pi/dist/server.meta.json"
fi

write_runtime_stamp "$STAGING_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH" || {
  rm -rf "$STAGING_SLOT_DIR"
  reset_worktree_clean
  exit "$EXIT_BUILD_TEST"
}

if ! verify_staged_artifacts_metadata "$STAGING_BB_APP"; then
  log_error "Staged artifact metadata or digest verification failed!"
  rm -rf "$STAGING_SLOT_DIR"
  reset_worktree_clean
  exit "$EXIT_BUILD_TEST"
fi

if ! verify_runtime_stamp "$STAGING_BB_APP" "$TARGET_VERSION" "$TARGET_COMMIT" "$PATCH_SERIES_HASH"; then
  log_error "Staged runtime stamp verification failed!"
  rm -rf "$STAGING_SLOT_DIR"
  reset_worktree_clean
  exit "$EXIT_BUILD_TEST"
fi

reset_worktree_clean
rotate_directory_entries "$STATE_ROOT/staging" "$KEEP_STAGING" "$STAGING_SLOT_DIR"

log_info "Offline verification and staging succeeded: $STAGING_BB_APP"
exit 0
