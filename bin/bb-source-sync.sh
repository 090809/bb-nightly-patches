#!/usr/bin/env bash
# Safely synchronize BB_SOURCE_REPO onto the target upstream commit
# and re-apply all canonical patches from patches/series, updating source-checkout-baseline.json.
# Refuses to run if the source checkout has unextracted modifications or unowned dirty files.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

TARGET_COMMIT=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-commit)
      TARGET_COMMIT="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-source-sync.sh [--target-commit <sha>] [--dry-run]

Safely advances BB_SOURCE_REPO to <sha>
(defaults to latest bb-app@nightly gitHead) and re-applies patches/series,
updating patches/manifests/source-checkout-baseline.json.

Safety guarantees:
  - Refuses to run if any owned file differs from source-checkout-baseline.json
    or if any unowned dirty/untracked file exists in BB_SOURCE_REPO.
  - Pre-validates that all patches apply cleanly onto <sha> in a temporary
    detached worktree before modifying BB_SOURCE_REPO.
  - Backs up all dirty files from BB_SOURCE_REPO before resetting.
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

if [[ ! -d "$BB_SOURCE_REPO/.git" ]]; then
  log_error "Source repository not found at $BB_SOURCE_REPO"
  exit "$EXIT_PREFLIGHT"
fi

# Step 1: Refuse if checkout has unextracted edits or unowned WIP files
DRIFT_JSON="$(check_source_checkout_drift)"
"$NODE_BIN" -e '
  const d = JSON.parse(process.argv[1]);
  if (d.sourceCheckoutOwnedFilesModified || d.unownedDirtyPathsCount > 0) {
    console.error("Refusing to sync source checkout: uncommitted/unextracted changes detected.");
    if (d.modifiedOwnedPaths && d.modifiedOwnedPaths.length > 0) {
      console.error("Modified owned paths:");
      for (const p of d.modifiedOwnedPaths) console.error(`  - ${p}`);
    }
    if (d.unownedDirtyPaths && d.unownedDirtyPaths.length > 0) {
      console.error("Unowned dirty paths:");
      for (const p of d.unownedDirtyPaths) console.error(`  - ${p}`);
    }
    process.exit(12);
  }
' "$DRIFT_JSON" || exit "$EXIT_EXTRACTION"

# Step 2: Fetch upstream and resolve target commit
if [[ "${SKIP_GIT_FETCH:-0}" != "1" ]]; then
  log_info "Fetching origin/main in $BB_SOURCE_REPO..."
  git -C "$BB_SOURCE_REPO" fetch --quiet origin main
fi

if [[ -z "$TARGET_COMMIT" ]]; then
  if [[ "$UPSTREAM_SOURCE" == "git-main" ]]; then
    TARGET_COMMIT="$(git -C "$BB_SOURCE_REPO" rev-parse origin/main)"
  else
    TARGET_COMMIT="$(npm view "$NPM_PACKAGE_SPEC" gitHead)"
  fi
fi

if [[ -z "$TARGET_COMMIT" ]]; then
  log_error "Could not resolve targetCommit."
  exit "$EXIT_PREFLIGHT"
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

CURRENT_HEAD="$(git -C "$BB_SOURCE_REPO" rev-parse HEAD)"
if [[ "$CURRENT_HEAD" == "$TARGET_COMMIT" ]]; then
  log_info "Source checkout $BB_SOURCE_REPO is already at $TARGET_COMMIT with clean patch baseline."
  exit 0
fi

# Step 3: Dry-run apply all patches in a temporary worktree before touching BB_SOURCE_REPO
CHECK_WT=""
cleanup_sync() {
  if [[ -n "$CHECK_WT" && -d "$CHECK_WT" ]]; then
    git -C "$BB_SOURCE_REPO" worktree remove --force "$CHECK_WT" >/dev/null 2>&1 || rm -rf "$CHECK_WT"
    git -C "$BB_SOURCE_REPO" worktree prune >/dev/null 2>&1 || true
  fi
}
trap cleanup_sync EXIT

CHECK_WT="$(mktemp -d -t bb-source-sync-check.XXXXXX)"
rm -rf "$CHECK_WT"
log_info "Validating clean patch application on $TARGET_COMMIT in temporary worktree..."
git -C "$BB_SOURCE_REPO" worktree add --detach --quiet "$CHECK_WT" "$TARGET_COMMIT"

while IFS= read -r patch_file; do
  [[ -z "$patch_file" || "$patch_file" =~ ^# ]] && continue
  if ! git -C "$CHECK_WT" apply --check "$REPO_ROOT/patches/$patch_file" 2>/dev/null; then
    log_error "Patch $patch_file does not apply cleanly onto $TARGET_COMMIT. Run bb-patch-rebase.sh first."
    exit "$EXIT_CONFLICT"
  fi
  git -C "$CHECK_WT" apply "$REPO_ROOT/patches/$patch_file"
done < "$REPO_ROOT/patches/series"

git -C "$BB_SOURCE_REPO" worktree remove --force "$CHECK_WT" >/dev/null 2>&1 || rm -rf "$CHECK_WT"
git -C "$BB_SOURCE_REPO" worktree prune >/dev/null 2>&1 || true
CHECK_WT=""

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "Dry-run succeeded: $BB_SOURCE_REPO can safely move $CURRENT_HEAD -> $TARGET_COMMIT with all patches applied."
  exit 0
fi

# Step 4: Back up current dirty files before modifying BB_SOURCE_REPO
TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
BACKUP_DIR="$STATE_ROOT/backups/source-sync-snapshot-$TIMESTAMP"
mkdir -p "$BACKUP_DIR"

"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const { execFileSync } = require("child_process");
  const [bbSourceRepo, backupDir] = process.argv.slice(1);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };
  const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], {
    env,
    encoding: "utf8"
  });
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line) continue;
    const relPath = line.slice(3).trim();
    const src = path.join(bbSourceRepo, relPath);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      const dst = path.join(backupDir, "files", relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  fs.writeFileSync(path.join(backupDir, "head.txt"), execFileSync("git", ["-C", bbSourceRepo, "rev-parse", "HEAD"], { env, encoding: "utf8" }));
' "$BB_SOURCE_REPO" "$BACKUP_DIR"
tar -czf "$BACKUP_DIR.tar.gz" -C "$BACKUP_DIR" .
rm -rf "$BACKUP_DIR"
log_info "Created source checkout backup archive: $BACKUP_DIR.tar.gz"

# Step 5: Advance BB_SOURCE_REPO to TARGET_COMMIT and re-apply patches
log_info "Advancing $BB_SOURCE_REPO from $CURRENT_HEAD to $TARGET_COMMIT..."
git -C "$BB_SOURCE_REPO" reset --hard --quiet "$TARGET_COMMIT"

# Remove any remaining owned untracked files before applying patches
"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const { execFileSync } = require("child_process");
  const [repoRoot, bbSourceRepo] = process.argv.slice(1);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  const manifestsDir = path.join(repoRoot, "patches", "manifests");
  const owned = new Set();
  for (const mf of fs.readdirSync(manifestsDir).filter((f) => f.endsWith(".json") && f !== "source-checkout-baseline.json")) {
    const data = JSON.parse(fs.readFileSync(path.join(manifestsDir, mf), "utf8"));
    for (const p of data.ownedPaths || []) owned.add(p);
  }
  const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], { env, encoding: "utf8" });
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue;
    const relPath = line.slice(3).trim();
    if (owned.has(relPath)) {
      fs.rmSync(path.join(bbSourceRepo, relPath), { force: true });
    }
  }
' "$REPO_ROOT" "$BB_SOURCE_REPO"

while IFS= read -r patch_file; do
  [[ -z "$patch_file" || "$patch_file" =~ ^# ]] && continue
  log_info "  Applying $patch_file to $BB_SOURCE_REPO..."
  git -C "$BB_SOURCE_REPO" apply "$REPO_ROOT/patches/$patch_file"
done < "$REPO_ROOT/patches/series"

# Step 6: Update source-checkout-baseline.json to reflect synced checkout
"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const crypto = require("crypto");
  const { execFileSync } = require("child_process");
  const [repoRoot, bbSourceRepo] = process.argv.slice(1);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };

  const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], {
    env,
    encoding: "utf8"
  });
  const hashes = {};
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line) continue;
    const relPath = line.slice(3).trim();
    const absPath = path.join(bbSourceRepo, relPath);
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      hashes[relPath] = crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
    }
  }

  const baselinePayload = JSON.stringify({
    createdAt: new Date().toISOString(),
    baseCommit: execFileSync("git", ["-C", bbSourceRepo, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim(),
    indexSha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(bbSourceRepo, ".git", "index"))).digest("hex"),
    statusPorcelain: statusOut,
    fileCount: Object.keys(hashes).length,
    hashes
  }, null, 2) + "\n";

  fs.writeFileSync(path.join(repoRoot, "patches", "manifests", "source-checkout-baseline.json"), baselinePayload);
' "$REPO_ROOT" "$BB_SOURCE_REPO"

# Step 7: Final drift check
FINAL_DRIFT="$(check_source_checkout_drift)"
"$NODE_BIN" -e '
  const d = JSON.parse(process.argv[1]);
  if (d.sourceCheckoutOwnedFilesModified || d.unownedDirtyPathsCount > 0) {
    console.error("Post-sync drift check failed:", JSON.stringify(d));
    process.exit(12);
  }
' "$FINAL_DRIFT"

log_info "Source checkout synchronized to $TARGET_COMMIT with all patches applied and baseline updated."
exit 0
