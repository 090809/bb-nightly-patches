#!/usr/bin/env bash
# Interactive / agent-assisted helper to rebase patches in the isolated worktree
# onto a new upstream commit without touching BB_SOURCE_REPO.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

MODE="start"
TARGET_COMMIT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --start)
      MODE="start"
      shift
      ;;
    --finish)
      MODE="finish"
      shift
      ;;
    --abort)
      MODE="abort"
      shift
      ;;
    --target-commit)
      TARGET_COMMIT="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage:
  bb-patch-rebase.sh --start [--target-commit <sha>]
      Prepares the isolated worktree at <sha> (or latest bb-app@nightly gitHead)
      and applies patches with 3-way conflict markers so conflicts can be resolved
      in $WORKTREE_DIR.

  bb-patch-rebase.sh --finish
      Verifies no conflict markers remain in $WORKTREE_DIR, regenerates
      all patch files from patches/series using a temporary GIT_INDEX_FILE,
      and updates patches/manifests/*.json.

  bb-patch-rebase.sh --abort
      Resets and cleans $WORKTREE_DIR.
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

if [[ "$MODE" == "abort" ]]; then
  if [[ -d "$WORKTREE_DIR" ]]; then
    git -C "$WORKTREE_DIR" reset --hard
    git -C "$WORKTREE_DIR" clean -fd
    log_info "Aborted rebase and cleaned $WORKTREE_DIR"
  fi
  exit 0
fi

if [[ "$MODE" == "start" ]]; then
  if [[ -z "$TARGET_COMMIT" ]]; then
    TARGET_COMMIT="$(npm view "$NPM_PACKAGE_SPEC" gitHead)"
  fi
  git -C "$BB_SOURCE_REPO" fetch --quiet origin main
  if [[ ! -d "$WORKTREE_DIR/.git" && ! -f "$WORKTREE_DIR/.git" ]]; then
    git -C "$BB_SOURCE_REPO" worktree add --detach "$WORKTREE_DIR" "$TARGET_COMMIT"
  else
    git -C "$WORKTREE_DIR" reset --hard
    git -C "$WORKTREE_DIR" clean -fd
    git -C "$WORKTREE_DIR" checkout --detach "$TARGET_COMMIT"
  fi
  log_info "Worktree checked out at $TARGET_COMMIT ($WORKTREE_DIR)"
  while IFS= read -r patch_file; do
    [[ -z "$patch_file" || "$patch_file" =~ ^# ]] && continue
    log_info "Applying $patch_file with --3way..."
    if ! git -C "$WORKTREE_DIR" apply --3way "$REPO_ROOT/patches/$patch_file"; then
      log_warn "Conflicts present in $WORKTREE_DIR while applying $patch_file."
      log_warn "Resolve conflicts in $WORKTREE_DIR, then run: $0 --finish"
      exit "$EXIT_CONFLICT"
    fi
  done < "$REPO_ROOT/patches/series"
  log_info "All patches applied cleanly on $TARGET_COMMIT. Run '$0 --finish' to update patch files and originBaseCommit."
  exit 0
fi

if [[ "$MODE" == "finish" ]]; then
  if [[ ! -d "$WORKTREE_DIR" ]]; then
    log_error "Worktree not found at $WORKTREE_DIR"
    exit "$EXIT_PREFLIGHT"
  fi
  WT_COMMIT="$(git -C "$WORKTREE_DIR" rev-parse HEAD)"
  # Ensure no unresolved merge markers remain
  if git -C "$WORKTREE_DIR" diff --check | grep -q "conflict marker"; then
    log_error "Unresolved conflict markers remain in $WORKTREE_DIR"
    exit "$EXIT_CONFLICT"
  fi

  TMP_INDEX="$(mktemp -t bb-rebase-index.XXXXXX)"
  trap 'rm -f "$TMP_INDEX"' EXIT
  GIT_DIR_WT="$(git -C "$WORKTREE_DIR" rev-parse --git-dir)"
  cp "$GIT_DIR_WT/index" "$TMP_INDEX"

  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const { execFileSync } = require("child_process");

    const [repoRoot, worktreeDir, tmpIndex, wtCommit] = process.argv.slice(1);
    const idxEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: tmpIndex };

    execFileSync("git", ["-C", worktreeDir, "reset", "--quiet", "HEAD"], { env: idxEnv });

    const statusOut = execFileSync("git", ["-C", worktreeDir, "status", "--porcelain=v1", "-uall"], {
      env: idxEnv,
      encoding: "utf8"
    });
    const untracked = statusOut
      .split(/\r?\n/)
      .filter((l) => l.startsWith("?? "))
      .map((l) => l.slice(3).trim());
    if (untracked.length > 0) {
      execFileSync("git", ["-C", worktreeDir, "add", "-N", "--", ...untracked], { env: idxEnv });
    }

    const series = fs.readFileSync(path.join(repoRoot, "patches", "series"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    for (const patchFile of series) {
      const manifestName = patchFile.replace(/\.patch$/, ".json");
      const manifestPath = path.join(repoRoot, "patches", "manifests", manifestName);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const diffOut = execFileSync(
        "git",
        ["-C", worktreeDir, "diff", "--binary", "--full-index", "HEAD", "--", ...manifest.ownedPaths],
        { env: idxEnv, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
      );
      if (!diffOut.trim()) {
        console.error(`Empty diff for ${patchFile}`);
        process.exit(12);
      }
      fs.writeFileSync(path.join(repoRoot, "patches", patchFile), diffOut);
      manifest.patchSha256 = crypto.createHash("sha256").update(Buffer.from(diffOut, "utf8")).digest("hex");
      manifest.originBaseCommit = wtCommit;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
      console.log(`Updated ${patchFile} onto ${wtCommit} (sha256: ${manifest.patchSha256})`);
    }
  ' "$REPO_ROOT" "$WORKTREE_DIR" "$TMP_INDEX" "$WT_COMMIT"

  git -C "$WORKTREE_DIR" reset --hard --quiet
  git -C "$WORKTREE_DIR" clean -fd --quiet
  log_info "Rebase finished and manifests updated to $WT_COMMIT."
fi
