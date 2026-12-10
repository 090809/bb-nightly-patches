import { isAbsolute, resolve } from "node:path";
import {
  isReadOnlyMcpToolName,
  isStrictlyReadOnlyCommand,
  parseMcpCallToolPayload,
  parseSshCommand,
  type ApprovalPayload,
} from "./policy.js";

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MCP_SERVER_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TURN_FILE_TTL_MS = 5 * 60 * 1000;
const MAX_EXACT_ENTRIES = 500;
const MAX_SSH_HOST_ENTRIES = 200;
const MAX_MCP_SERVER_ENTRIES = 200;
const MAX_TURN_FILE_ENTRIES = 200;

interface ExactCacheEntry {
  readonly reason: string;
  readonly expiresAt: number;
}

interface ScopedHostCacheEntry {
  readonly expiresAt: number;
}

export interface ThreadCacheHit {
  readonly reason: string;
  readonly kind: "exact" | "ssh_read_only" | "mcp_read_only" | "turn_file_write";
}

function buildSubjectKey(payload: ApprovalPayload): string | null {
  const subject = payload.subject;
  if (subject.kind === "command") {
    const normalized = subject.command.trim().replace(/\s+/gu, " ");
    return `cmd::${subject.cwd ?? ""}::${normalized}`;
  }
  if (subject.kind === "tool_use") {
    const title = subject.presentation.title?.trim() ?? "";
    const detail = subject.presentation.detail?.trim() ?? "";
    if (!title && !detail) {
      return null;
    }
    return `tool::${subject.tool}::${title}::${detail}`;
  }
  return null;
}

function buildTurnFileWriteKey(args: {
  threadId: string;
  turnId?: string | null;
  permissionMode: string;
  payload: ApprovalPayload;
  cwd?: string;
}): string | null {
  if (!args.turnId || args.payload.subject.kind !== "file_change") {
    return null;
  }
  const rawScope = args.payload.subject.writeScope?.trim();
  if (!rawScope) {
    return null;
  }
  const normalizedScope = isAbsolute(rawScope)
    ? resolve(rawScope)
    : args.cwd && args.cwd.trim()
      ? resolve(args.cwd, rawScope)
      : rawScope;
  return `${args.threadId}::${args.turnId}::${args.permissionMode}::${normalizedScope}`;
}

export class ThreadApprovalCache {
  private readonly exact = new Map<string, ExactCacheEntry>();
  private readonly sshHosts = new Map<string, ScopedHostCacheEntry>();
  private readonly mcpServers = new Map<string, ScopedHostCacheEntry>();
  private readonly turnFileWrites = new Map<string, ExactCacheEntry>();

  constructor(
    private readonly ttlMs: number = DEFAULT_CACHE_TTL_MS,
    private readonly mcpServerTtlMs: number = ttlMs === DEFAULT_CACHE_TTL_MS
      ? DEFAULT_MCP_SERVER_TTL_MS
      : ttlMs,
  ) {}

  lookup(args: {
    threadId: string;
    turnId?: string | null;
    cwd?: string;
    permissionMode: string;
    policyStage: "needs_llm" | "needs_bypass_check";
    payload: ApprovalPayload;
    now?: number;
  }): ThreadCacheHit | null {
    const now = args.now ?? Date.now();

    const turnFileKey = buildTurnFileWriteKey(args);
    if (turnFileKey !== null) {
      const hit = this.turnFileWrites.get(turnFileKey);
      if (hit !== undefined) {
        if (hit.expiresAt > now) {
          return {
            kind: "turn_file_write",
            reason: `Cached same-turn file write approval: ${hit.reason}`,
          };
        }
        this.turnFileWrites.delete(turnFileKey);
      }
    }

    if (args.policyStage !== "needs_llm") {
      return null;
    }

    const subjectKey = buildSubjectKey(args.payload);
    if (subjectKey !== null) {
      const exactKey = `${args.threadId}::${args.permissionMode}::${subjectKey}`;
      const hit = this.exact.get(exactKey);
      if (hit !== undefined) {
        if (hit.expiresAt > now) {
          return {
            kind: "exact",
            reason: `Cached thread approval: ${hit.reason}`,
          };
        }
        this.exact.delete(exactKey);
      }
    }

    if (args.payload.subject.kind === "command") {
      const parsedSsh = parseSshCommand(args.payload.subject.command);
      if (parsedSsh !== null) {
        const sshKey = `${args.threadId}::${args.permissionMode}::${parsedSsh.target}`;
        const hostEntry = this.sshHosts.get(sshKey);
        if (hostEntry !== undefined) {
          if (hostEntry.expiresAt > now) {
            if (isStrictlyReadOnlyCommand(parsedSsh.remoteCommand)) {
              return {
                kind: "ssh_read_only",
                reason: `Read-only SSH command on thread-approved host ${parsedSsh.target}`,
              };
            }
          } else {
            this.sshHosts.delete(sshKey);
          }
        }
      }
    }

    const parsedMcp = parseMcpCallToolPayload(args.payload);
    if (parsedMcp !== null) {
      const mcpKey = `${args.threadId}::${args.permissionMode}::${parsedMcp.server}`;
      const serverEntry = this.mcpServers.get(mcpKey);
      if (serverEntry !== undefined) {
        if (serverEntry.expiresAt > now) {
          if (isReadOnlyMcpToolName(parsedMcp.tool)) {
            return {
              kind: "mcp_read_only",
              reason: `Read-only MCP tool ${parsedMcp.server}.${parsedMcp.tool} on thread-approved server ${parsedMcp.server}`,
            };
          }
        } else {
          this.mcpServers.delete(mcpKey);
        }
      }
    }

    return null;
  }

  recordLlmApproval(args: {
    threadId: string;
    turnId?: string | null;
    cwd?: string;
    permissionMode: string;
    policyStage: "needs_llm" | "needs_bypass_check";
    payload: ApprovalPayload;
    reason: string;
    now?: number;
  }): void {
    const now = args.now ?? Date.now();
    const expiresAt = now + this.ttlMs;

    const turnFileKey = buildTurnFileWriteKey(args);
    if (turnFileKey !== null) {
      const fileExpiresAt = now + Math.min(this.ttlMs, DEFAULT_TURN_FILE_TTL_MS);
      this.turnFileWrites.delete(turnFileKey);
      this.turnFileWrites.set(turnFileKey, {
        reason: args.reason,
        expiresAt: fileExpiresAt,
      });
      this.pruneMap(this.turnFileWrites, MAX_TURN_FILE_ENTRIES, now);
    }

    if (args.policyStage === "needs_llm") {
      const subjectKey = buildSubjectKey(args.payload);
      if (subjectKey !== null) {
        const exactKey = `${args.threadId}::${args.permissionMode}::${subjectKey}`;
        this.exact.delete(exactKey);
        this.exact.set(exactKey, { reason: args.reason, expiresAt });
        this.pruneMap(this.exact, MAX_EXACT_ENTRIES, now);
      }
    }

    if (args.payload.subject.kind === "command") {
      const parsedSsh = parseSshCommand(args.payload.subject.command);
      if (parsedSsh !== null) {
        const sshKey = `${args.threadId}::${args.permissionMode}::${parsedSsh.target}`;
        this.sshHosts.delete(sshKey);
        this.sshHosts.set(sshKey, { expiresAt });
        this.pruneMap(this.sshHosts, MAX_SSH_HOST_ENTRIES, now);
      }
    }

    const parsedMcp = parseMcpCallToolPayload(args.payload);
    if (parsedMcp !== null) {
      const mcpKey = `${args.threadId}::${args.permissionMode}::${parsedMcp.server}`;
      const mcpExpiresAt = now + this.mcpServerTtlMs;
      this.mcpServers.delete(mcpKey);
      this.mcpServers.set(mcpKey, { expiresAt: mcpExpiresAt });
      this.pruneMap(this.mcpServers, MAX_MCP_SERVER_ENTRIES, now);
    }
  }

  clear(): void {
    this.exact.clear();
    this.sshHosts.clear();
    this.mcpServers.clear();
    this.turnFileWrites.clear();
  }

  private pruneMap<T extends { readonly expiresAt: number }>(
    map: Map<string, T>,
    maxSize: number,
    now: number,
  ): void {
    if (map.size <= maxSize) return;
    for (const [key, entry] of map) {
      if (entry.expiresAt <= now) {
        map.delete(key);
      }
    }
    while (map.size > maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
}
