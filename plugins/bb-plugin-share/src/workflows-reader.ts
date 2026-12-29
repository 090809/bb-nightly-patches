import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { maskLocalPathsInString } from "./sanitize.js";
import type {
  PublicWorkflowCall,
  PublicWorkflowPhase,
  PublicWorkflowRun,
} from "./shared-types.js";

interface WorkflowRunDbRow {
  id: string;
  origin_thread_id: string;
  name: string;
  source: string;
  status: string;
  phase: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface WorkflowCallDbRow {
  id: string;
  run_id: string;
  call_index: number;
  options_json: string;
  resolved_model: string;
  status: string;
  child_thread_id: string | null;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
}

interface WorkflowWorkerDbRow {
  thread_id: string;
  run_id: string;
  call_id: string;
  origin_thread_id: string;
}

export interface WorkflowWorkerLink {
  threadId: string;
  originThreadId: string;
  runId: string;
  phase: string | null;
}

export interface WorkflowSubtreeData {
  runs: Record<string, PublicWorkflowRun>;
  workers: WorkflowWorkerLink[];
}

function parseMetaFromSource(
  source: string,
  mask: boolean,
): { description: string | null; phases: PublicWorkflowPhase[] } {
  let description: string | null = null;
  const phases: PublicWorkflowPhase[] = [];

  const metaMatch = /export\s+const\s+meta\s*=\s*\{([\s\S]*?)\};/.exec(source);
  if (!metaMatch) return { description, phases };
  const body = metaMatch[1] ?? "";

  const descMatch = /description\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(body);
  if (descMatch?.[2]) {
    description = maskLocalPathsInString(descMatch[2].replace(/\\"/g, '"'), mask);
  }

  const phasesBlock = /phases\s*:\s*\[([\s\S]*?)\]/.exec(body);
  if (phasesBlock?.[1]) {
    const entryPattern = /\{([\s\S]*?)\}/g;
    let m: RegExpExecArray | null;
    while ((m = entryPattern.exec(phasesBlock[1])) !== null) {
      const entry = m[1] ?? "";
      const titleMatch = /title\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(entry);
      if (!titleMatch?.[2]) continue;
      const detailMatch = /detail\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(entry);
      phases.push({
        title: maskLocalPathsInString(titleMatch[2], mask),
        detail: detailMatch?.[2]
          ? maskLocalPathsInString(detailMatch[2], mask)
          : null,
      });
    }
  }

  return { description, phases };
}

function parseCallOptions(
  optionsJson: string,
  callIndex: number,
  mask: boolean,
): { title: string; phase: string | null } {
  try {
    const parsed = JSON.parse(optionsJson) as Record<string, unknown>;
    const rawTitle =
      typeof parsed.title === "string" && parsed.title.trim() !== ""
        ? parsed.title.trim()
        : `Worker #${callIndex + 1}`;
    const rawPhase =
      typeof parsed.phase === "string" && parsed.phase.trim() !== ""
        ? parsed.phase.trim()
        : null;
    return {
      title: maskLocalPathsInString(rawTitle, mask),
      phase: rawPhase ? maskLocalPathsInString(rawPhase, mask) : null,
    };
  } catch {
    return { title: `Worker #${callIndex + 1}`, phase: null };
  }
}

export class WorkflowsReader {
  constructor(private readonly dbPath: string) {}

  readForOriginThreads(
    originThreadIds: readonly string[],
    maskLocalPaths: boolean,
  ): WorkflowSubtreeData {
    if (originThreadIds.length === 0 || !existsSync(this.dbPath)) {
      return { runs: {}, workers: [] };
    }

    let db: Database.Database | null = null;
    try {
      db = new Database(this.dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 1000,
      });

      const placeholders = originThreadIds.map(() => "?").join(", ");
      const runRows = db
        .prepare(
          `SELECT id, origin_thread_id, name, source, status, phase, error, created_at, started_at, finished_at
           FROM workflow_runs
           WHERE origin_thread_id IN (${placeholders})
           ORDER BY created_at ASC`,
        )
        .all(...originThreadIds) as WorkflowRunDbRow[];

      if (runRows.length === 0) {
        return { runs: {}, workers: [] };
      }

      const runIds = runRows.map((r) => r.id);
      const runPlaceholders = runIds.map(() => "?").join(", ");

      const callRows = db
        .prepare(
          `SELECT id, run_id, call_index, options_json, resolved_model, status, child_thread_id, error, started_at, finished_at
           FROM workflow_calls
           WHERE run_id IN (${runPlaceholders})
           ORDER BY call_index ASC`,
        )
        .all(...runIds) as WorkflowCallDbRow[];

      const workerRows = db
        .prepare(
          `SELECT thread_id, run_id, call_id, origin_thread_id
           FROM workflow_workers
           WHERE run_id IN (${runPlaceholders})`,
        )
        .all(...runIds) as WorkflowWorkerDbRow[];

      const callsByRun = new Map<string, PublicWorkflowCall[]>();
      const callPhaseById = new Map<string, string | null>();
      const callByThreadId = new Map<string, { runId: string; phase: string | null }>();

      for (const row of callRows) {
        const opts = parseCallOptions(row.options_json, row.call_index, maskLocalPaths);
        const call: PublicWorkflowCall = {
          id: row.id,
          callIndex: row.call_index,
          title: opts.title,
          phase: opts.phase,
          status: row.status,
          model: row.resolved_model || null,
          childThreadId: row.child_thread_id,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          error: row.error
            ? maskLocalPathsInString(row.error, maskLocalPaths)
            : null,
        };
        const list = callsByRun.get(row.run_id) ?? [];
        list.push(call);
        callsByRun.set(row.run_id, list);
        callPhaseById.set(row.id, opts.phase);
        if (row.child_thread_id) {
          callByThreadId.set(row.child_thread_id, {
            runId: row.run_id,
            phase: opts.phase,
          });
        }
      }

      const runs: Record<string, PublicWorkflowRun> = {};
      const runOriginById = new Map<string, string>();
      for (const row of runRows) {
        runOriginById.set(row.id, row.origin_thread_id);
        const parsedMeta = parseMetaFromSource(row.source, maskLocalPaths);
        const calls = callsByRun.get(row.id) ?? [];
        const phases =
          parsedMeta.phases.length > 0
            ? parsedMeta.phases
            : [...new Set(calls.map((c) => c.phase).filter((p): p is string => p !== null))].map(
                (title) => ({ title, detail: null }),
              );

        runs[row.id] = {
          id: row.id,
          name: maskLocalPathsInString(row.name, maskLocalPaths),
          description: parsedMeta.description,
          status: row.status,
          phase: row.phase
            ? maskLocalPathsInString(row.phase, maskLocalPaths)
            : null,
          phases,
          createdAt: row.created_at,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          error: row.error
            ? maskLocalPathsInString(row.error, maskLocalPaths)
            : null,
          calls,
        };
      }

      const workers: WorkflowWorkerLink[] = [];
      const seenWorkerThreads = new Set<string>();
      for (const w of workerRows) {
        if (!w.thread_id || seenWorkerThreads.has(w.thread_id)) continue;
        seenWorkerThreads.add(w.thread_id);
        workers.push({
          threadId: w.thread_id,
          originThreadId: w.origin_thread_id,
          runId: w.run_id,
          phase: callPhaseById.get(w.call_id) ?? null,
        });
      }
      for (const [threadId, info] of callByThreadId) {
        if (seenWorkerThreads.has(threadId)) continue;
        const originThreadId = runOriginById.get(info.runId);
        if (!originThreadId) continue;
        seenWorkerThreads.add(threadId);
        workers.push({
          threadId,
          originThreadId,
          runId: info.runId,
          phase: info.phase,
        });
      }

      return { runs, workers };
    } catch {
      return { runs: {}, workers: [] };
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
}
