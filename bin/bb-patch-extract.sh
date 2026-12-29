#!/usr/bin/env bash
# Safely extract canonical patch files listed in patches/series from BB_SOURCE_REPO
# using a temporary GIT_INDEX_FILE without modifying the source checkout or its
# .git/index, followed by a round-trip byte-for-byte proof.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/bb-patch-lib.sh"

ALLOW_UNOWNED=0
SKIP_ROUNDTRIP=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow-unowned)
      ALLOW_UNOWNED=1
      shift
      ;;
    --skip-roundtrip)
      SKIP_ROUNDTRIP=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bb-patch-extract.sh [--allow-unowned] [--skip-roundtrip]

Extracts canonical patch files from BB_SOURCE_REPO into patches/*.patch
using an isolated temporary GIT_INDEX_FILE, backs up all dirty files,
updates patches/manifests/*.json checksums, and performs a round-trip
byte-for-byte verification in a temporary detached worktree.
EOF
      exit 0
      ;;
    *)
      log_error "Unknown argument: $1"
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

ensure_state_dirs

if [[ ! -d "$BB_SOURCE_REPO/.git" ]]; then
  log_error "Source repository not found at $BB_SOURCE_REPO"
  exit "$EXIT_PREFLIGHT"
fi

TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
SNAPSHOT_DIR="$STATE_ROOT/backups/dirty-checkout-snapshot-$TIMESTAMP"
mkdir -p "$SNAPSHOT_DIR"

INDEX_SHA_BEFORE="$(shasum -a 256 "$BB_SOURCE_REPO/.git/index" | awk '{print $1}')"
BASE_COMMIT="$(git -C "$BB_SOURCE_REPO" rev-parse HEAD)"

log_info "Source repo: $BB_SOURCE_REPO (HEAD: $BASE_COMMIT)"
log_info "Original .git/index SHA-256: $INDEX_SHA_BEFORE"

# Step 1 & 2: Verify dirty file coverage and create snapshot backup + SHA-256 manifest
"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const crypto = require("crypto");
  const { execFileSync } = require("child_process");

  const [repoRoot, bbSourceRepo, snapshotDir, allowUnownedStr] = process.argv.slice(1);
  const allowUnowned = allowUnownedStr === "1";
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };

  const manifestsDir = path.join(repoRoot, "patches", "manifests");
  const manifestFiles = fs.readdirSync(manifestsDir).filter((f) => f.endsWith(".json")).sort();
  const ownedToManifest = new Map();
  for (const mf of manifestFiles) {
    const data = JSON.parse(fs.readFileSync(path.join(manifestsDir, mf), "utf8"));
    for (const p of data.ownedPaths || []) {
      if (ownedToManifest.has(p)) {
        console.error(`Duplicate ownedPath across manifests: ${p}`);
        process.exit(12);
      }
      ownedToManifest.set(p, mf);
    }
  }

  const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], {
    env,
    encoding: "utf8"
  });

  const dirtyEntries = [];
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line) continue;
    const status = line.slice(0, 2);
    const relPath = line.slice(3).trim();
    dirtyEntries.push({ status, relPath });
  }

  if (dirtyEntries.length === 0) {
    console.error("No dirty files found in source checkout; refusing to overwrite patches with empty diff.");
    process.exit(12);
  }

  const unowned = dirtyEntries.filter((e) => !ownedToManifest.has(e.relPath));
  if (unowned.length > 0 && !allowUnowned) {
    console.error("Unowned dirty files detected in source checkout:");
    for (const u of unowned) console.error(`  ${u.status} ${u.relPath}`);
    process.exit(12);
  }

  const hashes = {};
  for (const entry of dirtyEntries) {
    const srcAbs = path.join(bbSourceRepo, entry.relPath);
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      const buf = fs.readFileSync(srcAbs);
      hashes[entry.relPath] = crypto.createHash("sha256").update(buf).digest("hex");
      const dstAbs = path.join(snapshotDir, "files", entry.relPath);
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(srcAbs, dstAbs);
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

  fs.writeFileSync(path.join(snapshotDir, "snapshot-manifest.json"), baselinePayload);
  fs.writeFileSync(path.join(repoRoot, "patches", "manifests", "source-checkout-baseline.json"), baselinePayload);
' "$REPO_ROOT" "$BB_SOURCE_REPO" "$SNAPSHOT_DIR" "$ALLOW_UNOWNED" || exit "$EXIT_EXTRACTION"

tar -czf "$SNAPSHOT_DIR.tar.gz" -C "$SNAPSHOT_DIR" .
log_info "Created dirty checkout backup archive: $SNAPSHOT_DIR.tar.gz"

# Step 3: Extract patches via temporary GIT_INDEX_FILE
TMP_INDEX="$(mktemp -t bb-patch-extract-index.XXXXXX)"
cleanup_extract() {
  rm -f "$TMP_INDEX"
  if [[ -n "${ROUNDTRIP_WT:-}" && -d "${ROUNDTRIP_WT:-}" ]]; then
    git -C "$BB_SOURCE_REPO" worktree remove --force "$ROUNDTRIP_WT" >/dev/null 2>&1 || rm -rf "$ROUNDTRIP_WT"
    git -C "$BB_SOURCE_REPO" worktree prune >/dev/null 2>&1 || true
  fi
}
trap cleanup_extract EXIT

cp -p "$BB_SOURCE_REPO/.git/index" "$TMP_INDEX"

"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const crypto = require("crypto");
  const { execFileSync } = require("child_process");

  const [repoRoot, bbSourceRepo, tmpIndex, baseCommit] = process.argv.slice(1);
  const idxEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_INDEX_FILE: tmpIndex };
  try {
    execFileSync("git", ["-C", bbSourceRepo, "update-index", "--really-refresh", "-q"], {
      env: idxEnv,
      stdio: "ignore",
    });
  } catch {
    // Non-zero exit is expected when tracked files have working-tree modifications.
  }

  const statusOut = execFileSync("git", ["-C", bbSourceRepo, "status", "--porcelain=v1", "-uall"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8"
  });
  const untracked = [];
  for (const line of statusOut.split(/\r?\n/)) {
    if (line.startsWith("?? ")) {
      untracked.push(line.slice(3).trim());
    }
  }
  if (untracked.length > 0) {
    execFileSync("git", ["-C", bbSourceRepo, "add", "-N", "--", ...untracked], { env: idxEnv });
  }

  const series = fs.readFileSync(path.join(repoRoot, "patches", "series"), "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  for (const patchFile of series) {
    const manifestName = patchFile.replace(/\.patch$/, ".json");
    const manifestPath = path.join(repoRoot, "patches", "manifests", manifestName);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const ownedPaths = manifest.ownedPaths || [];
    if (ownedPaths.length === 0) {
      console.error(`Manifest ${manifestName} has empty ownedPaths`);
      process.exit(12);
    }

    const diffOut = execFileSync(
      "git",
      ["-C", bbSourceRepo, "diff", "--binary", "--full-index", "HEAD", "--", ...ownedPaths],
      { env: idxEnv, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
    );
    if (!diffOut.trim()) {
      console.error(`Empty diff produced for ${patchFile}`);
      process.exit(12);
    }

    const patchPath = path.join(repoRoot, "patches", patchFile);
    fs.writeFileSync(patchPath, diffOut);
    const patchSha = crypto.createHash("sha256").update(Buffer.from(diffOut, "utf8")).digest("hex");
    manifest.patchSha256 = patchSha;
    manifest.originBaseCommit = baseCommit;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`Extracted ${patchFile} (sha256: ${patchSha}, files: ${ownedPaths.length})`);
  }
' "$REPO_ROOT" "$BB_SOURCE_REPO" "$TMP_INDEX" "$BASE_COMMIT" || exit "$EXIT_EXTRACTION"

# Verify source repo .git/index was not touched
INDEX_SHA_AFTER="$(shasum -a 256 "$BB_SOURCE_REPO/.git/index" | awk '{print $1}')"
if [[ "$INDEX_SHA_BEFORE" != "$INDEX_SHA_AFTER" ]]; then
  log_error "Source .git/index SHA-256 changed! ($INDEX_SHA_BEFORE != $INDEX_SHA_AFTER)"
  exit "$EXIT_EXTRACTION"
fi
log_info "Verified source .git/index unchanged ($INDEX_SHA_AFTER)"

# Step 4: Round-trip byte-for-byte verification in temporary detached worktree
if [[ "$SKIP_ROUNDTRIP" -eq 0 ]]; then
  ROUNDTRIP_WT="$(mktemp -d -t bb-patch-roundtrip.XXXXXX)"
  rm -rf "$ROUNDTRIP_WT"
  log_info "Creating temporary worktree at $ROUNDTRIP_WT on $BASE_COMMIT for round-trip verification..."
  git -C "$BB_SOURCE_REPO" worktree add --detach --quiet "$ROUNDTRIP_WT" "$BASE_COMMIT"

  while IFS= read -r patch_file; do
    [[ -z "$patch_file" || "$patch_file" =~ ^# ]] && continue
    git -C "$ROUNDTRIP_WT" apply --check "$REPO_ROOT/patches/$patch_file"
    git -C "$ROUNDTRIP_WT" apply "$REPO_ROOT/patches/$patch_file"
  done < "$REPO_ROOT/patches/series"

  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const { execFileSync } = require("child_process");

    const [snapshotDir, bbSourceRepo, roundtripWt] = process.argv.slice(1);
    const snap = JSON.parse(fs.readFileSync(path.join(snapshotDir, "snapshot-manifest.json"), "utf8"));
    const hashes = snap.hashes || {};

    for (const [relPath, expectedSha] of Object.entries(hashes)) {
      const wtFile = path.join(roundtripWt, relPath);
      if (!fs.existsSync(wtFile)) {
        console.error(`Round-trip missing file in worktree: ${relPath}`);
        process.exit(12);
      }
      const wtSha = crypto.createHash("sha256").update(fs.readFileSync(wtFile)).digest("hex");
      if (wtSha !== expectedSha) {
        console.error(`Round-trip SHA-256 mismatch for ${relPath}: expected ${expectedSha}, got ${wtSha}`);
        process.exit(12);
      }
      const srcFile = path.join(bbSourceRepo, relPath);
      const srcSha = crypto.createHash("sha256").update(fs.readFileSync(srcFile)).digest("hex");
      if (srcSha !== expectedSha) {
        console.error(`Source checkout file changed during extraction for ${relPath}`);
        process.exit(12);
      }
    }

    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
    const wtStatus = execFileSync("git", ["-C", roundtripWt, "status", "--porcelain=v1", "-uall"], {
      env,
      encoding: "utf8"
    });
    if (wtStatus !== snap.statusPorcelain) {
      console.error("Round-trip git status --porcelain=v1 -uall mismatch!");
      process.exit(12);
    }
    console.log(`Round-trip byte-for-byte verification passed for all ${Object.keys(hashes).length} files.`);
  ' "$SNAPSHOT_DIR" "$BB_SOURCE_REPO" "$ROUNDTRIP_WT" || exit "$EXIT_EXTRACTION"

  git -C "$BB_SOURCE_REPO" worktree remove --force "$ROUNDTRIP_WT" >/dev/null 2>&1
  git -C "$BB_SOURCE_REPO" worktree prune >/dev/null 2>&1 || true
  ROUNDTRIP_WT=""
fi

log_info "Extraction and round-trip verification complete."
