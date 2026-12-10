import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BbApiAdapter } from "./types.js";

const MAX_THREAD_LIST_LIMIT = 500;
const DEFAULT_THREAD_LOG_LIMIT = 30;
const MAX_THREAD_LOG_LIMIT = 100;
const DEFAULT_THREAD_EVENTS_LIMIT = 100;
const MAX_THREAD_EVENTS_LIMIT = 200;
const DEFAULT_MEMORY_LIST_LIMIT = 100;
const MAX_MEMORY_LIST_LIMIT = 500;
const DEFAULT_MEMORY_SEARCH_LIMIT = 20;
const MAX_MEMORY_SEARCH_LIMIT = 100;

type Sdk = BbPluginApi["sdk"];
type TimelineResult = Extract<Awaited<ReturnType<Sdk["threads"]["timeline"]>>, { rows: unknown }>;
type TimelineRow = TimelineResult["rows"][number];
type ReadScope = "all" | "project" | "global";

const memoryRecordSchema = z.object({
  id: z.string(),
  scope: z.enum(["global", "project"]),
  projectId: z.string().nullable(),
  name: z.string(),
  summary: z.string(),
  details: z.string(),
  kind: z.string(),
  tags: z.array(z.string()),
  importance: z.number(),
  pinned: z.boolean(),
  sourceThreadId: z.string().nullable(),
  writeReason: z.string(),
  version: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const memoryListResponseSchema = z.object({
  memories: z.array(memoryRecordSchema),
});

type MemoryRecord = z.infer<typeof memoryRecordSchema>;

interface MemorySummary {
  readonly id: string;
  readonly scope: "global" | "project";
  readonly projectId: string | null;
  readonly name: string;
  readonly summary: string;
  readonly kind: string;
  readonly tags: string[];
  readonly importance: number;
  readonly pinned: boolean;
  readonly version: number;
  readonly updatedAt: number;
}

interface ThreadLogMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: number;
  readonly seq: number;
  readonly turnId: string | null;
  readonly initiator?: "agent" | "system";
}

interface ThreadLogWorkEntry {
  readonly workKind: string;
  readonly status: string;
  readonly title: string | null;
  readonly summary: string | null;
  readonly createdAt: number;
  readonly seq: number;
  readonly turnId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalObject(value: unknown, operation: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) {
    throw new TypeError(`${operation} expects an optional options object.`);
  }
  return value;
}

function readNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function readOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string.`);
  }
  return value;
}

function readOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean.`);
  }
  return value;
}

function readBoundedInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function readOptionalBoundedInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function readOptionalSeq(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    return value.trim();
  }
  throw new TypeError(`${label} must be a non-negative integer or digit string.`);
}

function readTimestampMs(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new TypeError(`${label} must be an epoch-ms number or ISO date string.`);
}

function readIdOrOptions(
  first: unknown,
  second: unknown,
  idKey: string,
  operation: string,
): { readonly id: string; readonly options: Record<string, unknown> } {
  if (typeof first === "string") {
    return {
      id: readNonEmptyString(first, `${operation} ${idKey}`),
      options: readOptionalObject(second, operation),
    };
  }
  if (isRecord(first)) {
    if (second !== undefined) {
      throw new TypeError(`${operation} accepts either (id, options?) or ({ ${idKey}, ... }).`);
    }
    return {
      id: readNonEmptyString(first[idKey], `${operation} ${idKey}`),
      options: first,
    };
  }
  throw new TypeError(`${operation} expects a ${idKey} string or an object with ${idKey}.`);
}

function readScope(value: unknown, operation: string): ReadScope {
  if (value === undefined) return "all";
  if (value === "all" || value === "project" || value === "global") return value;
  throw new TypeError(`${operation} scope must be "all", "project", or "global".`);
}

function toMemorySummary(memory: MemoryRecord): MemorySummary {
  return {
    id: memory.id,
    scope: memory.scope,
    projectId: memory.projectId,
    name: memory.name,
    summary: memory.summary,
    kind: memory.kind,
    tags: memory.tags,
    importance: memory.importance,
    pinned: memory.pinned,
    version: memory.version,
    updatedAt: memory.updatedAt,
  };
}

function compareMemories(left: MemoryRecord, right: MemoryRecord): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  if (left.scope !== right.scope) return left.scope === "project" ? -1 : 1;
  if (left.importance !== right.importance) return right.importance - left.importance;
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
  return left.name.localeCompare(right.name);
}

function filterMemoriesByScope(
  memories: readonly MemoryRecord[],
  scope: ReadScope,
  projectId: string | undefined,
  allProjects: boolean,
): MemoryRecord[] {
  if (scope === "global") {
    return memories.filter((memory) => memory.scope === "global");
  }
  if (scope === "project") {
    if (allProjects) {
      return memories.filter((memory) => memory.scope === "project");
    }
    if (!projectId) {
      throw new Error("project scope requires projectId or allProjects: true.");
    }
    return memories.filter((memory) => memory.scope === "project" && memory.projectId === projectId);
  }
  if (allProjects) {
    return [...memories];
  }
  if (!projectId) {
    return memories.filter((memory) => memory.scope === "global");
  }
  return memories.filter(
    (memory) => memory.scope === "global" || (memory.scope === "project" && memory.projectId === projectId),
  );
}

function tokenizeQuery(query: string): string[] {
  const matches = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return [...new Set(matches)].slice(0, 12);
}

function scoreMemoryMatch(memory: MemoryRecord, tokens: readonly string[]): number {
  const name = memory.name.toLowerCase();
  const tags = memory.tags.map((tag) => tag.toLowerCase());
  const summary = memory.summary.toLowerCase();
  const details = memory.details.toLowerCase();
  let score = 0;
  let matchedTokens = 0;

  for (const token of tokens) {
    let tokenScore = 0;
    if (name === token) tokenScore += 20;
    else if (name.includes(token)) tokenScore += 10;
    if (tags.some((tag) => tag === token)) tokenScore += 12;
    else if (tags.some((tag) => tag.includes(token))) tokenScore += 6;
    if (summary.includes(token)) tokenScore += 5;
    if (details.includes(token)) tokenScore += 2;
    if (tokenScore > 0) {
      matchedTokens += 1;
      score += tokenScore;
    }
  }
  if (matchedTokens === 0) return 0;
  return matchedTokens * 100 + score;
}

function workRowTitle(row: Record<string, unknown>): string | null {
  for (const key of ["title", "command", "toolName", "description", "query", "url", "workflowName"]) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim().slice(0, 300);
    }
  }
  const presentation = row.presentation;
  if (isRecord(presentation)) {
    const title = presentation.title;
    if (typeof title === "string" && title.trim().length > 0) return title.trim().slice(0, 300);
    const label = presentation.label;
    if (isRecord(label) && typeof label.completed === "string" && label.completed.trim().length > 0) {
      return label.completed.trim().slice(0, 300);
    }
  }
  return null;
}

function collectTimelineRows(
  rows: readonly TimelineRow[],
  messages: ThreadLogMessage[],
  work: ThreadLogWorkEntry[],
  includeWork: boolean,
): void {
  for (const row of rows) {
    if (row.kind === "conversation") {
      messages.push({
        role: row.role,
        text: row.text,
        createdAt: row.createdAt,
        seq: row.sourceSeqStart,
        turnId: row.turnId,
        ...(row.role === "user" && row.initiator !== "user" ? { initiator: row.initiator } : {}),
      });
      continue;
    }
    if (row.kind === "turn") {
      if (Array.isArray(row.children) && row.children.length > 0) {
        collectTimelineRows(row.children, messages, work, includeWork);
      }
      continue;
    }
    if (includeWork && row.kind === "work") {
      const record = row as unknown as Record<string, unknown>;
      const summary = typeof record.summary === "string" ? record.summary.slice(0, 500) : null;
      work.push({
        workKind: typeof record.workKind === "string" ? record.workKind : "work",
        status: typeof record.status === "string" ? record.status : "unknown",
        title: workRowTitle(record),
        summary,
        createdAt: row.createdAt,
        seq: row.sourceSeqStart,
        turnId: row.turnId,
      });
    }
  }
}

export function createBbApiAdapter(
  sdk: Sdk,
  context: { readonly threadId: string; readonly projectId: string },
  signal: AbortSignal,
): BbApiAdapter {
  let cachedMemoriesPromise: Promise<readonly MemoryRecord[]> | undefined;

  const loadAllMemories = async (): Promise<readonly MemoryRecord[]> => {
    signal.throwIfAborted();
    if (!cachedMemoriesPromise) {
      cachedMemoriesPromise = sdk.plugins
        .callRpc({
          pluginId: "memory",
          method: "listMemories",
          input: null,
          outputSchema: memoryListResponseSchema,
          signal,
        })
        .then((response) => response.memories)
        .catch((error: unknown) => {
          cachedMemoriesPromise = undefined;
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Memory plugin RPC unavailable: ${detail}`, { cause: error });
        });
    }
    return cachedMemoriesPromise;
  };

  const memoryList = async (args?: unknown) => {
    signal.throwIfAborted();
    const options = readOptionalObject(args, "bb.memory.list");
    const scope = readScope(options.scope, "bb.memory.list");
    const allProjects = readOptionalBoolean(options.allProjects, "bb.memory.list allProjects") ?? false;
    const explicitProjectId = options.projectId === null
      ? undefined
      : readOptionalString(options.projectId, "bb.memory.list projectId");
    const projectId = explicitProjectId ?? context.projectId;
    const limit = readBoundedInteger(
      options.limit,
      "bb.memory.list limit",
      1,
      MAX_MEMORY_LIST_LIMIT,
      DEFAULT_MEMORY_LIST_LIMIT,
    );
    const includeDetails = readOptionalBoolean(options.includeDetails, "bb.memory.list includeDetails") ?? false;

    const all = await loadAllMemories();
    const filtered = filterMemoriesByScope(all, scope, projectId, allProjects).sort(compareMemories);
    const sliced = filtered.slice(0, limit);
    return {
      scope,
      memories: includeDetails ? sliced : sliced.map(toMemorySummary),
      total: filtered.length,
    };
  };

  return {
    context: {
      threadId: context.threadId,
      projectId: context.projectId,
    },
    projects: {
      async list(args?: unknown) {
        signal.throwIfAborted();
        const options = readOptionalObject(args, "bb.projects.list");
        const includePersonal = readOptionalBoolean(options.includePersonal, "bb.projects.list includePersonal");
        return sdk.projects.list({
          ...(includePersonal !== undefined ? { includePersonal } : {}),
          signal,
        });
      },
      async get(args: unknown) {
        signal.throwIfAborted();
        const { id: projectId } = readIdOrOptions(args, undefined, "projectId", "bb.projects.get");
        return sdk.projects.get({ projectId, signal });
      },
    },
    threads: {
      async list(args?: unknown) {
        signal.throwIfAborted();
        const options = readOptionalObject(args, "bb.threads.list");
        const projectId = readOptionalString(options.projectId, "bb.threads.list projectId");
        const environmentId = readOptionalString(options.environmentId, "bb.threads.list environmentId");
        const hostId = readOptionalString(options.hostId, "bb.threads.list hostId");
        const sectionId = readOptionalString(options.sectionId, "bb.threads.list sectionId");
        const parentThreadId = readOptionalString(options.parentThreadId, "bb.threads.list parentThreadId");
        const sourceThreadId = readOptionalString(options.sourceThreadId, "bb.threads.list sourceThreadId");
        const archived = readOptionalBoolean(options.archived, "bb.threads.list archived");
        const hasParent = readOptionalBoolean(options.hasParent, "bb.threads.list hasParent");
        const includeHidden = readOptionalBoolean(options.includeHidden, "bb.threads.list includeHidden");
        const unsectioned = readOptionalBoolean(options.unsectioned, "bb.threads.list unsectioned");
        const limit = readOptionalBoundedInteger(options.limit, "bb.threads.list limit", 1, MAX_THREAD_LIST_LIMIT);
        const offset = readOptionalBoundedInteger(options.offset, "bb.threads.list offset", 0, Number.MAX_SAFE_INTEGER);
        const updatedAfter = readTimestampMs(options.updatedAfter, "bb.threads.list updatedAfter");

        let threadIds: string[] | undefined;
        if (options.threadIds !== undefined) {
          if (!Array.isArray(options.threadIds) || options.threadIds.length > 200) {
            throw new TypeError("bb.threads.list threadIds must be an array of at most 200 thread IDs.");
          }
          threadIds = options.threadIds.map((entry) => readNonEmptyString(entry, "bb.threads.list threadIds item"));
        }

        const threads = await sdk.threads.list({
          ...(projectId !== undefined ? { projectId } : {}),
          ...(environmentId !== undefined ? { environmentId } : {}),
          ...(hostId !== undefined ? { hostId } : {}),
          ...(sectionId !== undefined ? { sectionId } : {}),
          ...(parentThreadId !== undefined ? { parentThreadId } : {}),
          ...(sourceThreadId !== undefined ? { sourceThreadId } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(hasParent !== undefined ? { hasParent } : {}),
          ...(includeHidden !== undefined ? { includeHidden } : {}),
          ...(unsectioned !== undefined ? { unsectioned } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(threadIds !== undefined ? { threadIds } : {}),
          signal,
        });
        if (updatedAfter === undefined) return threads;
        return threads.filter((thread) => thread.updatedAt >= updatedAfter);
      },
      async get(args: unknown) {
        signal.throwIfAborted();
        const { id: threadId } = readIdOrOptions(args, undefined, "threadId", "bb.threads.get");
        return sdk.threads.get({ threadId, signal });
      },
      async search(args: unknown) {
        signal.throwIfAborted();
        let query: string;
        let limitPerGroup: number | undefined;
        if (typeof args === "string") {
          query = readNonEmptyString(args, "bb.threads.search query");
        } else if (isRecord(args)) {
          query = readNonEmptyString(args.query, "bb.threads.search query");
          limitPerGroup = readOptionalBoundedInteger(
            args.limitPerGroup,
            "bb.threads.search limitPerGroup",
            1,
            100,
          );
        } else {
          throw new TypeError("bb.threads.search expects a query string or { query, limitPerGroup? }.");
        }
        return sdk.threads.search({
          query,
          ...(limitPerGroup !== undefined ? { limitPerGroup: String(limitPerGroup) } : {}),
          signal,
        });
      },
      async output(args: unknown) {
        signal.throwIfAborted();
        const { id: threadId } = readIdOrOptions(args, undefined, "threadId", "bb.threads.output");
        const result = await sdk.threads.output({ threadId, signal });
        return { threadId, output: result.output };
      },
      async log(args: unknown, maybeOptions?: unknown) {
        signal.throwIfAborted();
        const { id: threadId, options } = readIdOrOptions(args, maybeOptions, "threadId", "bb.threads.log");
        const limit = readBoundedInteger(
          options.limit,
          "bb.threads.log limit",
          1,
          MAX_THREAD_LOG_LIMIT,
          DEFAULT_THREAD_LOG_LIMIT,
        );
        const includeWork = readOptionalBoolean(options.includeWork, "bb.threads.log includeWork") ?? false;
        const beforeAnchorId = readOptionalString(options.beforeAnchorId, "bb.threads.log beforeAnchorId");
        const beforeAnchorSeq = readOptionalSeq(options.beforeAnchorSeq, "bb.threads.log beforeAnchorSeq");

        const timeline = await sdk.threads.timeline({
          threadId,
          segmentLimit: String(limit),
          summaryOnly: includeWork ? "false" : "true",
          includeNestedRows: includeWork ? "true" : "false",
          ...(beforeAnchorId !== undefined ? { beforeAnchorId } : {}),
          ...(beforeAnchorSeq !== undefined ? { beforeAnchorSeq } : {}),
          signal,
        });

        const messages: ThreadLogMessage[] = [];
        const work: ThreadLogWorkEntry[] = [];
        collectTimelineRows(timeline.rows, messages, work, includeWork);

        return {
          threadId,
          messages,
          ...(includeWork ? { work } : {}),
          maxSeq: timeline.maxSeq,
          olderCursor: timeline.timelinePage.olderCursor,
        };
      },
      async events(args: unknown, maybeOptions?: unknown) {
        signal.throwIfAborted();
        const { id: threadId, options } = readIdOrOptions(args, maybeOptions, "threadId", "bb.threads.events");
        const limit = readBoundedInteger(
          options.limit,
          "bb.threads.events limit",
          1,
          MAX_THREAD_EVENTS_LIMIT,
          DEFAULT_THREAD_EVENTS_LIMIT,
        );
        const afterSeq = readOptionalSeq(options.afterSeq, "bb.threads.events afterSeq");
        const beforeSeq = readOptionalSeq(options.beforeSeq, "bb.threads.events beforeSeq");
        const order = options.order;
        if (order !== undefined && order !== "asc" && order !== "desc") {
          throw new TypeError('bb.threads.events order must be "asc" or "desc".');
        }
        let types: Parameters<Sdk["threads"]["events"]["list"]>[0]["types"];
        if (options.types !== undefined) {
          if (!Array.isArray(options.types) || options.types.length === 0) {
            throw new TypeError("bb.threads.events types must be a non-empty array of event type strings.");
          }
          const parsedTypes = options.types.map((entry) =>
            readNonEmptyString(entry, "bb.threads.events types item"),
          );
          types = parsedTypes as unknown as Parameters<Sdk["threads"]["events"]["list"]>[0]["types"];
        }
        return sdk.threads.events.list({
          threadId,
          limit: String(limit),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(order !== undefined ? { order } : {}),
          ...(types !== undefined ? { types } : {}),
          signal,
        });
      },
    },
    memory: {
      list: memoryList,
      catalog: memoryList,
      async search(args: unknown, maybeOptions?: unknown) {
        signal.throwIfAborted();
        let query: string;
        let options: Record<string, unknown>;
        if (typeof args === "string") {
          query = readNonEmptyString(args, "bb.memory.search query");
          options = readOptionalObject(maybeOptions, "bb.memory.search");
        } else if (isRecord(args)) {
          if (maybeOptions !== undefined) {
            throw new TypeError("bb.memory.search accepts either (query, options?) or ({ query, ... }).");
          }
          query = readNonEmptyString(args.query, "bb.memory.search query");
          options = args;
        } else {
          throw new TypeError("bb.memory.search expects a query string or { query, ... }.");
        }

        const tokens = tokenizeQuery(query);
        if (tokens.length === 0) {
          throw new TypeError("bb.memory.search query has no searchable terms.");
        }
        const scope = readScope(options.scope, "bb.memory.search");
        const allProjects = readOptionalBoolean(options.allProjects, "bb.memory.search allProjects") ?? false;
        const explicitProjectId = options.projectId === null
          ? undefined
          : readOptionalString(options.projectId, "bb.memory.search projectId");
        const projectId = explicitProjectId ?? context.projectId;
        const limit = readBoundedInteger(
          options.limit,
          "bb.memory.search limit",
          1,
          MAX_MEMORY_SEARCH_LIMIT,
          DEFAULT_MEMORY_SEARCH_LIMIT,
        );
        const includeDetails = readOptionalBoolean(options.includeDetails, "bb.memory.search includeDetails") ?? false;

        const all = await loadAllMemories();
        const scoped = filterMemoriesByScope(all, scope, projectId, allProjects);
        const matches = scoped
          .map((memory) => ({ memory, score: scoreMemoryMatch(memory, tokens) }))
          .filter((entry) => entry.score > 0)
          .sort((left, right) => right.score - left.score || compareMemories(left.memory, right.memory))
          .slice(0, limit)
          .map((entry) => (includeDetails ? entry.memory : toMemorySummary(entry.memory)));

        return { query, scope, memories: matches };
      },
      async get(args: unknown, maybeOptions?: unknown) {
        signal.throwIfAborted();
        let idOrName: string;
        let options: Record<string, unknown>;
        if (typeof args === "string") {
          idOrName = readNonEmptyString(args, "bb.memory.get idOrName");
          options = readOptionalObject(maybeOptions, "bb.memory.get");
        } else if (isRecord(args)) {
          if (maybeOptions !== undefined) {
            throw new TypeError("bb.memory.get accepts either (idOrName, options?) or ({ idOrName | id | name, ... }).");
          }
          const rawKey = args.idOrName ?? args.id ?? args.name;
          idOrName = readNonEmptyString(rawKey, "bb.memory.get idOrName");
          options = args;
        } else {
          throw new TypeError("bb.memory.get expects an id/name string or { idOrName | id | name, ... }.");
        }

        const hasExplicitScope = options.scope !== undefined;
        const hasExplicitProjectId = options.projectId !== undefined;
        const scope = readScope(options.scope, "bb.memory.get");
        const allProjects = readOptionalBoolean(options.allProjects, "bb.memory.get allProjects") ?? false;
        const explicitProjectId = options.projectId === null
          ? undefined
          : readOptionalString(options.projectId, "bb.memory.get projectId");
        const projectId = explicitProjectId ?? context.projectId;

        const all = await loadAllMemories();
        const scoped = filterMemoriesByScope(all, scope, projectId, allProjects).sort(compareMemories);
        const inScope = scoped.find((memory) => memory.id === idOrName || memory.name === idOrName);
        if (inScope) return inScope;

        // Allow exact ID lookup across projects when caller did not restrict scope/projectId
        // (common in Personal workspace or cross-project inspection tasks).
        if (!hasExplicitScope && !hasExplicitProjectId) {
          return all.find((memory) => memory.id === idOrName) ?? null;
        }
        return null;
      },
    },
  };
}
