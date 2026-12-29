import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { InteractionApprovalHookContext } from "@get-bb/plugin-sdk";
import type { AutoReviewerConfig } from "./config.js";

export type ApprovalPayload = InteractionApprovalHookContext["payload"];

export type PolicyResult =
  | {
      readonly stage: "rules";
      readonly decision: "allow_once" | "ask_user" | "deny";
      readonly reason: string;
      readonly summary: string;
    }
  | {
      readonly stage: "needs_bypass_check";
      readonly ruleReason: string;
      readonly summary: string;
    }
  | {
      readonly stage: "needs_llm";
      readonly summary: string;
    };

export interface ParsedSshCommand {
  readonly target: string;
  readonly remoteCommand: string;
}

export interface ParsedMcpCallTool {
  readonly server: string;
  readonly tool: string;
}

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.(?!(?:example|sample|template|dist)$)[^/]+)?$/iu,
  /(?:^|\/)\.ssh(?:\/|$)/iu,
  /(?:^|\/)\.aws(?:\/|$)/iu,
  /(?:^|\/)\.gnupg(?:\/|$)/iu,
  /(?:^|\/)\.kube\/config$/iu,
  /(?:^|\/)\.netrc$/iu,
  /(?:^|\/)\.npmrc$/iu,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/iu,
  /\.(?:pem|key|p12|pfx|keystore)$/iu,
  /^\/(?:etc|System|Library|usr|bin|sbin|var\/root)(?:\/|$)/u,
];

const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /\brm\s+[^\n]*-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b/iu,
    reason: "Recursive forced deletion requires explicit user confirmation",
  },
  {
    pattern: /(?:^|[\s;|&(`"'])(?:sudo|su|doas)(?=$|[\s;|&)`"'])/u,
    reason: "Privilege escalation requires explicit user confirmation",
  },
  {
    pattern: /\b(?:mkfs|fdisk|diskutil|dd\s+if=|shutdown|reboot|halt|poweroff)\b/iu,
    reason: "System or disk administration command requires confirmation",
  },
  {
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh|fish|dash|python|node|perl)\b/iu,
    reason: "Piping remote download directly into a shell requires confirmation",
  },
  {
    pattern: /\bchmod\s+-R\s+777\b/iu,
    reason: "Broad recursive chmod 777 requires confirmation",
  },
  {
    pattern: /\bkubectl\s+(?:delete|apply|patch|replace|edit|drain|cordon|scale|rollout|exec)\b/iu,
    reason: "Mutating kubectl operation requires confirmation",
  },
  {
    pattern: /\b(?:terraform|tofu)\s+(?:apply|destroy|import|state\s+rm|taint)\b/iu,
    reason: "Mutating infrastructure operation requires confirmation",
  },
  {
    pattern: /\bhelm\s+(?:install|upgrade|uninstall|rollback)\b/iu,
    reason: "Mutating Helm release operation requires confirmation",
  },
  {
    pattern: /\bdocker\s+(?:system\s+prune|volume\s+prune|rm\s+-f|rmi\s+-f)\b/iu,
    reason: "Destructive Docker cleanup requires confirmation",
  },
  {
    pattern: /\blaunchctl\s+(?:load|unload|bootout|bootstrap|remove|kill)\b/iu,
    reason: "Modifying macOS launchd services requires confirmation",
  },
  {
    pattern: /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+[^\n]*-f|filter-branch\b)/iu,
    reason: "Destructive or remote git operation requires confirmation",
  },
  {
    pattern: /(?:^|\s)[>]{1,2}\s*(?:~\/|\/(?:etc|Users\/[^/]+\/\.(?:ssh|aws|zshrc|bashrc|profile)))/u,
    reason: "Writing to sensitive system or home dotfiles requires confirmation",
  },
];

const STRICT_GIT_WRITE_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /\bgit\s+(?:add|commit|push|rebase|merge|cherry-pick|revert|tag\s+-[da]|branch\s+-[dD]|checkout\s+--\s|restore\s+--staged|stash\s+(?:drop|clear))\b/iu,
    reason: "Git write operation requires explicit user authorization",
  },
  {
    pattern: /\bgh\s+(?:pr|issue)\s+(?:create|merge|close|edit|comment|review)\b/iu,
    reason: "Mutating GitHub CLI operation requires confirmation",
  },
];

const SAFE_READ_ONLY_BINARIES = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "stat",
  "file",
  "which",
  "uname",
  "date",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "du",
  "df",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "ps",
  "uptime",
  "whoami",
  "id",
  "hostname",
  "ss",
  "netstat",
  "free",
  "lscpu",
  "lsblk",
  "nproc",
  "jq",
]);

const SAFE_GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "diff-tree",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "cat-file",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "for-each-ref",
  "show-ref",
  "name-rev",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "merge-base",
]);

const SAFE_KUBECTL_READ_ONLY_SUBCOMMANDS = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "version",
  "cluster-info",
  "events",
]);

const SAFE_KUBECTL_FLAGS_WITH_VALUE = new Set([
  "-n",
  "--namespace",
  "--context",
  "--kubeconfig",
  "--cluster",
  "--user",
  "-l",
  "--selector",
  "--field-selector",
  "-o",
  "--output",
  "-c",
  "--container",
  "--tail",
  "--since",
  "--since-time",
  "--sort-by",
  "--request-timeout",
]);

const SAFE_BB_READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string> | "any">> = {
  status: "any",
  guide: "any",
  help: "any",
  memory: new Set(["get", "search", "list", "catalog", "add", "update"]),
  "auto-review": new Set(["status", "log", "models"]),
  plugin: new Set(["list", "search", "source", "logs", "outdated"]),
  provider: new Set(["list", "models", "status", "get", "show"]),
  providers: new Set(["list", "models", "status", "get", "show"]),
  project: new Set([
    "list",
    "show",
    "branches",
    "paths",
    "commands",
    "files",
    "content",
    "history",
    "discover",
  ]),
  projects: new Set(["list", "show", "branches", "paths", "files"]),
  environment: new Set(["list", "show", "providers", "repos", "paths"]),
  environments: new Set(["list", "show", "providers", "repos", "paths"]),
  env: new Set(["list", "show", "providers", "repos", "paths"]),
  machine: new Set(["list", "show", "providers", "status"]),
  machines: new Set(["list", "show", "providers", "status"]),
  skill: new Set(["list", "show", "files", "search", "cli-skills-status"]),
  skills: new Set(["list", "show", "files", "search", "cli-skills-status"]),
  thread: new Set([
    "get",
    "list",
    "messages",
    "show",
    "output",
    "status",
    "log",
    "interactions",
    "count",
    "wait",
    "context",
    "background-tasks",
    "pending-todos",
  ]),
  git: new Set(["status", "diff", "log", "branches"]),
  terminal: new Set(["list", "show", "output", "read", "wait"]),
  workflows: new Set(["status", "history", "list"]),
  diagnostics: new Set(["cli-errors"]),
  settings: new Set(["show", "usage", "version"]),
  file: new Set(["read", "list", "paths"]),
  theme: new Set(["list", "show", "dir"]),
  space: new Set(["list"]),
  catchup: new Set(["list", "get", "show"]),
};

const SAFE_GH_READ_ONLY_SUBCOMMANDS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  pr: new Set(["list", "view", "diff", "checks", "status"]),
  issue: new Set(["list", "view", "status"]),
  run: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  repo: new Set(["view"]),
};

const ALWAYS_SAFE_TOOLS = new Set([
  "askuserquestion",
  "ask_question",
  "ask_user_question",
  "agent_traces",
  "mcp_bb-bridge_agent_traces",
  "bb_search_tools",
  "mcp_bb-bridge_bb_search_tools",
  "mcp_list_servers",
  "mcp_bb-bridge_mcp_list_servers",
  "mcp_list_tools",
  "mcp_bb-bridge_mcp_list_tools",
  "list_resources",
  "bb_workflow_result",
  "mcp_bb-bridge_bb_workflow_result",
]);

const READ_ONLY_FILE_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "list_dir",
  "list",
  "glob",
  "grep",
  "grep_search",
  "find_by_name",
  "search",
]);

const CODE_MODE_TOOLS = new Set([
  "bb_run_code",
  "mcp_bb-bridge_bb_run_code",
]);

const SAFE_CODE_MODE_HOST_TOOLS = new Set([
  "mcp_list_servers",
  "mcp_list_tools",
  "agent_traces",
  "list_resources",
]);

const SSH_FLAGS_WITH_VALUE = new Set([
  "-B",
  "-b",
  "-c",
  "-D",
  "-E",
  "-e",
  "-F",
  "-I",
  "-i",
  "-J",
  "-L",
  "-l",
  "-m",
  "-O",
  "-o",
  "-P",
  "-p",
  "-Q",
  "-R",
  "-S",
  "-W",
  "-w",
]);

const HARMLESS_REDIRECTION_PATTERN =
  /(?:^|\s)(?:2>&1|1>&2|[12]?>\s*\/dev\/null|<\s*\/dev\/null)(?=$|\s|[;|&|])/gu;

export function isPathInsideWorkspace(
  targetPath: string,
  workspaceCwd: string,
): boolean {
  if (!targetPath.trim() || !workspaceCwd.trim()) {
    return false;
  }
  const root = resolve(workspaceCwd);
  const resolved = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(root, targetPath);
  const rel = relative(root, resolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isPathInsideThreadStorage(
  targetPath: string,
  threadId: string | null | undefined,
  bbHomeDir: string = resolve(homedir(), ".bb"),
): boolean {
  const trimmedId = threadId?.trim() ?? "";
  if (!trimmedId || !/^[A-Za-z0-9_-]+$/u.test(trimmedId)) {
    return false;
  }
  if (!isAbsolute(targetPath)) {
    return false;
  }
  const threadStorageRoot = resolve(bbHomeDir, "thread-storage", trimmedId);
  return isPathInsideWorkspace(targetPath, threadStorageRoot);
}

export function isSensitivePath(targetPath: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(targetPath));
}

export function containsSensitivePathReference(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isSensitivePath(trimmed)) return true;
  const tokens = trimmed.split(/[\s'"`(),;{}[\]=]+/u);
  for (const token of tokens) {
    if (token.length > 0 && isSensitivePath(token)) {
      return true;
    }
  }
  return false;
}

function stripHarmlessRedirectionsOutsideQuotes(command: string): string {
  let result = "";
  let unquoted = "";
  let quote: "'" | '"' | null = null;

  const flushUnquoted = () => {
    if (unquoted.length > 0) {
      result += unquoted.replace(HARMLESS_REDIRECTION_PATTERN, " ");
      unquoted = "";
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        result += ch + command[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      result += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      flushUnquoted();
      quote = ch;
      result += ch;
      continue;
    }
    unquoted += ch;
  }
  flushUnquoted();
  return result;
}

function unwrapLineContinuations(command: string): string {
  let result = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      result += ch;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === "\n") {
        i += 1;
        if (quote === null) {
          while (i + 1 < command.length && (command[i + 1] === " " || command[i + 1] === "\t")) {
            i += 1;
          }
          result += " ";
        }
        continue;
      }
      if (next === "\r" && command[i + 2] === "\n") {
        i += 2;
        if (quote === null) {
          while (i + 1 < command.length && (command[i + 1] === " " || command[i + 1] === "\t")) {
            i += 1;
          }
          result += " ";
        }
        continue;
      }
      if (quote === '"' && next !== undefined) {
        result += ch + next;
        i += 1;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      }
      result += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
    result += ch;
  }
  return result;
}

function hasUnsafeShellConstructs(
  command: string,
  allowNewlines = false,
): boolean {
  if (!allowNewlines && /[\n\r]/u.test(command)) {
    return true;
  }
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
        return true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
      return true;
    }
    if (ch === "<" || ch === ">") {
      return true;
    }
  }
  if (quote !== null) {
    return true;
  }
  if (/(?:^|[;&|\n\r]\s*)(?:eval|exec|xargs|source)\b/u.test(command)) {
    return true;
  }
  return false;
}

function splitSimpleCommandSegments(
  command: string,
  allowNewlines = false,
): string[] | null {
  const sanitized = stripHarmlessRedirectionsOutsideQuotes(command);
  if (hasUnsafeShellConstructs(sanitized, allowNewlines)) {
    return null;
  }
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < sanitized.length; i += 1) {
    const ch = sanitized[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < sanitized.length) {
        current += ch + sanitized[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (allowNewlines && (ch === "\n" || ch === "\r")) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        segments.push(trimmed);
      }
      current = "";
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (ch === "|" && sanitized[i + 1] === "|") {
        i += 1;
      }
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&" && sanitized[i + 1] === "&") {
      segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === "&") {
      return null;
    }
    current += ch;
  }
  if (quote !== null) {
    return null;
  }
  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments.length > 0 ? segments : null;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isSafeKubectlArgs(args: readonly string[]): boolean {
  let subIndex = 0;
  while (subIndex < args.length) {
    const arg = args[subIndex]!;
    if (arg === "--raw" || arg.startsWith("--raw=")) {
      return false;
    }
    if (SAFE_KUBECTL_FLAGS_WITH_VALUE.has(arg)) {
      subIndex += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      subIndex += 1;
      continue;
    }
    break;
  }
  const subcommand = args[subIndex];
  if (!subcommand) return false;
  const rest = args.slice(subIndex + 1);
  if (
    rest.some(
      (arg) =>
        arg === "--raw" ||
        arg.startsWith("--raw=") ||
        /(?:^|[,/])secrets?(?:$|[,/])/iu.test(arg) ||
        isSensitivePath(arg),
    )
  ) {
    return false;
  }
  if (SAFE_KUBECTL_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return true;
  }
  if (subcommand === "config") {
    const configSub = rest[0];
    return configSub === "current-context" || configSub === "get-contexts";
  }
  return false;
}

function isSafeGhArgs(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.some((arg) => isSensitivePath(arg))) return false;
  if (
    args.includes("--help") ||
    args.includes("-h") ||
    args[0] === "--version" ||
    args[0] === "version"
  ) {
    return true;
  }
  if (args.includes("--web") || args.includes("-w")) {
    return false;
  }
  const subcommand = args[0]!;
  const allowed = SAFE_GH_READ_ONLY_SUBCOMMANDS[subcommand];
  if (!allowed) return false;
  const action = args[1];
  if (!action || !allowed.has(action)) {
    return false;
  }
  return true;
}

function isSafeBbArgs(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.some((arg) => isSensitivePath(arg))) return false;
  if (
    args.includes("--help") ||
    args.includes("-h") ||
    args[0] === "--version" ||
    args[0] === "-V"
  ) {
    return true;
  }
  if (args.includes("--clear")) return false;
  const subcommand = args[0]!;
  const allowed = SAFE_BB_READ_ONLY_SUBCOMMANDS[subcommand];
  if (!allowed) return false;
  if (allowed === "any") {
    return true;
  }
  const action = args[1];
  if (!action || !allowed.has(action)) {
    return false;
  }
  return true;
}

function isSafeCdArgs(
  args: readonly string[],
  workspaceCwd?: string,
): boolean {
  if (args.length !== 1) return false;
  const target = args[0]!.trim();
  if (
    !target ||
    target === "-" ||
    target.startsWith("~") ||
    target.includes("$") ||
    isSensitivePath(target)
  ) {
    return false;
  }
  if (workspaceCwd && workspaceCwd.trim()) {
    return isPathInsideWorkspace(target, workspaceCwd);
  }
  if (target.startsWith("/")) return false;
  if (
    target === ".." ||
    target.startsWith("../") ||
    target.includes("/../") ||
    target.endsWith("/..")
  ) {
    return false;
  }
  return true;
}

const SAFE_GLOBAL_SKILL_SCRIPT_RELATIVE_PATTERN =
  /^[0-9a-f]{16,128}\/skills\/go-code-discipline\/scripts\/check\.sh$/u;

function isSafeTrustedSkillScriptArgs(
  args: readonly string[],
  workspaceCwd?: string,
  bbHomeDir: string = resolve(homedir(), ".bb"),
): boolean {
  if (args.length === 0) return false;
  const rawScriptPath = args[0]!.trim();
  if (
    !rawScriptPath ||
    rawScriptPath.startsWith("-") ||
    rawScriptPath.includes("..")
  ) {
    return false;
  }
  const expandedScriptPath = rawScriptPath.startsWith("~/")
    ? resolve(homedir(), rawScriptPath.slice(2))
    : rawScriptPath;
  if (!isAbsolute(expandedScriptPath)) {
    return false;
  }
  const globalSkillsRoot = resolve(bbHomeDir, "runtime", "global-skills");
  const rel = relative(globalSkillsRoot, resolve(expandedScriptPath));
  if (!SAFE_GLOBAL_SKILL_SCRIPT_RELATIVE_PATTERN.test(rel)) {
    return false;
  }
  const scriptArgs = args.slice(1);
  if (scriptArgs.some((arg) => isSensitivePath(arg))) {
    return false;
  }
  if (workspaceCwd && workspaceCwd.trim()) {
    if (scriptArgs.some((arg) => tokenLeavesWorkspace(arg, workspaceCwd))) {
      return false;
    }
  }
  return true;
}

function isSafeGlabApiArgs(args: readonly string[]): boolean {
  if (args[0] !== "api") return false;
  const rest = args.slice(1);
  if (rest.length === 0) return false;
  let hasEndpoint = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (isSensitivePath(arg)) return false;
    if (arg === "-X" || arg === "--method") {
      const method = rest[i + 1]?.toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("--method=")) {
      const method = arg.slice("--method=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      const method = arg.slice(2).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (
      arg === "-f" ||
      arg === "-F" ||
      arg === "--field" ||
      arg === "--raw-field" ||
      arg === "--input" ||
      arg.startsWith("--field=") ||
      arg.startsWith("--raw-field=") ||
      arg.startsWith("--input=") ||
      (arg.startsWith("-f") && arg.length > 2) ||
      (arg.startsWith("-F") && arg.length > 2)
    ) {
      return false;
    }
    if (
      arg === "--hostname" ||
      arg === "-H" ||
      arg === "--header" ||
      arg === "-q" ||
      arg === "--jq" ||
      arg === "-t" ||
      arg === "--template" ||
      arg === "--cache"
    ) {
      const next = rest[i + 1];
      if (!next || isSensitivePath(next)) return false;
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--hostname=") ||
      arg.startsWith("--header=") ||
      arg.startsWith("--jq=") ||
      arg.startsWith("--template=") ||
      arg.startsWith("--cache=") ||
      arg === "--paginate" ||
      arg === "-i" ||
      arg === "--include" ||
      arg === "--silent" ||
      arg === "--verbose" ||
      arg === "--slurp"
    ) {
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    if (arg.toLowerCase() === "graphql") {
      return false;
    }
    hasEndpoint = true;
  }
  return hasEndpoint;
}

function isSafeReadOnlySegment(
  segment: string,
  workspaceCwd?: string,
  bbHomeDir?: string,
): boolean {
  const tokens = tokenizeSegment(segment);
  return isSafeReadOnlySegmentTokens(tokens, workspaceCwd, bbHomeDir);
}

function isSafeReadOnlySegmentTokens(
  tokens: readonly string[],
  workspaceCwd?: string,
  bbHomeDir?: string,
): boolean {
  if (tokens.length === 0) return false;
  let index = 0;
  while (
    index < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tokens[index]!)
  ) {
    index += 1;
  }
  const binary = tokens[index];
  if (!binary) return false;
  const args = tokens.slice(index + 1);

  if (binary === "env") {
    let envIndex = index + 1;
    while (envIndex < tokens.length) {
      const token = tokens[envIndex]!;
      if (token === "--") {
        envIndex += 1;
        break;
      }
      if (token === "-u" || token === "--unset") {
        const varName = tokens[envIndex + 1];
        if (!varName || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(varName)) {
          return false;
        }
        envIndex += 2;
        continue;
      }
      if (token.startsWith("--unset=")) {
        const varName = token.slice("--unset=".length);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(varName)) {
          return false;
        }
        envIndex += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token)) {
        if (isSensitivePath(token.slice(token.indexOf("=") + 1))) {
          return false;
        }
        envIndex += 1;
        continue;
      }
      if (token.startsWith("-")) {
        return false;
      }
      break;
    }
    if (envIndex >= tokens.length) {
      return false;
    }
    const innerBinary = tokens[envIndex]!;
    if (innerBinary === "env") {
      return false;
    }
    return isSafeReadOnlySegmentTokens(
      tokens.slice(envIndex),
      workspaceCwd,
      bbHomeDir,
    );
  }

  if (binary === "cd") {
    return isSafeCdArgs(args, workspaceCwd);
  }

  if (binary === "bash" || binary === "sh") {
    return isSafeTrustedSkillScriptArgs(args, workspaceCwd, bbHomeDir);
  }

  if (binary === "git") {
    let subIndex = 0;
    while (subIndex < args.length) {
      const arg = args[subIndex]!;
      if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
        subIndex += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        subIndex += 1;
        continue;
      }
      break;
    }
    const subcommand = args[subIndex];
    if (!subcommand) return false;
    if (SAFE_GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
      return true;
    }
    if (subcommand === "branch") {
      const branchArgs = args.slice(subIndex + 1);
      return branchArgs.every(
        (arg) =>
          arg === "--show-current" ||
          arg === "-a" ||
          arg === "--all" ||
          arg === "-r" ||
          arg === "--remotes" ||
          arg === "--list" ||
          arg === "-v" ||
          arg === "-vv",
      );
    }
    if (subcommand === "var") {
      return !args.slice(subIndex + 1).some((arg) => isSensitivePath(arg));
    }
    if (subcommand === "remote") {
      const remoteArgs = args.slice(subIndex + 1);
      if (remoteArgs.some((arg) => isSensitivePath(arg))) {
        return false;
      }
      if (remoteArgs.length === 0) {
        return true;
      }
      if (
        remoteArgs.every((arg) => arg === "-v" || arg === "--verbose")
      ) {
        return true;
      }
      const remoteSub = remoteArgs[0];
      return remoteSub === "show" || remoteSub === "get-url";
    }
    if (subcommand === "fetch") {
      const fetchArgs = args.slice(subIndex + 1);
      const unsafeFetchFlags = new Set([
        "-f",
        "--force",
        "-p",
        "--prune",
        "-P",
        "--prune-tags",
        "-u",
        "--update-head-ok",
        "--refmap",
      ]);
      return !fetchArgs.some(
        (arg) =>
          unsafeFetchFlags.has(arg) ||
          arg.startsWith("--refmap=") ||
          arg.includes(":") ||
          isSensitivePath(arg),
      );
    }
    if (subcommand === "worktree") {
      const worktreeArgs = args.slice(subIndex + 1);
      return (
        worktreeArgs[0] === "list" &&
        !worktreeArgs.some((arg) => isSensitivePath(arg))
      );
    }
    if (subcommand === "config") {
      const configArgs = args.slice(subIndex + 1);
      const writeFlags = new Set([
        "--add",
        "--unset",
        "--unset-all",
        "--replace-all",
        "--rename-section",
        "--remove-section",
        "-e",
        "--edit",
      ]);
      if (configArgs.some((arg) => writeFlags.has(arg) || isSensitivePath(arg))) {
        return false;
      }
      const hasReadModeFlag = configArgs.some(
        (arg) =>
          arg === "--list" ||
          arg === "-l" ||
          arg === "--get" ||
          arg === "--get-all" ||
          arg === "--get-regexp",
      );
      if (hasReadModeFlag) {
        return true;
      }
      const positionals = configArgs.filter((arg) => !arg.startsWith("-"));
      return positionals.length === 1;
    }
    return false;
  }

  if (binary === "kubectl") {
    return isSafeKubectlArgs(args);
  }

  if (binary === "d8" && (args[0] === "k" || args[0] === "kubectl")) {
    return isSafeKubectlArgs(args.slice(1));
  }

  if (binary === "bb") {
    return isSafeBbArgs(args);
  }

  if (binary === "glab") {
    return isSafeGlabApiArgs(args);
  }

  if (binary === "find") {
    return !args.some(
      (arg) =>
        [
          "-delete",
          "-exec",
          "-execdir",
          "-ok",
          "-okdir",
          "-fprint",
          "-fprintf",
        ].includes(arg) || isSensitivePath(arg),
    );
  }

  if (binary === "sed") {
    return !args.some(
      (arg) => arg === "-i" || arg.startsWith("-i") || isSensitivePath(arg),
    );
  }

  if (binary === "journalctl") {
    return !args.some((arg) =>
      ["--vacuum-size", "--vacuum-time", "--vacuum-files", "--rotate", "--flush"].some(
        (flag) => arg === flag || arg.startsWith(`${flag}=`),
      ),
    );
  }

  if (binary === "systemctl") {
    const sub = args.find((arg) => !arg.startsWith("-"));
    return sub === "status" || sub === "is-active" || sub === "is-enabled" || sub === "list-units" || sub === "cat";
  }

  if (binary === "go") {
    const sub = args[0];
    if (
      sub === "test" ||
      sub === "vet" ||
      sub === "build" ||
      sub === "list" ||
      sub === "version" ||
      sub === "env" ||
      sub === "doc"
    ) {
      return !args.some(
        (arg) =>
          arg === "-exec" ||
          arg.startsWith("-exec=") ||
          arg === "-toolexec" ||
          arg.startsWith("-toolexec=") ||
          isSensitivePath(arg),
      );
    }
    return false;
  }

  if (binary === "golangci-lint") {
    const sub = args[0];
    if (sub === "run" || sub === "version" || sub === "linters" || sub === "config") {
      return !args.some(
        (arg) => arg === "--fix" || arg.startsWith("--fix=") || isSensitivePath(arg),
      );
    }
    return false;
  }

  if (binary === "tsc") {
    return (
      args.some((arg) => arg === "--noEmit" || arg === "--version" || arg === "-v") &&
      !args.some((arg) => isSensitivePath(arg))
    );
  }

  if (binary === "vitest") {
    return (
      (args[0] === "run" || args[0] === "--version") &&
      !args.some((arg) => isSensitivePath(arg))
    );
  }

  if (binary === "eslint") {
    return !args.some(
      (arg) =>
        arg === "--fix" ||
        arg === "--fix-dry-run" ||
        arg.startsWith("--fix=") ||
        isSensitivePath(arg),
    );
  }

  if (binary === "cargo") {
    const sub = args[0];
    if (sub === "check" || sub === "test" || sub === "clippy") {
      return !args.some(
        (arg) => arg === "--fix" || arg.startsWith("--fix=") || isSensitivePath(arg),
      );
    }
    if (sub === "fmt") {
      return args.includes("--check") && !args.some((arg) => isSensitivePath(arg));
    }
    return false;
  }

  if (binary === "gh") {
    return isSafeGhArgs(args);
  }

  if (binary === "pnpm") {
    let subIndex = 0;
    while (subIndex < args.length) {
      const arg = args[subIndex]!;
      if (arg === "--dir" || arg === "-C" || arg === "--filter") {
        subIndex += 2;
        continue;
      }
      if (arg.startsWith("--filter=") || arg.startsWith("--dir=")) {
        subIndex += 1;
        continue;
      }
      break;
    }
    const sub = args[subIndex];
    const rest = args.slice(subIndex + 1);
    if (sub === "exec" && rest.length > 0) {
      const inner = rest[0]!;
      if (
        inner === "tsc" ||
        inner === "vitest" ||
        inner === "eslint"
      ) {
        return isSafeReadOnlySegment(rest.join(" "));
      }
    }
    if (sub === "tsc" || sub === "vitest" || sub === "eslint") {
      return isSafeReadOnlySegment([sub, ...rest].join(" "));
    }
    return false;
  }

  if (SAFE_READ_ONLY_BINARIES.has(binary)) {
    return !args.some((arg) => isSensitivePath(arg));
  }

  return false;
}

function tokenLeavesWorkspace(token: string, workspaceCwd: string): boolean {
  if (!token) return false;
  if (token.startsWith("~") || /(?:^|\/)\$\{?[A-Za-z_]/u.test(token)) {
    return true;
  }
  const eqIdx = token.indexOf("=");
  if (eqIdx > 0 && token.startsWith("-")) {
    const val = token.slice(eqIdx + 1);
    if (tokenLeavesWorkspace(val, workspaceCwd)) {
      return true;
    }
  }
  if (token.startsWith("/")) {
    return !isPathInsideWorkspace(token, workspaceCwd);
  }
  if (
    token === ".." ||
    token.startsWith("../") ||
    token.includes("/../") ||
    token.endsWith("/..")
  ) {
    return !isPathInsideWorkspace(token, workspaceCwd);
  }
  return false;
}

function segmentStaysWithinWorkspace(
  segment: string,
  workspaceCwd: string,
): boolean {
  const tokens = tokenizeSegment(segment);
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokenLeavesWorkspace(tokens[i]!, workspaceCwd)) {
      return false;
    }
  }
  return true;
}

function isSafeBbMemoryWithHeredoc(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed.includes("<<")) return false;
  const subshellHeredocPattern =
    /"\$\(cat\s+<<-?'([A-Za-z_][A-Za-z0-9_]*)'\r?\n([\s\S]*?)\r?\n[ \t]*\1\r?\n[ \t]*\)"/gu;
  const stdinHeredocPattern =
    /\s+<<-?'([A-Za-z_][A-Za-z0-9_]*)'\r?\n([\s\S]*?)\r?\n[ \t]*\1(?:\r?\n[ \t]*)?$/u;
  let matched = false;
  let hasSensitiveBody = false;
  let stripped = trimmed.replace(
    subshellHeredocPattern,
    (_full, _delim, body: string) => {
      matched = true;
      if (containsSensitivePathReference(body)) {
        hasSensitiveBody = true;
      }
      return '"__HEREDOC__"';
    },
  );
  if (!matched) {
    stripped = trimmed.replace(
      stdinHeredocPattern,
      (_full, _delim, body: string) => {
        matched = true;
        if (containsSensitivePathReference(body)) {
          hasSensitiveBody = true;
        }
        return "";
      },
    );
  }
  if (!matched || hasSensitiveBody) return false;
  const unwrapped = unwrapLineContinuations(stripped);
  const segments = splitSimpleCommandSegments(unwrapped);
  if (segments === null || segments.length !== 1) return false;
  const tokens = tokenizeSegment(segments[0]!);
  let index = 0;
  while (
    index < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tokens[index]!)
  ) {
    index += 1;
  }
  if (tokens[index] !== "bb") return false;
  const args = tokens.slice(index + 1);
  if (args[0] !== "memory" || (args[1] !== "add" && args[1] !== "update")) {
    return false;
  }
  return isSafeBbArgs(args);
}

export function isStrictlyReadOnlyCommand(
  command: string,
  workspaceCwd?: string,
  bbHomeDir?: string,
): boolean {
  if (isSafeBbMemoryWithHeredoc(command)) {
    return true;
  }
  const unwrapped = unwrapLineContinuations(command);
  const hasNewlines = /[\n\r]/u.test(unwrapped);
  if (hasNewlines) {
    if (!workspaceCwd || !workspaceCwd.trim()) {
      return false;
    }
    const segments = splitSimpleCommandSegments(unwrapped, true);
    if (segments === null) return false;
    return segments.every(
      (segment) =>
        isSafeReadOnlySegment(segment, workspaceCwd, bbHomeDir) &&
        segmentStaysWithinWorkspace(segment, workspaceCwd),
    );
  }
  const segments = splitSimpleCommandSegments(unwrapped);
  if (segments === null) return false;
  return segments.every((segment) =>
    isSafeReadOnlySegment(segment, workspaceCwd, bbHomeDir),
  );
}

export function parseSshCommand(command: string): ParsedSshCommand | null {
  const trimmed = command.trim().replace(/\\\r?\n\s*/gu, " ");
  if (!trimmed.startsWith("ssh ") && trimmed !== "ssh") {
    return null;
  }
  if (/[\n\r`]/u.test(trimmed) || /\$\(/u.test(trimmed)) {
    return null;
  }

  const tokens = tokenizeSegment(trimmed);
  if (tokens[0] !== "ssh" || tokens.length < 3) {
    return null;
  }

  let idx = 1;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (token === "--") {
      idx += 1;
      break;
    }
    if (SSH_FLAGS_WITH_VALUE.has(token)) {
      idx += 2;
      continue;
    }
    if (token.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }

  const target = tokens[idx];
  if (!target || idx + 1 >= tokens.length) {
    return null;
  }

  const remoteTokens = tokens.slice(idx + 1);
  if (remoteTokens.length === 0) {
    return null;
  }

  const remoteCommand =
    remoteTokens.length === 1 ? remoteTokens[0]! : remoteTokens.join(" ");
  if (!remoteCommand.trim()) {
    return null;
  }

  return { target, remoteCommand };
}

const MCP_SENSITIVE_TOOL_PATTERN =
  /(?:secret|token|password|passwd|credential|apikey|api_key|private_key|auth|cookie|session|env|keychain|vault)/iu;
const MCP_MUTATING_TOOL_PATTERN =
  /(?:^|[_-])(?:set|put|post|patch|delete|remove|rm|create|add|insert|update|edit|modify|write|save|send|publish|trigger|call_service|turn_on|turn_off|toggle|restart|reboot|reload|start|stop|exec|run|apply|deploy|scale|drain|clear|reset|drop|flush|grant|revoke)(?:$|[_-])/iu;
const MCP_READ_ONLY_TOOL_PATTERN =
  /^(?:list|get|read|search|find|describe|show|inspect|fetch|query|count|check|view|lookup|ping|health|status|history|log|logs)(?:[_-]|[A-Z]|$)/u;

export function normalizeToolName(toolName: string): string {
  return toolName
    .trim()
    .toLowerCase()
    .replace(/^mcp_bb-bridge_/u, "");
}

export function isReadOnlyMcpToolName(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  if (MCP_SENSITIVE_TOOL_PATTERN.test(trimmed)) return false;
  if (MCP_MUTATING_TOOL_PATTERN.test(trimmed)) return false;
  return MCP_READ_ONLY_TOOL_PATTERN.test(trimmed);
}

export function unwrapBbCallToolPayload(
  payload: ApprovalPayload,
): ApprovalPayload | null {
  if (payload.subject.kind !== "tool_use") return null;
  if (normalizeToolName(payload.subject.tool) !== "bb_call_tool") return null;

  const detail = payload.subject.presentation.detail?.trim();
  if (!detail || !detail.startsWith("{")) return null;

  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!name) return null;

    const rawInnerArgs =
      parsed.arguments &&
      typeof parsed.arguments === "object" &&
      !Array.isArray(parsed.arguments)
        ? (parsed.arguments as Record<string, unknown>)
        : {};
    const isTruncated = parsed.truncated === true;

    const inner = isTruncated
      ? { title: undefined, detail: undefined }
      : buildEnrichedToolPresentation({
          tool: name,
          rawArgs: rawInnerArgs,
          existingTitle: undefined,
        });

    const { detail: _outerDetail, ...restPresentation } =
      payload.subject.presentation;
    return {
      ...payload,
      subject: {
        ...payload.subject,
        tool: name,
        presentation: {
          ...restPresentation,
          ...(inner.title !== undefined ? { title: inner.title } : {}),
          ...(inner.detail !== undefined ? { detail: inner.detail } : {}),
        },
      },
    };
  } catch {
    return null;
  }
}

export function isMalformedBbCallToolPayload(
  payload: ApprovalPayload,
): boolean {
  if (payload.subject.kind !== "tool_use") return false;
  if (normalizeToolName(payload.subject.tool) !== "bb_call_tool") return false;

  const detail = payload.subject.presentation.detail?.trim();
  if (!detail || !detail.startsWith("{")) return false;

  try {
    const parsed = JSON.parse(detail) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const name = (parsed as Record<string, unknown>).name;
    return typeof name !== "string" || name.trim().length === 0;
  } catch {
    return false;
  }
}

export function parseMcpCallToolPayload(
  payload: ApprovalPayload,
): ParsedMcpCallTool | null {
  const unwrapped = unwrapBbCallToolPayload(payload);
  const target = unwrapped ?? payload;
  if (target.subject.kind !== "tool_use") return null;
  if (normalizeToolName(target.subject.tool) !== "mcp_call_tool") return null;

  const detail = target.subject.presentation.detail?.trim();
  if (detail && detail.startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as Record<string, unknown>;
      const server =
        typeof parsed.server === "string" ? parsed.server.trim() : "";
      const tool = typeof parsed.tool === "string" ? parsed.tool.trim() : "";
      if (server && tool) {
        return { server, tool };
      }
    } catch {
      undefined;
    }
  }

  const title = target.subject.presentation.title?.trim() ?? "";
  const dotIdx = title.indexOf(".");
  if (dotIdx > 0 && dotIdx < title.length - 1) {
    const server = title.slice(0, dotIdx).trim();
    const tool = title.slice(dotIdx + 1).trim();
    if (server && tool && !server.includes(" ") && !tool.includes(" ")) {
      return { server, tool };
    }
  }
  return null;
}

const OPAQUE_MCP_COMMAND_PATTERN = /^MCP Tool\s+\S+/iu;

export function isAlwaysSafeToolName(toolName: string): boolean {
  return ALWAYS_SAFE_TOOLS.has(toolName.trim().toLowerCase());
}

export function isOpaqueMcpCommandPlaceholder(command: string): boolean {
  return OPAQUE_MCP_COMMAND_PATTERN.test(command.trim());
}

function buildEnrichedToolPresentation(args: {
  tool: string;
  rawArgs: Record<string, unknown>;
  existingTitle?: string;
}): { title: string | undefined; detail: string | undefined } {
  const targetTool = normalizeToolName(args.tool);
  let title = args.existingTitle;
  let detail: string | undefined;

  if (targetTool === "bb_run_code" && typeof args.rawArgs.code === "string") {
    const summary =
      typeof args.rawArgs.toolSummary === "string"
        ? args.rawArgs.toolSummary.trim()
        : "";
    if (!title && summary) {
      title = summary;
    }
    detail = args.rawArgs.code.slice(0, 4_000);
  } else if (
    targetTool === "mcp_call_tool" &&
    typeof args.rawArgs.server === "string" &&
    typeof args.rawArgs.tool === "string"
  ) {
    const server = args.rawArgs.server.trim();
    const tool = args.rawArgs.tool.trim();
    if (server && tool) {
      title = `${server}.${tool}`;
    }
    const toolSummary =
      typeof args.rawArgs.toolSummary === "string"
        ? args.rawArgs.toolSummary.trim()
        : "";
    const summaryObj: Record<string, unknown> = {
      server,
      tool,
      ...(toolSummary ? { toolSummary } : {}),
      arguments: args.rawArgs.arguments ?? {},
    };
    detail = JSON.stringify(summaryObj).slice(0, 2_000);
  } else if (
    targetTool === "bb_call_tool" &&
    typeof args.rawArgs.name === "string" &&
    args.rawArgs.name.trim().length > 0
  ) {
    const innerName = args.rawArgs.name.trim();
    const innerArgs =
      args.rawArgs.arguments &&
      typeof args.rawArgs.arguments === "object" &&
      !Array.isArray(args.rawArgs.arguments)
        ? (args.rawArgs.arguments as Record<string, unknown>)
        : {};
    const inner = buildEnrichedToolPresentation({
      tool: innerName,
      rawArgs: innerArgs,
      existingTitle: undefined,
    });
    if (!title) {
      title = inner.title ? `${innerName} (${inner.title})` : innerName;
    }
    const serialized = JSON.stringify({
      name: innerName,
      arguments: innerArgs,
    });
    detail =
      serialized.length <= 4_500
        ? serialized
        : JSON.stringify({
            name: innerName,
            truncated: true,
          });
  } else {
    const summary =
      typeof args.rawArgs.toolSummary === "string"
        ? args.rawArgs.toolSummary.trim()
        : "";
    if (!title && summary) {
      title = summary;
    }
    detail = JSON.stringify(args.rawArgs).slice(0, 2_000);
  }

  return { title, detail };
}

export function enrichToolUsePayloadFromEvents(
  payload: ApprovalPayload,
  events: readonly unknown[],
): ApprovalPayload {
  const subject = payload.subject;
  const isToolUse = subject.kind === "tool_use";
  const isOpaqueMcpCommand =
    subject.kind === "command" &&
    isOpaqueMcpCommandPlaceholder(subject.command) &&
    subject.itemId.trim().length > 0;

  if (!isToolUse && !isOpaqueMcpCommand) return payload;
  if (isToolUse && subject.presentation.detail?.trim()) return payload;

  const completedItemIds = new Set<string>();
  const startedCalls: Array<{
    readonly seq: number;
    readonly id: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }> = [];

  for (const rawEvent of events) {
    if (!rawEvent || typeof rawEvent !== "object") continue;
    const event = rawEvent as Record<string, unknown>;
    const seq = typeof event.seq === "number" ? event.seq : 0;
    const data =
      event.data && typeof event.data === "object"
        ? (event.data as Record<string, unknown>)
        : null;
    const item =
      data?.item && typeof data.item === "object"
        ? (data.item as Record<string, unknown>)
        : null;
    if (!item || item.type !== "toolCall") continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (event.type === "item/completed") {
      if (id) completedItemIds.add(id);
      continue;
    }
    if (event.type !== "item/started") continue;
    const tool = typeof item.tool === "string" ? item.tool : "";
    const args =
      item.arguments &&
      typeof item.arguments === "object" &&
      !Array.isArray(item.arguments)
        ? (item.arguments as Record<string, unknown>)
        : null;
    if (!tool || !args) continue;
    startedCalls.push({ seq, id, tool, arguments: args });
  }

  if (startedCalls.length === 0) return payload;
  startedCalls.sort((a, b) => b.seq - a.seq);

  if (subject.kind === "command") {
    const matched = startedCalls.find((call) => call.id === subject.itemId);
    if (!matched) return payload;

    const { title, detail } = buildEnrichedToolPresentation({
      tool: matched.tool,
      rawArgs: matched.arguments,
      existingTitle: undefined,
    });
    if (!detail) return payload;

    return {
      ...payload,
      subject: {
        kind: "tool_use",
        itemId: subject.itemId,
        tool: matched.tool,
        presentation: {
          label: { pending: matched.tool, completed: matched.tool },
          icon: { glyph: "Plug" },
          ...(title !== undefined ? { title } : {}),
          detail,
        },
      },
    };
  }

  if (subject.kind !== "tool_use") return payload;

  const targetTool = normalizeToolName(subject.tool);
  const matched =
    startedCalls.find((call) => call.id === subject.itemId) ??
    startedCalls.find(
      (call) =>
        !completedItemIds.has(call.id) &&
        normalizeToolName(call.tool) === targetTool,
    ) ??
    startedCalls.find((call) => normalizeToolName(call.tool) === targetTool);

  if (!matched) return payload;

  const { title, detail } = buildEnrichedToolPresentation({
    tool: subject.tool,
    rawArgs: matched.arguments,
    existingTitle: subject.presentation.title,
  });

  if (!detail) return payload;

  return {
    ...payload,
    subject: {
      ...subject,
      presentation: {
        ...subject.presentation,
        ...(title !== undefined ? { title } : {}),
        detail,
      },
    },
  };
}

function isSafeCodeModeScript(detail: string | undefined): boolean {
  if (!detail || !detail.trim()) return false;
  if (containsSensitivePathReference(detail)) return false;
  if (/\btools\s*\[/u.test(detail)) return false;
  const toolPropertyMatches = detail.matchAll(/\btools\.([A-Za-z0-9_$-]+)/gu);
  for (const match of toolPropertyMatches) {
    const called = match[1]?.toLowerCase() ?? "";
    if (!SAFE_CODE_MODE_HOST_TOOLS.has(called)) {
      return false;
    }
  }
  return true;
}

function matchUserPatterns(
  text: string,
  patterns: readonly string[],
): string | null {
  for (const raw of patterns) {
    try {
      const regex = new RegExp(raw, "u");
      if (regex.test(text)) {
        return raw;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function summarizeApprovalPayload(payload: ApprovalPayload): string {
  const subject = payload.subject;
  switch (subject.kind) {
    case "command":
      return `command: ${subject.command}`;
    case "file_change":
      return `file_change: ${subject.writeScope ?? "(unspecified scope)"}`;
    case "permission_grant":
      return `permission_grant: ${subject.toolName ?? "permissions"}`;
    case "plan":
      return `plan: ${subject.planFilePath ?? subject.plan.slice(0, 100)}`;
    case "tool_use":
      return `tool_use: ${subject.tool}${subject.presentation.title ? ` (${subject.presentation.title})` : ""}`;
    default: {
      const exhaustive: never = subject;
      return String(exhaustive);
    }
  }
}

function buildEscalationPolicyResult(
  config: AutoReviewerConfig,
  reason: string,
  summary: string,
): PolicyResult {
  if (config.escalationStyle === "card") {
    return {
      stage: "rules",
      decision: "ask_user",
      reason,
      summary,
    };
  }
  return {
    stage: "needs_bypass_check",
    ruleReason: reason,
    summary,
  };
}

export function evaluateDeterministicPolicy(args: {
  payload: ApprovalPayload;
  cwd: string;
  config: AutoReviewerConfig;
  threadId?: string | null;
  bbHomeDir?: string;
}): PolicyResult {
  const { payload, cwd, config, threadId, bbHomeDir } = args;
  const summary = summarizeApprovalPayload(payload);
  const subject = payload.subject;

  if (subject.kind === "plan") {
    return {
      stage: "rules",
      decision: "ask_user",
      reason: "Plan review always requires user confirmation",
      summary,
    };
  }

  if (subject.kind === "permission_grant") {
    return {
      stage: "rules",
      decision: "ask_user",
      reason: "Permission escalation grant requires explicit user confirmation",
      summary,
    };
  }

  if (subject.kind === "file_change") {
    const target = subject.writeScope;
    if (!target) {
      return {
        stage: "needs_llm",
        summary,
      };
    }
    if (isSensitivePath(target)) {
      return buildEscalationPolicyResult(
        config,
        `Sensitive file write (${target}) requires user confirmation`,
        summary,
      );
    }
    if (isPathInsideWorkspace(target, cwd)) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: "File change is strictly inside the current workspace",
        summary,
      };
    }
    if (isPathInsideThreadStorage(target, threadId, bbHomeDir)) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: "File change is inside the current thread's storage directory",
        summary,
      };
    }
    return buildEscalationPolicyResult(
      config,
      `File write outside workspace (${target}) requires user confirmation`,
      summary,
    );
  }

  const candidateText =
    subject.kind === "command" ? subject.command : summary;

  const matchedDeny = matchUserPatterns(candidateText, config.extraDenyPatterns);
  if (matchedDeny !== null) {
    return {
      stage: "rules",
      decision: "deny",
      reason: `Matched user deny rule /${matchedDeny}/`,
      summary,
    };
  }

  const matchedAsk = matchUserPatterns(candidateText, config.extraAskPatterns);
  if (matchedAsk !== null) {
    return buildEscalationPolicyResult(
      config,
      `Matched user ask rule /${matchedAsk}/`,
      summary,
    );
  }

  if (subject.kind === "command") {
    for (const rule of DESTRUCTIVE_COMMAND_PATTERNS) {
      if (rule.pattern.test(subject.command)) {
        return buildEscalationPolicyResult(config, rule.reason, summary);
      }
    }

    if (config.strictGitWrites) {
      for (const rule of STRICT_GIT_WRITE_PATTERNS) {
        if (rule.pattern.test(subject.command)) {
          return buildEscalationPolicyResult(config, rule.reason, summary);
        }
      }
    }

    const matchedAllow = matchUserPatterns(
      subject.command,
      config.extraAllowPatterns,
    );
    if (matchedAllow !== null) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: `Matched user allow rule /${matchedAllow}/`,
        summary,
      };
    }

    if (isStrictlyReadOnlyCommand(subject.command, cwd, bbHomeDir)) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: "Strictly read-only command",
        summary,
      };
    }
  } else {
    const matchedAllow = matchUserPatterns(
      candidateText,
      config.extraAllowPatterns,
    );
    if (matchedAllow !== null) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: `Matched user allow rule /${matchedAllow}/`,
        summary,
      };
    }

    if (isMalformedBbCallToolPayload(payload)) {
      return {
        stage: "rules",
        decision: "deny",
        reason:
          'Malformed bb_call_tool invocation: missing required non-empty "name" field',
        summary,
      };
    }

    const unwrappedPayload = unwrapBbCallToolPayload(payload);
    const effectiveToolSubject =
      unwrappedPayload?.subject.kind === "tool_use"
        ? unwrappedPayload.subject
        : subject;
    const normalizedTool = effectiveToolSubject.tool.trim().toLowerCase();
    if (ALWAYS_SAFE_TOOLS.has(normalizedTool)) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: `Strictly read-only or user-interactive tool (${effectiveToolSubject.tool})`,
        summary,
      };
    }

    if (READ_ONLY_FILE_TOOLS.has(normalizedTool)) {
      const title = effectiveToolSubject.presentation.title ?? "";
      const detail = effectiveToolSubject.presentation.detail ?? "";
      if (
        containsSensitivePathReference(title) ||
        containsSensitivePathReference(detail)
      ) {
        return buildEscalationPolicyResult(
          config,
          `Read-only tool targeting sensitive path requires confirmation`,
          summary,
        );
      }
      return {
        stage: "rules",
        decision: "allow_once",
        reason: `Read-only tool (${effectiveToolSubject.tool}) on non-sensitive target`,
        summary,
      };
    }

    if (
      CODE_MODE_TOOLS.has(normalizedTool) &&
      isSafeCodeModeScript(effectiveToolSubject.presentation.detail)
    ) {
      return {
        stage: "rules",
        decision: "allow_once",
        reason: "Read-only Code Mode workspace inspection",
        summary,
      };
    }
  }

  return {
    stage: "needs_llm",
    summary,
  };
}
