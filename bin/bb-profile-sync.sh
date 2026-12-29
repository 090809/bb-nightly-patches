#!/usr/bin/env bash
# Export, diff, and apply a declarative BB plugins, settings & automations profile.
#
# Modes:
#   export [--local] [--output <path>]
#     - Public mode (default): writes sanitized portable profile to
#       $REPO_ROOT/config/bb-profile.json (safe to commit to git; zero secrets,
#       zero local paths, zero machine/project IDs; automations are whitelisted
#       and templatized with {{REPO_ROOT}}, {{BB_SOURCE_REPO}}, {{STATE_ROOT}},
#       {{AUTO_REVIEWER_PLUGIN_DIR}}, {{PROJECT_ID}}, {{TIMEZONE}}).
#     - Local mode (--local): writes a fuller personal backup to
#       $STATE_ROOT/profile-local.json (chmod 0600, outside git; includes all
#       automations and personal plugin settings, while still excluding
#       credentials, OAuth tokens, push subscriptions, and serverId).
#
#   diff [--local] [--profile <path>] [--exit-code]
#     - Compares live BB plugins, settings, and automations against the profile.
#
#   apply [--local] [--profile <path>] [--dry-run] [--skip-plugins]
#         [--skip-settings] [--skip-acp] [--skip-automations]
#         [--timezone <iana>] [--automation-project <project-id>]
#     - Idempotently installs/moves plugins, toggles enabled/disabled states,
#       restores ACP registry agents, applies whitelisted settings, and creates
#       or updates automations.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=bb-patch-lib.sh
source "$SCRIPT_DIR/bb-patch-lib.sh"

usage() {
  cat <<'EOF'
Usage:
  bb-profile-sync.sh export [--local] [--output <path>]
  bb-profile-sync.sh diff   [--local] [--profile <path>] [--exit-code]
  bb-profile-sync.sh apply  [--local] [--profile <path>] [--dry-run]
                            [--skip-plugins] [--skip-settings] [--skip-acp]
                            [--skip-automations] [--skip-provider-configs]
                            [--timezone <iana>] [--automation-project <project-id>]

Options:
  --local                       Use personal snapshot ($STATE_ROOT/profile-local.json, chmod 0600)
                                instead of public repo profile ($REPO_ROOT/config/bb-profile.json).
  --output <path>               Override output path for export.
  --profile <path>              Override input profile path for diff/apply.
  --dry-run                     Print planned changes without modifying BB.
  --skip-plugins                Skip plugin install/enable/disable during apply.
  --skip-settings               Skip pluginSettings/pluginKv/appSettings during apply.
  --skip-acp                    Skip ACP registry agent additions during apply.
  --skip-automations            Skip automation create/update during apply.
  --skip-provider-configs       Skip provider config files (e.g. ~/.gemini/config/agents/bb/agent.md).
  --timezone <iana>             IANA timezone for {{TIMEZONE}} during apply (default: host timezone).
  --automation-project <id>     Target BB project ID for projectScope="bb" automations during apply.
  --exit-code                   For diff: exit 1 when drift is detected.
EOF
}

if [[ $# -lt 1 ]]; then
  usage >&2
  exit "$EXIT_PREFLIGHT"
fi

ACTION="$1"
shift

MODE="public"
PROFILE_PATH=""
DRY_RUN=0
SKIP_PLUGINS=0
SKIP_SETTINGS=0
SKIP_ACP=0
SKIP_AUTOMATIONS=0
SKIP_PROVIDER_CONFIGS=0
EXIT_CODE_ON_DIFF=0
TIMEZONE_OVERRIDE=""
AUTOMATION_PROJECT_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      MODE="local"
      shift
      ;;
    --output|--profile)
      if [[ $# -lt 2 ]]; then
        log_error "$1 requires a path argument"
        exit "$EXIT_PREFLIGHT"
      fi
      PROFILE_PATH="$2"
      shift 2
      ;;
    --timezone)
      if [[ $# -lt 2 ]]; then
        log_error "--timezone requires an IANA timezone argument"
        exit "$EXIT_PREFLIGHT"
      fi
      TIMEZONE_OVERRIDE="$2"
      shift 2
      ;;
    --automation-project)
      if [[ $# -lt 2 ]]; then
        log_error "--automation-project requires a project ID argument"
        exit "$EXIT_PREFLIGHT"
      fi
      AUTOMATION_PROJECT_OVERRIDE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-plugins)
      SKIP_PLUGINS=1
      shift
      ;;
    --skip-settings)
      SKIP_SETTINGS=1
      shift
      ;;
    --skip-acp)
      SKIP_ACP=1
      shift
      ;;
    --skip-automations)
      SKIP_AUTOMATIONS=1
      shift
      ;;
    --skip-provider-configs)
      SKIP_PROVIDER_CONFIGS=1
      shift
      ;;
    --exit-code)
      EXIT_CODE_ON_DIFF=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "Unknown argument: $1"
      usage >&2
      exit "$EXIT_PREFLIGHT"
      ;;
  esac
done

case "$ACTION" in
  export|diff|apply) ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    log_error "Unknown action: $ACTION"
    usage >&2
    exit "$EXIT_PREFLIGHT"
    ;;
esac

if [[ -z "$PROFILE_PATH" ]]; then
  if [[ "$MODE" == "local" ]]; then
    PROFILE_PATH="$STATE_ROOT/profile-local.json"
  else
    PROFILE_PATH="$REPO_ROOT/config/bb-profile.json"
  fi
fi

BB_DB_PATH="${BB_DB_PATH:-$BB_DATA_DIR/bb.db}"
BB_BIN="${BB_BIN:-$(command -v bb 2>/dev/null || echo bb)}"
STAMP_FILE="$BB_APP_NODE_MODULES/bb-app/.bb-nightly-patch-stamp.json"

if [[ ! -x "$NODE_BIN" ]]; then
  log_error "Node 22 binary not found at $NODE_BIN"
  exit "$EXIT_PREFLIGHT"
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  log_error "sqlite3 is required"
  exit "$EXIT_PREFLIGHT"
fi

if [[ ! -f "$BB_DB_PATH" ]]; then
  log_error "BB database not found at $BB_DB_PATH"
  exit "$EXIT_PREFLIGHT"
fi

export PATH="$NODE_BIN_DIR:$PATH"

"$NODE_BIN" - \
  "$ACTION" \
  "$MODE" \
  "$PROFILE_PATH" \
  "$REPO_ROOT" \
  "$BB_SOURCE_REPO" \
  "$STATE_ROOT" \
  "$AUTO_REVIEWER_PLUGIN_DIR" \
  "$BB_DB_PATH" \
  "$BB_BIN" \
  "$PNPM_BIN" \
  "$STAMP_FILE" \
  "$DRY_RUN" \
  "$SKIP_PLUGINS" \
  "$SKIP_SETTINGS" \
  "$SKIP_ACP" \
  "$SKIP_AUTOMATIONS" \
  "$SKIP_PROVIDER_CONFIGS" \
  "$EXIT_CODE_ON_DIFF" \
  "$TIMEZONE_OVERRIDE" \
  "$AUTOMATION_PROJECT_OVERRIDE" <<'NODE_SCRIPT'
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const [
  action,
  mode,
  profilePath,
  repoRoot,
  bbSourceRepo,
  stateRoot,
  autoReviewerPluginDir,
  bbDbPath,
  bbBin,
  pnpmBin,
  stampFile,
  dryRunFlag,
  skipPluginsFlag,
  skipSettingsFlag,
  skipAcpFlag,
  skipAutomationsFlag,
  skipProviderConfigsFlag,
  exitCodeOnDiffFlag,
  timezoneOverride,
  automationProjectOverride,
] = process.argv.slice(2);

const DRY_RUN = dryRunFlag === "1";
const SKIP_PLUGINS = skipPluginsFlag === "1";
const SKIP_SETTINGS = skipSettingsFlag === "1";
const SKIP_ACP = skipAcpFlag === "1";
const SKIP_AUTOMATIONS = skipAutomationsFlag === "1";
const SKIP_PROVIDER_CONFIGS = skipProviderConfigsFlag === "1";
const EXIT_CODE_ON_DIFF = exitCodeOnDiffFlag === "1";
const TARGET_HOME = process.env.BB_PROFILE_HOME || os.homedir();

const MANAGED_PROVIDER_CONFIGS = [
  {
    id: "antigravity-bb-agent",
    source: "config/antigravity/agents/bb/agent.md",
    target: "~/.gemini/config/agents/bb/agent.md",
  },
  {
    id: "workflow-parallel-recon",
    source: "config/workflows/parallel-recon.js",
    target: "~/.bb/workflows/parallel-recon.js",
  },
  {
    id: "workflow-verify-diff",
    source: "config/workflows/verify-diff.js",
    target: "~/.bb/workflows/verify-diff.js",
  },
  {
    id: "workflow-red-team-panel",
    source: "config/workflows/red-team-panel.js",
    target: "~/.bb/workflows/red-team-panel.js",
  },
];

function expandHome(p) {
  if (p === "~") return TARGET_HOME;
  if (p.startsWith("~/")) return path.join(TARGET_HOME, p.slice(2));
  return p;
}

const PUBLIC_PLUGIN_SETTINGS_ALLOW = {
  "provider-acp": new Set(["customAgents"]),
  "provider-claude-code": new Set(["memoryEnabled"]),
  "provider-codex": new Set(["memoryEnabled", "subagentsDisabled"]),
  "push-notifications": new Set(["childLevel"]),
};

const LOCAL_EXTRA_PLUGIN_SETTINGS_ALLOW = {
  "custom-instructions": new Set(["instructions"]),
  day: new Set(["barkIconUrl", "barkServerUrl"]),
  "mcp-connector": new Set(["servers"]),
  "openai-compat": new Set(["project"]),
  share: new Set(["allowWriteShares", "bindHost", "publicBaseUrl"]),
};

const PUBLIC_PLUGIN_KV_ALLOW = {
  "auto-reviewer": new Set(["config:v1"]),
  "bb--storage-retention": new Set(["policy"]),
  "bb-ai": new Set(["enabled"]),
  burn: new Set(["settings-copy"]),
  "model-visibility": new Set(["hiddenModels"]),
  spaces: new Set(["showOthersInMore", "switcherStyle"]),
};

const LOCAL_EXTRA_PLUGIN_KV_ALLOW = {
  "concurrency-limit": new Set(["host-capacities"]),
  spaces: new Set(["activeSpaceId", "spaces"]),
};

const PUBLIC_APP_SETTINGS_ALLOW = new Set([
  "allowFastServiceTier",
  "confirmDesktopQuit",
  "confirmThreadArchive",
  "defaultMachineAccess",
  "defaultProviderId",
  "disabledProviderIds",
  "earlyAdopter",
  "idleProviderSessionTimeoutMinutes",
  "keepHistoryAfterContextClear",
  "localNetworkEnabled",
  "machineGitCredentialsEnabled",
  "managedBranchPrefix",
  "providerCompletedTurnDisplay",
  "providerOrder",
  "resumeThreadsAfterRestart",
  "showDiagnosticEvents",
  "showKeyboardHints",
  "steerActiveThreadOnEnter",
  "streamerMode",
  "summarizeShellCommands",
  "telemetryEnabled",
  "terminalCopyOnSelect",
]);

const LOCAL_EXTRA_APP_SETTINGS_ALLOW = new Set([
  "machineServerUrl",
]);

const PUBLIC_AUTOMATION_NAMES = new Set([
  "Daily memory extraction",
  "Ежедневный разбор блокировок Auto-Reviewer",
  "Ночное обновление BB, плагинов, ACP и патчей",
]);

function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = sortKeysDeep(value[k]);
    }
    return out;
  }
  return value;
}

function stableJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

function parseJsonSafe(str) {
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

function querySqliteJson(sql) {
  const out = execFileSync("sqlite3", ["-readonly", "-json", bbDbPath, sql], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  return JSON.parse(out);
}

function toSqlHexText(str) {
  return `CAST(X'${Buffer.from(String(str), "utf8").toString("hex")}' AS TEXT)`;
}

function execSqliteTransaction(statements) {
  if (statements.length === 0) return;
  const script = [
    "PRAGMA busy_timeout = 5000;",
    "BEGIN IMMEDIATE;",
    ...statements,
    "COMMIT;",
  ].join("\n");
  execFileSync("sqlite3", [bbDbPath], {
    input: script + "\n",
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function runBbJson(args) {
  const out = execFileSync(bbBin, args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const objIdx = out.indexOf("{");
  const arrIdx = out.indexOf("[");
  let start = -1;
  if (objIdx >= 0 && arrIdx >= 0) start = Math.min(objIdx, arrIdx);
  else start = Math.max(objIdx, arrIdx);
  if (start < 0) {
    throw new Error(`No JSON in output of: ${bbBin} ${args.join(" ")}`);
  }
  return JSON.parse(out.slice(start));
}

function readLivePlugins() {
  if (process.env.BB_PROFILE_MOCK_PLUGINS_JSON) {
    return JSON.parse(fs.readFileSync(process.env.BB_PROFILE_MOCK_PLUGINS_JSON, "utf8")).plugins || [];
  }
  const data = runBbJson(["plugin", "list", "--json"]);
  return Array.isArray(data.plugins) ? data.plugins : [];
}

function readLiveAcpAddedAgents() {
  if (process.env.BB_PROFILE_MOCK_ACP_JSON) {
    const d = JSON.parse(fs.readFileSync(process.env.BB_PROFILE_MOCK_ACP_JSON, "utf8"));
    return Array.isArray(d.agents) ? d.agents : [];
  }
  try {
    const data = runBbJson(["acp", "registry", "--json"]);
    const agents = Array.isArray(data.agents) ? data.agents : [];
    return agents
      .filter((a) => a && (a.status === "added" || a.status === "update-available"))
      .map((a) => String(a.id))
      .sort();
  } catch {
    return [];
  }
}

let cachedProjects = null;
function readLiveProjects() {
  if (cachedProjects) return cachedProjects;
  if (process.env.BB_PROFILE_MOCK_AUTOMATIONS_JSON) {
    const d = JSON.parse(fs.readFileSync(process.env.BB_PROFILE_MOCK_AUTOMATIONS_JSON, "utf8"));
    cachedProjects = Array.isArray(d.projects) ? d.projects : [];
    return cachedProjects;
  }
  try {
    const data = runBbJson(["project", "list", "--include-personal", "--json"]);
    cachedProjects = Array.isArray(data) ? data : (data.projects || data.items || []);
    return cachedProjects;
  } catch {
    cachedProjects = [];
    return cachedProjects;
  }
}

let cachedAutomations = null;
function readLiveAutomations() {
  if (cachedAutomations) return cachedAutomations;
  if (process.env.BB_PROFILE_MOCK_AUTOMATIONS_JSON) {
    const d = JSON.parse(fs.readFileSync(process.env.BB_PROFILE_MOCK_AUTOMATIONS_JSON, "utf8"));
    cachedAutomations = Array.isArray(d.automations) ? d.automations : [];
    return cachedAutomations;
  }
  const projects = readLiveProjects();
  const out = [];
  for (const p of projects) {
    if (!p || !p.id) continue;
    try {
      const listRes = runBbJson(["automation", "list", "--project", p.id, "--json"]);
      const items = Array.isArray(listRes) ? listRes : (listRes.automations || listRes.items || []);
      for (const item of items) {
        if (!item || !item.id) continue;
        const detail = runBbJson(["automation", "show", item.id, "--project", p.id, "--json"]);
        const a = detail.automation || detail;
        out.push({
          ...a,
          projectId: a.projectId || p.id,
          projectName: p.name || "",
        });
      }
    } catch {
      // Ignore projects where automation listing is unavailable
    }
  }
  cachedAutomations = out;
  return out;
}

function readSqliteTables() {
  const tables = new Set(
    querySqliteJson("SELECT name FROM sqlite_master WHERE type='table';").map((r) => r.name)
  );
  const pluginSettings = tables.has("plugin_settings")
    ? querySqliteJson("SELECT plugin_id, key, value FROM plugin_settings ORDER BY plugin_id, key;")
    : [];
  const pluginKv = tables.has("plugin_kv")
    ? querySqliteJson("SELECT plugin_id, key, value FROM plugin_kv ORDER BY plugin_id, key;")
    : [];
  const userPluginChoices = tables.has("user_plugin_choices")
    ? querySqliteJson("SELECT plugin_id, enabled, removed_at FROM user_plugin_choices ORDER BY plugin_id;")
    : [];
  const appSettings = tables.has("app_settings_values")
    ? querySqliteJson("SELECT key, value FROM app_settings_values ORDER BY key;")
    : [];
  return { pluginSettings, pluginKv, userPluginChoices, appSettings };
}

function sanitizeAutoReviewerConfig(val, isLocal) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  if (isLocal) return val;
  return {
    ...val,
    customRulesPrompt: "",
    extraAllowPatterns: [],
    extraAskPatterns: [],
    extraDenyPatterns: [],
  };
}

function sanitizeAutomationPrompt(prompt, projectId) {
  let text = String(prompt || "");
  const homeDir = os.homedir();
  const replacements = [
    [path.resolve(autoReviewerPluginDir), "{{AUTO_REVIEWER_PLUGIN_DIR}}"],
    [path.resolve(repoRoot, "plugins", "bb-plugin-auto-reviewer"), "{{AUTO_REVIEWER_PLUGIN_DIR}}"],
    [path.resolve(path.dirname(repoRoot), "bb-plugin-auto-reviewer"), "{{AUTO_REVIEWER_PLUGIN_DIR}}"],
    [path.resolve(repoRoot), "{{REPO_ROOT}}"],
    [path.resolve(bbSourceRepo), "{{BB_SOURCE_REPO}}"],
    [path.resolve(stateRoot), "{{STATE_ROOT}}"],
    [homeDir, "~"],
  ]
    .filter(([from]) => from && from.length > 1)
    .sort((a, b) => b[0].length - a[0].length);

  for (const [from, to] of replacements) {
    text = text.split(from).join(to);
  }
  if (projectId && projectId !== "proj_personal") {
    text = text.split(projectId).join("{{PROJECT_ID}}");
  }
  text = text.replace(/\bPR\/MR\/issue\/Kaiten ID\b/g, "PR/MR/issue/ticket ID");
  return text;
}

function renderAutomationTemplate(str, vars) {
  let text = String(str || "");
  for (const [k, v] of Object.entries(vars)) {
    text = text.split(`{{${k}}}`).join(String(v));
  }
  return text;
}

function resolveHostTimezone() {
  if (timezoneOverride) return timezoneOverride;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return tz;
  } catch {}
  return "UTC";
}

function resolveProjectIdForScope(scope, explicitProjectId) {
  if (explicitProjectId) return explicitProjectId;
  if (scope === "personal") return "proj_personal";
  if (automationProjectOverride) return automationProjectOverride;
  const projects = readLiveProjects();
  const bbProj = projects.find((p) => p && String(p.name || "").toLowerCase() === "bb");
  if (bbProj && bbProj.id) return bbProj.id;
  return "proj_personal";
}

function normalizeAutomationRecord(a, isLocal) {
  const trigger = a.trigger && typeof a.trigger === "object" ? a.trigger : {};
  const execution = a.execution && typeof a.execution === "object" ? a.execution : {};

  if (!isLocal) {
    if (!a.enabled) return null;
    if (!PUBLIC_AUTOMATION_NAMES.has(a.name)) return null;
    if (trigger.triggerType !== "schedule" || !trigger.cron) return null;
    if (execution.mode !== "agent" || !execution.prompt) return null;

    const projectScope =
      a.projectId === "proj_personal"
        ? "personal"
        : String(a.projectName || "").toLowerCase() === "bb"
          ? "bb"
          : "personal";

    const outExecution = {
      mode: "agent",
      prompt: sanitizeAutomationPrompt(execution.prompt, a.projectId),
    };
    if (execution.providerId) outExecution.providerId = execution.providerId;
    if (execution.model) outExecution.model = execution.model;
    if (execution.reasoningLevel) outExecution.reasoningLevel = execution.reasoningLevel;
    if (execution.serviceTier) outExecution.serviceTier = execution.serviceTier;
    if (execution.permissionMode) outExecution.permissionMode = execution.permissionMode;

    return {
      name: a.name,
      enabled: true,
      projectScope,
      trigger: {
        triggerType: "schedule",
        cron: trigger.cron,
        timezone: "{{TIMEZONE}}",
      },
      execution: outExecution,
    };
  }

  // Local mode: preserve all automations with concrete projectId and trigger/execution config
  const outTrigger = { triggerType: trigger.triggerType || "schedule" };
  if (trigger.cron) outTrigger.cron = trigger.cron;
  if (trigger.timezone) outTrigger.timezone = trigger.timezone;
  if (trigger.at) outTrigger.at = trigger.at;

  const outExecution = { mode: execution.mode || "agent" };
  if (execution.mode === "script") {
    if (execution.script !== undefined) outExecution.script = execution.script;
    if (execution.interpreter) outExecution.interpreter = execution.interpreter;
    if (execution.timeoutMs !== undefined) outExecution.timeoutMs = execution.timeoutMs;
    if (execution.workingDirectory) outExecution.workingDirectory = execution.workingDirectory;
  } else {
    if (execution.prompt !== undefined) outExecution.prompt = execution.prompt;
    if (execution.providerId) outExecution.providerId = execution.providerId;
    if (execution.model) outExecution.model = execution.model;
    if (execution.reasoningLevel) outExecution.reasoningLevel = execution.reasoningLevel;
    if (execution.serviceTier) outExecution.serviceTier = execution.serviceTier;
    if (execution.permissionMode) outExecution.permissionMode = execution.permissionMode;
  }

  return {
    name: a.name,
    enabled: Boolean(a.enabled),
    projectId: a.projectId,
    projectName: a.projectName || "",
    trigger: outTrigger,
    execution: outExecution,
  };
}

function buildSnapshot(targetMode) {
  const isLocal = targetMode === "local";
  const repoPluginsRoot = path.resolve(repoRoot, "plugins");
  const livePlugins = readLivePlugins();
  const { pluginSettings, pluginKv, userPluginChoices, appSettings } = readSqliteTables();

  const localRepoPlugins = [];
  const localExternalPlugins = [];
  const externalPlugins = [];

  for (const p of livePlugins) {
    if (!p || !p.id) continue;
    const source = String(p.source || "");
    if (p.provenance === "builtin" || source.startsWith("builtin:")) {
      continue;
    }
    if (source.startsWith("path:")) {
      const absPath = path.resolve(source.slice("path:".length));
      const rel = path.relative(repoPluginsRoot, absPath);
      const insideRepo = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      if (insideRepo) {
        localRepoPlugins.push({
          id: p.id,
          path: path.posix.join("plugins", ...rel.split(path.sep)),
          enabled: Boolean(p.enabled),
        });
      } else if (isLocal) {
        localExternalPlugins.push({
          id: p.id,
          path: absPath,
          enabled: Boolean(p.enabled),
        });
      }
      continue;
    }
    if (isLocal || p.enabled) {
      externalPlugins.push({
        id: p.id,
        source,
        enabled: Boolean(p.enabled),
      });
    }
  }

  localRepoPlugins.sort((a, b) => a.id.localeCompare(b.id));
  localExternalPlugins.sort((a, b) => a.id.localeCompare(b.id));
  externalPlugins.sort((a, b) => a.id.localeCompare(b.id));

  const builtinChoices = {};
  for (const row of userPluginChoices) {
    if (row.removed_at !== null && row.removed_at !== undefined) continue;
    if (row.enabled === 0 || row.enabled === 1) {
      builtinChoices[row.plugin_id] = row.enabled === 1;
    }
  }

  const outPluginSettings = {};
  for (const row of pluginSettings) {
    const inPublic = PUBLIC_PLUGIN_SETTINGS_ALLOW[row.plugin_id]?.has(row.key) || false;
    const inLocal = isLocal && (LOCAL_EXTRA_PLUGIN_SETTINGS_ALLOW[row.plugin_id]?.has(row.key) || false);
    if (!inPublic && !inLocal) continue;
    if (!outPluginSettings[row.plugin_id]) outPluginSettings[row.plugin_id] = {};
    outPluginSettings[row.plugin_id][row.key] = parseJsonSafe(row.value);
  }

  const outPluginKv = {};
  for (const row of pluginKv) {
    const inPublic = PUBLIC_PLUGIN_KV_ALLOW[row.plugin_id]?.has(row.key) || false;
    const inLocal = isLocal && (LOCAL_EXTRA_PLUGIN_KV_ALLOW[row.plugin_id]?.has(row.key) || false);
    if (!inPublic && !inLocal) continue;
    let parsed = parseJsonSafe(row.value);
    if (row.plugin_id === "auto-reviewer" && row.key === "config:v1") {
      parsed = sanitizeAutoReviewerConfig(parsed, isLocal);
    }
    if (!outPluginKv[row.plugin_id]) outPluginKv[row.plugin_id] = {};
    outPluginKv[row.plugin_id][row.key] = parsed;
  }

  const outAppSettings = {};
  for (const row of appSettings) {
    const inPublic = PUBLIC_APP_SETTINGS_ALLOW.has(row.key);
    const inLocal = isLocal && LOCAL_EXTRA_APP_SETTINGS_ALLOW.has(row.key);
    if (!inPublic && !inLocal) continue;
    outAppSettings[row.key] = parseJsonSafe(row.value);
  }

  const acpRegistryAgents = readLiveAcpAddedAgents();

  const liveAutomations = readLiveAutomations();
  const automations = [];
  for (const a of liveAutomations) {
    const norm = normalizeAutomationRecord(a, isLocal);
    if (norm) automations.push(norm);
  }
  automations.sort((a, b) => a.name.localeCompare(b.name));

  const providerConfigs = MANAGED_PROVIDER_CONFIGS.filter((cfg) =>
    fs.existsSync(path.resolve(repoRoot, cfg.source))
  ).map((cfg) => ({
    id: cfg.id,
    source: cfg.source,
    target: cfg.target,
  }));

  const pluginsSection = {
    local: localRepoPlugins,
    ...(isLocal && localExternalPlugins.length > 0 ? { localExternal: localExternalPlugins } : {}),
    external: externalPlugins,
    builtinChoices,
  };

  return sortKeysDeep({
    schemaVersion: 1,
    mode: targetMode,
    plugins: pluginsSection,
    acpRegistryAgents,
    automations,
    providerConfigs,
    pluginSettings: outPluginSettings,
    pluginKv: outPluginKv,
    appSettings: outAppSettings,
  });
}

function writeAtomic(filePath, content, isSecret) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: isSecret ? 0o600 : 0o644 });
  if (isSecret) {
    fs.chmodSync(tmp, 0o600);
  }
  fs.renameSync(tmp, filePath);
}

function computeDiff(desired, current) {
  const diffs = [];

  const curLocalMap = new Map((current.plugins.local || []).map((p) => [p.id, p]));
  for (const p of desired.plugins.local || []) {
    const cur = curLocalMap.get(p.id);
    if (!cur) {
      diffs.push(`+ plugin(local) ${p.id} (${p.path}, enabled=${p.enabled})`);
    } else if (cur.path !== p.path || cur.enabled !== p.enabled) {
      diffs.push(`~ plugin(local) ${p.id}: path ${cur.path} -> ${p.path}, enabled ${cur.enabled} -> ${p.enabled}`);
    }
  }

  if (desired.plugins.localExternal) {
    const curExtLocalMap = new Map((current.plugins.localExternal || []).map((p) => [p.id, p]));
    for (const p of desired.plugins.localExternal) {
      const cur = curExtLocalMap.get(p.id);
      if (!cur) {
        diffs.push(`+ plugin(localExternal) ${p.id} (${p.path}, enabled=${p.enabled})`);
      } else if (cur.path !== p.path || cur.enabled !== p.enabled) {
        diffs.push(`~ plugin(localExternal) ${p.id}: path ${cur.path} -> ${p.path}, enabled ${cur.enabled} -> ${p.enabled}`);
      }
    }
  }

  const curExtMap = new Map((current.plugins.external || []).map((p) => [p.id, p]));
  for (const p of desired.plugins.external || []) {
    const cur = curExtMap.get(p.id);
    if (!cur) {
      diffs.push(`+ plugin(external) ${p.id} (${p.source}, enabled=${p.enabled})`);
    } else if (cur.enabled !== p.enabled) {
      diffs.push(`~ plugin(external) ${p.id}: enabled ${cur.enabled} -> ${p.enabled}`);
    }
  }

  const curBuiltin = current.plugins.builtinChoices || {};
  for (const [id, wantEnabled] of Object.entries(desired.plugins.builtinChoices || {})) {
    if (curBuiltin[id] !== wantEnabled) {
      diffs.push(`~ plugin(builtin) ${id}: enabled ${curBuiltin[id]} -> ${wantEnabled}`);
    }
  }

  const curAcp = new Set(current.acpRegistryAgents || []);
  for (const id of desired.acpRegistryAgents || []) {
    if (!curAcp.has(id)) {
      diffs.push(`+ acpRegistryAgent ${id}`);
    }
  }

  const curAutoMap = new Map((current.automations || []).map((a) => [a.name, a]));
  for (const a of desired.automations || []) {
    const cur = curAutoMap.get(a.name);
    if (!cur) {
      diffs.push(`+ automation "${a.name}" (${a.trigger?.cron || a.trigger?.triggerType || "schedule"})`);
    } else if (stableJson(cur) !== stableJson(a)) {
      diffs.push(`~ automation "${a.name}"`);
    }
  }

  for (const [pid, keys] of Object.entries(desired.pluginSettings || {})) {
    const curKeys = (current.pluginSettings || {})[pid] || {};
    for (const [k, v] of Object.entries(keys)) {
      if (stableJson(curKeys[k]) !== stableJson(v)) {
        diffs.push(`~ pluginSettings ${pid}.${k}`);
      }
    }
  }

  for (const [pid, keys] of Object.entries(desired.pluginKv || {})) {
    const curKeys = (current.pluginKv || {})[pid] || {};
    for (const [k, v] of Object.entries(keys)) {
      if (stableJson(curKeys[k]) !== stableJson(v)) {
        diffs.push(`~ pluginKv ${pid}.${k}`);
      }
    }
  }

  const curApp = current.appSettings || {};
  for (const [k, v] of Object.entries(desired.appSettings || {})) {
    if (stableJson(curApp[k]) !== stableJson(v)) {
      diffs.push(`~ appSettings ${k}`);
    }
  }

  for (const cfg of desired.providerConfigs || []) {
    const srcAbs = path.resolve(repoRoot, cfg.source);
    const dstAbs = path.resolve(expandHome(cfg.target));
    if (!fs.existsSync(srcAbs)) continue;
    if (!fs.existsSync(dstAbs)) {
      diffs.push(`+ providerConfig ${cfg.id} (${cfg.target})`);
    } else if (fs.readFileSync(srcAbs, "utf8") !== fs.readFileSync(dstAbs, "utf8")) {
      diffs.push(`~ providerConfig ${cfg.id} (${cfg.target})`);
    }
  }

  return diffs;
}

function ensurePluginBuilt(absDir) {
  const distServer = path.join(absDir, "dist", "server.js");
  const pkgPath = path.join(absDir, "package.json");
  if (!fs.existsSync(pkgPath)) return;

  const hasPnpmLock = fs.existsSync(path.join(absDir, "pnpm-lock.yaml"));
  if (!fs.existsSync(path.join(absDir, "node_modules"))) {
    if (hasPnpmLock) {
      execFileSync(pnpmBin, ["--dir", absDir, "install", "--frozen-lockfile"], { stdio: "inherit" });
    } else {
      execFileSync("npm", ["--prefix", absDir, "install", "--no-audit", "--no-fund"], { stdio: "inherit" });
    }
  }

  const viewerDir = path.join(absDir, "viewer");
  const viewerDist = path.join(absDir, "viewer-dist", "index.html");
  if (fs.existsSync(path.join(viewerDir, "package.json")) && !fs.existsSync(viewerDist)) {
    if (!fs.existsSync(path.join(viewerDir, "node_modules"))) {
      execFileSync("npm", ["--prefix", viewerDir, "install", "--no-audit", "--no-fund"], { stdio: "inherit" });
    }
    execFileSync("npm", ["--prefix", absDir, "run", "build:viewer"], { stdio: "inherit" });
  }

  if (!fs.existsSync(distServer)) {
    execFileSync(bbBin, ["plugin", "build", absDir], { stdio: "inherit" });
  }
}

function runBbExec(args) {
  if (DRY_RUN) {
    console.log(`[dry-run] ${bbBin} ${args.join(" ")}`);
    return;
  }
  execFileSync(bbBin, args, { stdio: "inherit" });
}

if (action === "export") {
  const snapshot = buildSnapshot(mode);
  const content = JSON.stringify(snapshot, null, 2) + "\n";
  writeAtomic(profilePath, content, mode === "local");
  const localCount = (snapshot.plugins.local || []).length;
  const localExtCount = (snapshot.plugins.localExternal || []).length;
  const extCount = (snapshot.plugins.external || []).length;
  const autoCount = (snapshot.automations || []).length;
  console.log(
    `Exported ${mode} profile to ${profilePath} ` +
      `(local=${localCount}${localExtCount ? `, localExternal=${localExtCount}` : ""}, external=${extCount}, ` +
      `builtinChoices=${Object.keys(snapshot.plugins.builtinChoices || {}).length}, ` +
      `automations=${autoCount}, appSettings=${Object.keys(snapshot.appSettings || {}).length})`
  );
  process.exit(0);
}

if (!fs.existsSync(profilePath)) {
  console.error(`Profile not found: ${profilePath}`);
  process.exit(11);
}

const desired = JSON.parse(fs.readFileSync(profilePath, "utf8"));
if (!desired || desired.schemaVersion !== 1) {
  console.error(`Unsupported profile schemaVersion in ${profilePath}`);
  process.exit(11);
}

const effectiveMode = desired.mode === "local" ? "local" : "public";
const current = buildSnapshot(effectiveMode);

if (action === "diff") {
  const diffs = computeDiff(desired, current);
  if (diffs.length === 0) {
    console.log(`Profile is in sync with live BB (${profilePath}).`);
    process.exit(0);
  }
  console.log(`Found ${diffs.length} difference(s) against ${profilePath}:`);
  for (const line of diffs) {
    console.log(`  ${line}`);
  }
  process.exit(EXIT_CODE_ON_DIFF ? 1 : 0);
}

if (action === "apply") {
  const livePlugins = readLivePlugins();
  const liveById = new Map(livePlugins.map((p) => [p.id, p]));
  const hasPatchStamp = fs.existsSync(stampFile);

  if (!SKIP_PLUGINS) {
    const localEntries = [
      ...(desired.plugins?.local || []).map((p) => ({
        id: p.id,
        absPath: path.resolve(repoRoot, p.path),
        enabled: p.enabled !== false,
      })),
      ...(desired.plugins?.localExternal || []).map((p) => ({
        id: p.id,
        absPath: path.resolve(p.path),
        enabled: p.enabled !== false,
      })),
    ];

    for (const entry of localEntries) {
      if (!fs.existsSync(entry.absPath)) {
        console.warn(`[warn] Skipping missing local plugin directory: ${entry.absPath}`);
        continue;
      }
      if (entry.id === "auto-reviewer" && !hasPatchStamp) {
        console.warn(
          `[warn] Skipping auto-reviewer: patched BB runtime stamp not found at ${stampFile}. Run bb-nightly-sync.sh first.`
        );
        continue;
      }
      const existing = liveById.get(entry.id);
      const wantSource = `path:${entry.absPath}`;
      if (!existing || existing.source !== wantSource) {
        console.log(`[apply] Installing local plugin ${entry.id} from ${entry.absPath}`);
        if (!DRY_RUN) {
          ensurePluginBuilt(entry.absPath);
        }
        runBbExec(["plugin", "install", entry.absPath, "--yes"]);
      }
      const curEnabled = existing ? Boolean(existing.enabled) : true;
      if (curEnabled !== entry.enabled) {
        runBbExec(["plugin", entry.enabled ? "enable" : "disable", entry.id]);
      }
    }

    for (const ext of desired.plugins?.external || []) {
      const existing = liveById.get(ext.id);
      if (!existing) {
        console.log(`[apply] Installing external plugin ${ext.id} from ${ext.source}`);
        runBbExec(["plugin", "install", ext.source, "--yes"]);
      }
      const wantEnabled = ext.enabled !== false;
      const curEnabled = existing ? Boolean(existing.enabled) : true;
      if (curEnabled !== wantEnabled) {
        runBbExec(["plugin", wantEnabled ? "enable" : "disable", ext.id]);
      }
    }

    for (const [id, wantEnabled] of Object.entries(desired.plugins?.builtinChoices || {})) {
      const existing = liveById.get(id);
      if (!existing) continue;
      if (Boolean(existing.enabled) !== Boolean(wantEnabled)) {
        console.log(`[apply] Setting builtin plugin ${id} enabled=${wantEnabled}`);
        runBbExec(["plugin", wantEnabled ? "enable" : "disable", id]);
      }
    }
  }

  if (!SKIP_ACP) {
    const addedAcp = new Set(readLiveAcpAddedAgents());
    for (const agentId of desired.acpRegistryAgents || []) {
      if (!addedAcp.has(agentId)) {
        console.log(`[apply] Adding ACP registry agent ${agentId}`);
        runBbExec(["acp", "add", agentId, "--json"]);
      }
    }
  }

  if (!SKIP_SETTINGS) {
    const now = Date.now();
    const sqlStatements = [];
    const reloadPlugins = new Set();
    let appSettingsChanged = false;

    for (const [pid, keys] of Object.entries(desired.pluginSettings || {})) {
      const curKeys = (current.pluginSettings || {})[pid] || {};
      for (const [k, v] of Object.entries(keys)) {
        if (stableJson(curKeys[k]) === stableJson(v)) continue;
        const encoded = JSON.stringify(v);
        if (DRY_RUN) {
          console.log(`[dry-run] plugin_settings ${pid}.${k} = ${encoded}`);
          continue;
        }
        let appliedViaCli = false;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          try {
            execFileSync(bbBin, ["plugin", "config", pid, "set", k, String(v)], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            appliedViaCli = true;
          } catch {
            appliedViaCli = false;
          }
        }
        if (!appliedViaCli) {
          sqlStatements.push(
            `INSERT INTO plugin_settings (plugin_id, key, value, updated_at) VALUES (${toSqlHexText(pid)}, ${toSqlHexText(k)}, ${toSqlHexText(encoded)}, ${now}) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`
          );
          reloadPlugins.add(pid);
        }
        console.log(`[apply] Updated pluginSettings ${pid}.${k}`);
      }
    }

    for (const [pid, keys] of Object.entries(desired.pluginKv || {})) {
      const curKeys = (current.pluginKv || {})[pid] || {};
      for (const [k, v] of Object.entries(keys)) {
        if (stableJson(curKeys[k]) === stableJson(v)) continue;
        const encoded = JSON.stringify(v);
        if (DRY_RUN) {
          console.log(`[dry-run] plugin_kv ${pid}.${k}`);
          continue;
        }
        sqlStatements.push(
          `INSERT INTO plugin_kv (plugin_id, key, value, updated_at) VALUES (${toSqlHexText(pid)}, ${toSqlHexText(k)}, ${toSqlHexText(encoded)}, ${now}) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`
        );
        reloadPlugins.add(pid);
        console.log(`[apply] Updated pluginKv ${pid}.${k}`);
      }
    }

    const curApp = current.appSettings || {};
    for (const [k, v] of Object.entries(desired.appSettings || {})) {
      if (stableJson(curApp[k]) === stableJson(v)) continue;
      const encoded = JSON.stringify(v);
      if (DRY_RUN) {
        console.log(`[dry-run] app_settings_values ${k} = ${encoded}`);
        continue;
      }
      sqlStatements.push(
        `INSERT INTO app_settings_values (key, value, updated_at) VALUES (${toSqlHexText(k)}, ${toSqlHexText(encoded)}, ${now}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`
      );
      appSettingsChanged = true;
      console.log(`[apply] Updated appSettings ${k}`);
    }

    if (!DRY_RUN && sqlStatements.length > 0) {
      execSqliteTransaction(sqlStatements);
      for (const pid of reloadPlugins) {
        try {
          execFileSync(bbBin, ["plugin", "reload", pid], { stdio: "ignore" });
        } catch {}
      }
      if (appSettingsChanged) {
        try {
          execFileSync(bbBin, ["settings", "reload"], { stdio: "ignore" });
        } catch {}
        console.log("[info] appSettings updated; restart BB if UI preferences do not refresh immediately.");
      }
    }
  }

  if (!SKIP_AUTOMATIONS && Array.isArray(desired.automations) && desired.automations.length > 0) {
    const liveAutomations = readLiveAutomations();
    const curNormByName = new Map((current.automations || []).map((a) => [a.name, a]));
    const hostTz = resolveHostTimezone();

    for (const auto of desired.automations) {
      const targetProjectId = resolveProjectIdForScope(auto.projectScope || "personal", auto.projectId);
      const vars = {
        REPO_ROOT: path.resolve(repoRoot),
        BB_SOURCE_REPO: path.resolve(bbSourceRepo),
        STATE_ROOT: path.resolve(stateRoot),
        AUTO_REVIEWER_PLUGIN_DIR: path.resolve(autoReviewerPluginDir),
        PROJECT_ID: targetProjectId,
        TIMEZONE: hostTz,
      };

      const existing = liveAutomations.find(
        (x) => x.name === auto.name && (effectiveMode === "public" || x.projectId === targetProjectId)
      );
      const curNorm = curNormByName.get(auto.name);

      if (existing && curNorm && stableJson(curNorm) === stableJson(auto)) {
        continue;
      }

      const trig = auto.trigger || {};
      const execCfg = auto.execution || {};
      const tz = renderAutomationTemplate(trig.timezone || "{{TIMEZONE}}", vars);
      const args = existing
        ? ["automation", "update", existing.id, "--project", existing.projectId]
        : ["automation", "create", "--project", targetProjectId, "--name", auto.name];

      if (trig.triggerType === "schedule" && trig.cron) {
        args.push("--cron", trig.cron, "--timezone", tz);
      } else if (trig.at) {
        args.push("--at", trig.at);
      }

      if (execCfg.mode === "script" && execCfg.script) {
        args.push("--script", execCfg.script);
        if (execCfg.interpreter) args.push("--interpreter", execCfg.interpreter);
        if (execCfg.timeoutMs) args.push("--timeout", String(execCfg.timeoutMs));
        if (execCfg.workingDirectory) args.push("--working-directory", execCfg.workingDirectory);
      } else if (execCfg.prompt) {
        args.push("--prompt", renderAutomationTemplate(execCfg.prompt, vars));
        if (execCfg.providerId) args.push("--provider", execCfg.providerId);
        if (execCfg.model) args.push("--model", execCfg.model);
        if (execCfg.reasoningLevel) args.push("--reasoning", execCfg.reasoningLevel);
        if (execCfg.serviceTier) args.push("--service-tier", execCfg.serviceTier);
        if (execCfg.permissionMode) args.push("--permission-mode", execCfg.permissionMode);
      }

      if (!existing && auto.enabled === false) {
        args.push("--disabled");
      }
      args.push("--json");

      if (DRY_RUN) {
        console.log(
          `[dry-run] ${existing ? "update" : "create"} automation "${auto.name}" in project=${existing ? existing.projectId : targetProjectId} (cron=${trig.cron || ""}, tz=${tz})`
        );
      } else {
        console.log(`[apply] ${existing ? "Updating" : "Creating"} automation "${auto.name}" in project ${existing ? existing.projectId : targetProjectId}`);
        execFileSync(bbBin, args, { stdio: "inherit" });
        if (existing && Boolean(existing.enabled) !== Boolean(auto.enabled)) {
          execFileSync(
            bbBin,
            ["automation", auto.enabled ? "resume" : "pause", existing.id, "--project", existing.projectId, "--json"],
            { stdio: "inherit" }
          );
        }
      }
    }
  }

  if (!SKIP_PROVIDER_CONFIGS && Array.isArray(desired.providerConfigs) && desired.providerConfigs.length > 0) {
    for (const cfg of desired.providerConfigs) {
      const srcAbs = path.resolve(repoRoot, cfg.source);
      const dstAbs = path.resolve(expandHome(cfg.target));
      if (!fs.existsSync(srcAbs)) {
        console.warn(`[warn] Skipping missing provider config source: ${srcAbs}`);
        continue;
      }
      const srcContent = fs.readFileSync(srcAbs, "utf8");
      const dstExists = fs.existsSync(dstAbs);
      if (dstExists && fs.readFileSync(dstAbs, "utf8") === srcContent) {
        continue;
      }
      if (DRY_RUN) {
        console.log(`[dry-run] ${dstExists ? "update" : "install"} providerConfig ${cfg.id} -> ${dstAbs}`);
      } else {
        writeAtomic(dstAbs, srcContent, false);
        console.log(`[apply] ${dstExists ? "Updated" : "Installed"} providerConfig ${cfg.id} -> ${dstAbs}`);
      }
    }
  }

  console.log(DRY_RUN ? "Dry-run complete." : "Profile apply complete.");
}
NODE_SCRIPT
