import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { btwEntryStatusSchema, type BtwEntry } from "./contract.js";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

export const MAX_ENTRIES_PER_THREAD = 50;

interface BtwEntryRow {
  id: string;
  source_thread_id: string;
  question: string;
  answer: string;
  status: string;
  error_message: string | null;
  provider_id: string | null;
  model: string | null;
  snapshot_seq: number;
  snapshot_status: string;
  created_at: number;
  completed_at: number | null;
  duration_ms: number | null;
}

export const BTW_STORAGE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS btw_entries (
    id TEXT PRIMARY KEY,
    source_thread_id TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error_message TEXT,
    provider_id TEXT,
    model TEXT,
    snapshot_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_status TEXT NOT NULL DEFAULT 'unknown',
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    duration_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS btw_entries_source_created_idx
    ON btw_entries(source_thread_id, created_at DESC);`,
];

function rowToEntry(row: BtwEntryRow): BtwEntry {
  const parsedStatus = btwEntryStatusSchema.safeParse(row.status);
  return {
    id: row.id,
    sourceThreadId: row.source_thread_id,
    question: row.question,
    answer: row.answer,
    status: parsedStatus.success ? parsedStatus.data : "error",
    errorMessage: row.error_message,
    providerId: row.provider_id,
    model: row.model,
    snapshotSeq: row.snapshot_seq,
    snapshotStatus: row.snapshot_status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    durationMs: row.duration_ms,
  };
}

export class BtwStorage {
  constructor(private readonly db: PluginDatabase) {}

  failStaleRunningEntries(now: number): number {
    const result = this.db
      .prepare(
        `UPDATE btw_entries
         SET status = 'error',
             error_message = 'Interrupted by plugin reload or server restart',
             completed_at = ?,
             duration_ms = CASE WHEN ? >= created_at THEN ? - created_at ELSE 0 END
         WHERE status = 'running'`,
      )
      .run(now, now, now);
    return Number(result.changes ?? 0);
  }

  insertRunning(entry: {
    id: string;
    sourceThreadId: string;
    question: string;
    providerId: string | null;
    model: string | null;
    snapshotSeq: number;
    snapshotStatus: string;
    createdAt: number;
  }): BtwEntry {
    this.db
      .prepare(
        `INSERT INTO btw_entries (
          id, source_thread_id, question, answer, status, error_message,
          provider_id, model, snapshot_seq, snapshot_status, created_at, completed_at, duration_ms
        ) VALUES (?, ?, ?, '', 'running', NULL, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        entry.id,
        entry.sourceThreadId,
        entry.question,
        entry.providerId,
        entry.model,
        entry.snapshotSeq,
        entry.snapshotStatus,
        entry.createdAt,
      );
    this.pruneOldEntries(entry.sourceThreadId);
    return {
      ...entry,
      answer: "",
      status: "running",
      errorMessage: null,
      completedAt: null,
      durationMs: null,
    };
  }

  markCompleted(args: {
    id: string;
    answer: string;
    providerId: string | null;
    model: string | null;
    completedAt: number;
    durationMs: number;
  }): BtwEntry | null {
    this.db
      .prepare(
        `UPDATE btw_entries
         SET status = 'completed',
             answer = ?,
             error_message = NULL,
             provider_id = COALESCE(?, provider_id),
             model = COALESCE(?, model),
             completed_at = ?,
             duration_ms = ?
         WHERE id = ?`,
      )
      .run(
        args.answer,
        args.providerId,
        args.model,
        args.completedAt,
        args.durationMs,
        args.id,
      );
    return this.getById(args.id);
  }

  markError(args: {
    id: string;
    errorMessage: string;
    completedAt: number;
    durationMs: number;
  }): BtwEntry | null {
    this.db
      .prepare(
        `UPDATE btw_entries
         SET status = 'error',
             error_message = ?,
             completed_at = ?,
             duration_ms = ?
         WHERE id = ?`,
      )
      .run(args.errorMessage, args.completedAt, args.durationMs, args.id);
    return this.getById(args.id);
  }

  getById(id: string): BtwEntry | null {
    const row = this.db
      .prepare("SELECT * FROM btw_entries WHERE id = ?")
      .get(id) as BtwEntryRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  listByThread(sourceThreadId: string, limit = MAX_ENTRIES_PER_THREAD): BtwEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM btw_entries
         WHERE source_thread_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(sourceThreadId, limit) as BtwEntryRow[];
    return rows.map(rowToEntry).reverse();
  }

  clearThread(sourceThreadId: string): number {
    const result = this.db
      .prepare("DELETE FROM btw_entries WHERE source_thread_id = ?")
      .run(sourceThreadId);
    return Number(result.changes ?? 0);
  }

  private pruneOldEntries(sourceThreadId: string): void {
    this.db
      .prepare(
        `DELETE FROM btw_entries
         WHERE source_thread_id = ?
           AND id NOT IN (
             SELECT id FROM btw_entries
             WHERE source_thread_id = ?
             ORDER BY created_at DESC
             LIMIT ?
           )`,
      )
      .run(sourceThreadId, sourceThreadId, MAX_ENTRIES_PER_THREAD);
  }
}
