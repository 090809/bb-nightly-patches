import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import type { LiveActivityItem, LiveActivitySummary } from "./contract.js";

const MAX_SNAPSHOT_CHARS = 48_000;
const CURRENT_TURN_BUDGET_CHARS = 26_000;
const PRIOR_TURNS_BUDGET_CHARS = 18_000;
const COMMAND_OUTPUT_TAIL_CHARS = 2_400;
const TOOL_OUTPUT_TAIL_CHARS = 1_600;
const MESSAGE_MAX_CHARS = 3_500;
const PRIOR_MESSAGE_MAX_CHARS = 1_200;

export interface LiveThreadSnapshot {
  sourceThread: {
    id: string;
    title: string;
    status: string;
    providerId: string;
    model: string | null;
    projectId: string;
    environmentId: string | null;
  };
  activity: LiveActivitySummary;
  promptContext: string;
}

interface GenericRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): GenericRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as GenericRecord)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return "0s";
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function clipPreservingTail(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 64) {
    return normalized.slice(0, maxChars);
  }
  const headChars = Math.floor(maxChars * 0.45);
  const tailChars = maxChars - headChars - 32;
  const omitted = normalized.length - headChars - tailChars;
  return `${normalized.slice(0, headChars)}\n...[omitted ${omitted} chars]...\n${normalized.slice(normalized.length - tailChars)}`;
}

export function clipTailOnly(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const omitted = normalized.length - maxChars;
  return `...[earlier ${omitted} chars omitted]...\n${normalized.slice(normalized.length - maxChars)}`;
}

function truncateInline(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

function compactJson(value: unknown, maxChars = 600): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= maxChars) {
      return serialized;
    }
    return `${serialized.slice(0, maxChars - 3)}...`;
  } catch {
    return String(value);
  }
}

function extractThreadModel(threadRec: GenericRecord): string | null {
  const direct = asString(threadRec.model);
  if (direct && direct.trim().length > 0) {
    return direct.trim();
  }
  const exec = asRecord(threadRec.executionOptions);
  const execModel = exec ? asString(exec.model) : null;
  if (execModel && execModel.trim().length > 0) {
    return execModel.trim();
  }
  return null;
}

function summarizeWorkRow(
  row: GenericRecord,
  now: number,
  detailed: boolean,
): { line: string; inProgress: LiveActivityItem | null; changedPath: string | null } {
  const workKind = asString(row.workKind) ?? "work";
  const status = asString(row.status) ?? "unknown";
  const startedAt = asNumber(row.startedAt);
  const elapsedMs = startedAt !== null && now >= startedAt ? now - startedAt : null;
  const isPending = status === "pending";
  const timing = isPending && elapsedMs !== null ? ` (running ${formatDuration(elapsedMs)})` : "";

  switch (workKind) {
    case "command": {
      const command = asString(row.command) ?? "";
      const desc = asString(row.description);
      const exitCode = asNumber(row.exitCode);
      const output = asString(row.output) ?? "";
      const approval = asString(row.approvalStatus);
      const label = desc ? `${desc}: ${command}` : command || "shell command";
      const exitStr = exitCode !== null ? ` exit=${exitCode}` : "";
      const approvalStr = approval ? ` [${approval}]` : "";
      let line = `- [command:${status}${exitStr}${approvalStr}${timing}] ${clipPreservingTail(label, 240)}`;
      if (detailed && output.trim().length > 0) {
        line += `\n  output:\n  ${clipTailOnly(output, isPending ? COMMAND_OUTPUT_TAIL_CHARS : 900).replace(/\n/g, "\n  ")}`;
      }
      return {
        line,
        inProgress: isPending
          ? {
              kind: "command",
              label: desc ? truncateInline(desc, 90) : truncateInline(command, 90) || "Running command",
              detail:
                output.trim().length > 0
                  ? truncateInline(output.slice(-240), 160)
                  : command
                    ? truncateInline(command, 160)
                    : null,
              elapsedMs,
            }
          : null,
        changedPath: null,
      };
    }
    case "tool": {
      const toolName = asString(row.toolName) ?? "tool";
      const toolArgs = row.toolArgs;
      const output = asString(row.output) ?? "";
      const approval = asString(row.approvalStatus);
      const presentation = asRecord(row.presentation);
      const presTitle = presentation ? asString(presentation.title) : null;
      const argsStr = toolArgs ? ` args=${compactJson(toolArgs, detailed ? 400 : 140)}` : "";
      const approvalStr = approval ? ` [${approval}]` : "";
      let line = `- [tool:${status}${approvalStr}${timing}] ${presTitle ?? toolName}${argsStr}`;
      if (detailed && output.trim().length > 0) {
        line += `\n  result: ${clipTailOnly(output, isPending ? TOOL_OUTPUT_TAIL_CHARS : 600).replace(/\n/g, " ")}`;
      }
      return {
        line,
        inProgress: isPending
          ? {
              kind: "tool",
              label: presTitle ?? toolName,
              detail: toolArgs ? compactJson(toolArgs, 140) : null,
              elapsedMs,
            }
          : null,
        changedPath: null,
      };
    }
    case "file-change": {
      const change = asRecord(row.change);
      const filePath = change ? asString(change.path) : null;
      const kind = change ? asString(change.kind) : null;
      const stats = change ? asRecord(change.diffStats) : null;
      const added = stats ? (asNumber(stats.added) ?? 0) : 0;
      const removed = stats ? (asNumber(stats.removed) ?? 0) : 0;
      const pathStr = filePath ?? "(unknown file)";
      return {
        line: `- [file-change:${status}${timing}] ${kind ?? "edit"} ${pathStr} (+${added}/-${removed})`,
        inProgress: isPending
          ? {
              kind: "file-change",
              label: `Editing ${pathStr}`,
              detail: kind,
              elapsedMs,
            }
          : null,
        changedPath: filePath,
      };
    }
    case "file-read": {
      const filePath = asString(row.path) ?? "(unknown file)";
      return {
        line: `- [file-read:${status}${timing}] ${filePath}`,
        inProgress: isPending
          ? { kind: "file-read", label: `Reading ${filePath}`, detail: null, elapsedMs }
          : null,
        changedPath: null,
      };
    }
    case "search": {
      const query = asString(row.query) ?? "";
      const path = asString(row.path);
      return {
        line: `- [search:${status}${timing}] "${query}"${path ? ` in ${path}` : ""}`,
        inProgress: isPending
          ? { kind: "search", label: `Searching "${query}"`, detail: path, elapsedMs }
          : null,
        changedPath: null,
      };
    }
    case "web-search": {
      const queries = asArray(row.queries).filter((q): q is string => typeof q === "string");
      return {
        line: `- [web-search:${status}${timing}] ${queries.join(", ")}`,
        inProgress: isPending
          ? { kind: "web-search", label: `Web search: ${queries[0] ?? ""}`, detail: null, elapsedMs }
          : null,
        changedPath: null,
      };
    }
    case "web-fetch": {
      const url = asString(row.url) ?? "";
      return {
        line: `- [web-fetch:${status}${timing}] ${url}`,
        inProgress: isPending
          ? { kind: "web-fetch", label: `Fetching ${url}`, detail: null, elapsedMs }
          : null,
        changedPath: null,
      };
    }
    case "plan-steps": {
      const steps = asArray(row.steps)
        .map((s) => asRecord(s))
        .filter((s): s is GenericRecord => s !== null);
      const formatted = steps
        .map((s) => `[${asString(s.status) ?? "?"}] ${asString(s.step) ?? ""}`)
        .join("; ");
      return {
        line: `- [plan:${status}] ${clipPreservingTail(formatted, 600)}`,
        inProgress: null,
        changedPath: null,
      };
    }
    case "delegation": {
      const subagentType = asString(row.subagentType) ?? asString(row.toolName) ?? "subagent";
      const description = asString(row.description) ?? "";
      const output = asString(row.output) ?? "";
      const childRows = asArray(row.childRows);
      const pendingChildren = childRows.filter((c) => asRecord(c)?.status === "pending").length;
      let line = `- [subagent:${status}${timing}] ${subagentType}${description ? `: ${description}` : ""} (nested rows: ${childRows.length}, running: ${pendingChildren})`;
      if (detailed && output.trim().length > 0) {
        line += `\n  output: ${clipTailOnly(output, 800).replace(/\n/g, " ")}`;
      }
      return {
        line,
        inProgress: isPending
          ? {
              kind: "delegation",
              label: `${subagentType}${description ? `: ${description}` : ""}`,
              detail: pendingChildren > 0 ? `${pendingChildren} nested actions running` : null,
              elapsedMs,
            }
          : null,
        changedPath: null,
      };
    }
    case "workflow": {
      const workflowName = asString(row.workflowName) ?? asString(row.description) ?? "workflow";
      const taskStatus = asString(row.taskStatus) ?? status;
      const summary = asString(row.summary);
      const error = asString(row.error);
      let line = `- [workflow:${taskStatus}${timing}] ${workflowName}`;
      if (summary) line += ` — ${clipPreservingTail(summary, 300)}`;
      if (error) line += ` (error: ${clipPreservingTail(error, 200)})`;
      return {
        line,
        inProgress:
          isPending || taskStatus === "running"
            ? { kind: "workflow", label: workflowName, detail: summary, elapsedMs }
            : null,
        changedPath: null,
      };
    }
    case "approval": {
      const lifecycle = asString(row.lifecycle) ?? status;
      const target = asRecord(row.target);
      const toolName = target ? asString(target.toolName) : null;
      const reason = asString(row.statusReason);
      return {
        line: `- [approval:${lifecycle}] ${toolName ?? "action"}${reason ? ` (${reason})` : ""}`,
        inProgress:
          lifecycle === "pending" || lifecycle === "waiting"
            ? {
                kind: "approval",
                label: `Waiting for approval: ${toolName ?? "action"}`,
                detail: reason,
                elapsedMs,
              }
            : null,
        changedPath: null,
      };
    }
    case "question": {
      const lifecycle = asString(row.lifecycle) ?? status;
      const questions = asArray(row.questions)
        .map((q) => asString(asRecord(q)?.question))
        .filter((q): q is string => q !== null);
      return {
        line: `- [question:${lifecycle}] ${questions.join(" | ")}`,
        inProgress:
          lifecycle === "pending"
            ? {
                kind: "question",
                label: "Waiting for user answer",
                detail: questions[0] ?? null,
                elapsedMs,
              }
            : null,
        changedPath: null,
      };
    }
    default: {
      const presentation = asRecord(row.presentation);
      const title = presentation ? asString(presentation.title) : null;
      return {
        line: `- [${workKind}:${status}${timing}] ${title ?? ""}`.trim(),
        inProgress: isPending
          ? { kind: workKind, label: title ?? workKind, detail: null, elapsedMs }
          : null,
        changedPath: null,
      };
    }
  }
}

function walkTimelineRows(
  rows: readonly unknown[],
  now: number,
  state: {
    maxSeq: number;
    inProgressItems: LiveActivityItem[];
    changedFiles: Set<string>;
    activeTurnStartedAt: number | null;
  },
): void {
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const seqEnd = asNumber(row.sourceSeqEnd);
    if (seqEnd !== null && seqEnd > state.maxSeq) {
      state.maxSeq = seqEnd;
    }
    const kind = asString(row.kind);
    if (kind === "turn") {
      const status = asString(row.status);
      const startedAt = asNumber(row.startedAt);
      if (status === "pending" && startedAt !== null) {
        state.activeTurnStartedAt = startedAt;
      }
      const children = asArray(row.children);
      walkTimelineRows(children, now, state);
      continue;
    }
    if (kind === "work") {
      const summary = summarizeWorkRow(row, now, false);
      if (summary.inProgress) {
        state.inProgressItems.push(summary.inProgress);
      }
      if (summary.changedPath) {
        state.changedFiles.add(summary.changedPath);
      }
      if (asString(row.workKind) === "delegation") {
        const nested = asArray(row.childRows);
        if (nested.length > 0) {
          walkTimelineRows(nested, now, state);
        }
      }
      continue;
    }
    if (kind === "system") {
      const status = asString(row.status);
      const opKind = asString(row.operationKind);
      if (status === "pending" && opKind === "reasoning") {
        const startedAt = asNumber(row.startedAt);
        const elapsedMs = startedAt !== null && now >= startedAt ? now - startedAt : null;
        const detail = asString(row.detail);
        state.inProgressItems.push({
          kind: "reasoning",
          label: asString(row.title) ?? "Thinking",
          detail: detail ? clipTailOnly(detail, 180) : null,
          elapsedMs,
        });
      }
    }
  }
}

function formatTurnRows(rows: readonly unknown[], now: number, detailed: boolean): string[] {
  const lines: string[] = [];
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const kind = asString(row.kind);
    if (kind === "conversation") {
      const role = asString(row.role) ?? "message";
      const text = asString(row.text) ?? "";
      const limit = detailed ? MESSAGE_MAX_CHARS : PRIOR_MESSAGE_MAX_CHARS;
      if (text.trim().length > 0) {
        lines.push(`[${role.toUpperCase()}]: ${clipPreservingTail(text, limit)}`);
      }
      continue;
    }
    if (kind === "work") {
      const summary = summarizeWorkRow(row, now, detailed);
      if (detailed || asString(row.workKind) === "file-change" || asString(row.status) === "error") {
        lines.push(summary.line);
      }
      continue;
    }
    if (kind === "system") {
      const sysKind = asString(row.systemKind);
      const opKind = asString(row.operationKind);
      const title = asString(row.title) ?? "";
      const detail = asString(row.detail);
      if (sysKind === "error") {
        lines.push(`- [system:error] ${title}${detail ? `: ${clipPreservingTail(detail, 400)}` : ""}`);
      } else if (detailed && opKind === "reasoning" && detail) {
        lines.push(`- [reasoning] ${clipTailOnly(detail, 1_000)}`);
      } else if (detailed && (opKind === "warning" || opKind === "compaction" || opKind === "thread-interrupted")) {
        lines.push(`- [system:${opKind}] ${title}${detail ? `: ${clipPreservingTail(detail, 300)}` : ""}`);
      }
    }
  }
  return lines;
}

function formatRecentRawEvents(events: readonly unknown[], afterSeq: number): string {
  const relevant = events
    .map((e) => asRecord(e))
    .filter((e): e is GenericRecord => e !== null)
    .filter((e) => (asNumber(e.seq) ?? 0) > afterSeq)
    .sort((a, b) => (asNumber(a.seq) ?? 0) - (asNumber(b.seq) ?? 0));

  if (relevant.length === 0) {
    return "";
  }

  const lines: string[] = [];
  const deltaBuffers = new Map<string, { label: string; text: string }>();

  const flushDeltas = () => {
    for (const { label, text } of deltaBuffers.values()) {
      if (text.trim().length > 0) {
        lines.push(`- [live:${label}] ${clipTailOnly(text, 1_200)}`);
      }
    }
    deltaBuffers.clear();
  };

  for (const row of relevant) {
    const type = asString(row.type) ?? "";
    const event = asRecord(row.event) ?? asRecord(row.data) ?? row;
    if (
      type === "item/agentMessage/delta" ||
      type === "item/commandExecution/outputDelta" ||
      type === "item/reasoning/summaryTextDelta" ||
      type === "item/reasoning/textDelta" ||
      type === "item/plan/delta"
    ) {
      const itemId = asString(event.itemId) ?? type;
      const delta = asString(event.delta) ?? asString(event.text) ?? "";
      const key = `${type}:${itemId}`;
      const existing = deltaBuffers.get(key) ?? { label: type, text: "" };
      existing.text += delta;
      deltaBuffers.set(key, existing);
      continue;
    }

    flushDeltas();

    if (
      type === "item/started" ||
      type === "item/completed" ||
      type === "item/toolCall/progress" ||
      type === "item/backgroundTask/progress" ||
      type === "item/backgroundTask/completed" ||
      type === "item/delegation/progress" ||
      type === "turn/started" ||
      type === "turn/plan/updated" ||
      type === "provider/error" ||
      type === "system/error"
    ) {
      lines.push(`- [event#${asNumber(row.seq) ?? "?"} ${type}] ${compactJson(event, 400)}`);
    }
  }
  flushDeltas();

  return lines.length > 0 ? clipTailOnly(lines.join("\n"), 4_000) : "";
}

export async function collectLiveThreadSnapshot(
  sdk: PluginBbSdk,
  threadId: string,
  options?: { signal?: AbortSignal; now?: number },
): Promise<LiveThreadSnapshot> {
  const now = options?.now ?? Date.now();
  const signal = options?.signal;

  const [
    threadRaw,
    timelineRaw,
    headStateRaw,
    backgroundTasksRaw,
    interactionsRaw,
    childThreadsRaw,
    recentEventsRaw,
  ] = await Promise.all([
    sdk.threads.get({ threadId, ...(signal ? { signal } : {}) }),
    sdk.threads
      .timeline({ threadId, includeNestedRows: "true", ...(signal ? { signal } : {}) })
      .catch(() => null),
    sdk.threads
      .experimental_headState({ threadId, ...(signal ? { signal } : {}) })
      .catch(() => null),
    sdk.threads.experimental_backgroundTasks
      .list({ threadId, ...(signal ? { signal } : {}) })
      .catch(() => null),
    sdk.threads.interactions
      .list({ threadId, ...(signal ? { signal } : {}) })
      .catch(() => null),
    sdk.threads
      .list({ parentThreadId: threadId, limit: 20, ...(signal ? { signal } : {}) })
      .catch(() => []),
    sdk.threads.events
      .list({ threadId, order: "desc", limit: "100", ...(signal ? { signal } : {}) })
      .catch(() => []),
  ]);

  const threadRec = asRecord(threadRaw) ?? {};
  const title = asString(threadRec.title) ?? threadId;
  const status = asString(threadRec.status) ?? "unknown";
  const providerId = asString(threadRec.providerId) ?? "unknown";
  const model = extractThreadModel(threadRec);
  const projectId = asString(threadRec.projectId) ?? "proj_personal";
  const environmentId = asString(threadRec.environmentId);

  const timelineRec = asRecord(timelineRaw);
  const topRows = asArray(timelineRec?.rows);

  const walkState = {
    maxSeq: 0,
    inProgressItems: [] as LiveActivityItem[],
    changedFiles: new Set<string>(),
    activeTurnStartedAt: null as number | null,
  };
  walkTimelineRows(topRows, now, walkState);

  const rawEvents = asArray(recentEventsRaw);
  const newestEventSeq = rawEvents.reduce<number>((max, item) => {
    const seq = asNumber(asRecord(item)?.seq) ?? 0;
    return seq > max ? seq : max;
  }, 0);
  const latestSeq = Math.max(walkState.maxSeq, newestEventSeq);

  const interactions = asArray(
    asRecord(interactionsRaw)?.interactions ?? interactionsRaw,
  )
    .map((item) => asRecord(item))
    .filter((item): item is GenericRecord => item !== null)
    .filter((item) => {
      const s = asString(item.status);
      return s === null || s === "pending";
    });

  const bgTasks = asArray(asRecord(backgroundTasksRaw)?.tasks ?? backgroundTasksRaw)
    .map((item) => asRecord(item))
    .filter((item): item is GenericRecord => item !== null);

  const childThreads = asArray(childThreadsRaw)
    .map((item) => asRecord(item))
    .filter((item): item is GenericRecord => item !== null);
  const activeChildThreads = childThreads.filter((child) => {
    const s = asString(child.status);
    return s === "active" || s === "starting";
  });

  if (walkState.activeTurnStartedAt === null && (status === "active" || status === "starting")) {
    for (const ev of rawEvents) {
      const rec = asRecord(ev);
      if (asString(rec?.type) === "turn/started") {
        const ts = asNumber(rec?.createdAt);
        if (ts !== null) {
          walkState.activeTurnStartedAt = ts;
          break;
        }
      }
    }
    if (walkState.activeTurnStartedAt === null) {
      let maxItemElapsed: number | null = null;
      for (const item of walkState.inProgressItems) {
        if (item.elapsedMs !== null && (maxItemElapsed === null || item.elapsedMs > maxItemElapsed)) {
          maxItemElapsed = item.elapsedMs;
        }
      }
      if (maxItemElapsed !== null) {
        walkState.activeTurnStartedAt = now - maxItemElapsed;
      }
    }
  }

  const currentTurnElapsedMs =
    walkState.activeTurnStartedAt !== null && now >= walkState.activeTurnStartedAt
      ? now - walkState.activeTurnStartedAt
      : null;

  const activity: LiveActivitySummary = {
    threadId,
    title,
    status,
    providerId,
    model,
    currentTurnElapsedMs,
    inProgressItems: walkState.inProgressItems.slice(0, 12),
    pendingInteractionsCount: interactions.length,
    backgroundTasksCount: bgTasks.length,
    activeChildThreadsCount: activeChildThreads.length,
    filesChangedCount: walkState.changedFiles.size,
    latestSeq,
    capturedAt: now,
  };

  const sections: string[] = [];

  sections.push(
    [
      "=== LIVE THREAD HEADER ===",
      `Thread ID: ${threadId}`,
      `Title: ${title}`,
      `Status: ${status}`,
      `Provider: ${providerId}${model ? ` (${model})` : ""}`,
      `Current turn elapsed: ${currentTurnElapsedMs !== null ? formatDuration(currentTurnElapsedMs) : "n/a (not currently in a running turn)"}`,
      `Latest event seq: ${latestSeq}`,
      `Files changed so far: ${walkState.changedFiles.size}${walkState.changedFiles.size > 0 ? ` (${[...walkState.changedFiles].slice(0, 20).join(", ")})` : ""}`,
    ].join("\n"),
  );

  if (interactions.length > 0) {
    const lines = interactions.map((item) => {
      const kind = asString(item.kind) ?? "interaction";
      const payload = asRecord(item.payload);
      const reason = payload ? asString(payload.reason) : null;
      return `- [${kind}] id=${asString(item.id) ?? "?"}${reason ? ` reason=${reason}` : ""} payload=${compactJson(payload ?? item, 400)}`;
    });
    sections.push(`=== PENDING INTERACTIONS (BLOCKING TURN) ===\n${lines.join("\n")}`);
  }

  if (bgTasks.length > 0) {
    const lines = bgTasks.map((task) => {
      const desc = asString(task.description) ?? asString(task.label) ?? asString(task.itemId) ?? "task";
      const taskStatus = asString(task.status) ?? "running";
      return `- [${taskStatus}] ${desc}`;
    });
    sections.push(`=== RUNNING BACKGROUND TASKS ===\n${lines.join("\n")}`);
  }

  if (childThreads.length > 0) {
    const lines = childThreads.slice(0, 12).map((child) => {
      return `- [${asString(child.status) ?? "?"}] ${asString(child.id) ?? "?"}: ${asString(child.title) ?? "(untitled)"}`;
    });
    sections.push(`=== CHILD THREADS ===\n${lines.join("\n")}`);
  }

  const headStateRec = asRecord(headStateRaw);
  if (headStateRec) {
    const headLines: string[] = [];
    const goal = asRecord(headStateRec.goal);
    if (goal && asString(goal.text)) {
      headLines.push(`Goal: ${asString(goal.text)}`);
    }
    const todos = asArray(headStateRec.pendingTodos);
    if (todos.length > 0) {
      headLines.push(`Pending todos: ${compactJson(todos, 1_200)}`);
    }
    const usage = asRecord(headStateRec.contextWindowUsage);
    if (usage) {
      headLines.push(`Context usage: ${compactJson(usage, 200)}`);
    }
    if (headLines.length > 0) {
      sections.push(`=== THREAD HEAD STATE ===\n${headLines.join("\n")}`);
    }
  }

  if (walkState.inProgressItems.length > 0) {
    const lines = walkState.inProgressItems.map((item) => {
      const t = item.elapsedMs !== null ? ` (${formatDuration(item.elapsedMs)})` : "";
      return `- [${item.kind}${t}] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`;
    });
    sections.push(`=== CURRENTLY IN-PROGRESS ACTIVITY ===\n${lines.join("\n")}`);
  }

  if (topRows.length > 0) {
    const lastRow = asRecord(topRows[topRows.length - 1]);
    const hasTrailingTurn = lastRow !== null && asString(lastRow.kind) === "turn";
    const priorRows = hasTrailingTurn ? topRows.slice(0, -1) : topRows.slice(0, -3);
    const currentRows = hasTrailingTurn ? [topRows[topRows.length - 1]] : topRows.slice(-3);

    const priorLines: string[] = [];
    for (const raw of priorRows) {
      const rec = asRecord(raw);
      if (!rec) continue;
      if (asString(rec.kind) === "turn") {
        const turnLines = formatTurnRows(asArray(rec.children), now, false);
        if (turnLines.length > 0) {
          priorLines.push(
            `--- Turn (${asString(rec.status) ?? "completed"}) ---\n${turnLines.join("\n")}`,
          );
        }
      } else {
        priorLines.push(...formatTurnRows([rec], now, false));
      }
    }
    if (priorLines.length > 0) {
      sections.push(
        `=== PRIOR CONVERSATION ===\n${clipPreservingTail(priorLines.join("\n\n"), PRIOR_TURNS_BUDGET_CHARS)}`,
      );
    }

    const currentLines: string[] = [];
    for (const raw of currentRows) {
      const rec = asRecord(raw);
      if (!rec) continue;
      if (asString(rec.kind) === "turn") {
        const turnStatus = asString(rec.status) ?? "unknown";
        const turnStarted = asNumber(rec.startedAt);
        const turnElapsed =
          turnStatus === "pending" && turnStarted !== null && now >= turnStarted
            ? ` (elapsed ${formatDuration(now - turnStarted)})`
            : "";
        currentLines.push(
          `--- Latest Turn [${turnStatus}${turnElapsed}] ---\n${formatTurnRows(asArray(rec.children), now, true).join("\n")}`,
        );
      } else {
        currentLines.push(...formatTurnRows([rec], now, true));
      }
    }
    if (currentLines.length > 0) {
      sections.push(
        `=== LATEST / CURRENT TURN (LIVE) ===\n${clipTailOnly(currentLines.join("\n"), CURRENT_TURN_BUDGET_CHARS)}`,
      );
    }
  }

  const trailingEvents = formatRecentRawEvents(
    rawEvents,
    topRows.length > 0 ? walkState.maxSeq : 0,
  );
  if (trailingEvents.length > 0) {
    sections.push(`=== NEWEST LIVE STREAM EVENTS ===\n${trailingEvents}`);
  }

  const promptContext = clipPreservingTail(sections.join("\n\n"), MAX_SNAPSHOT_CHARS);

  return {
    sourceThread: {
      id: threadId,
      title,
      status,
      providerId,
      model,
      projectId,
      environmentId,
    },
    activity,
    promptContext,
  };
}
