import type Database from "better-sqlite3";
import type {
  ThreadReviewOutcome,
  ThreadReviewRecord,
  ThreadReviewState,
} from "./contract.js";

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS thread_review_state (
    thread_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('needs_close', 'done')),
    answered_at INTEGER NOT NULL,
    done_at INTEGER,
    last_outcome TEXT NOT NULL CHECK (last_outcome IN ('completed', 'failed', 'manual')),
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_thread_review_state_status_answered
    ON thread_review_state (state, answered_at DESC)`,
  `CREATE TABLE IF NOT EXISTS thread_review_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

interface RawRow {
  thread_id: string;
  state: ThreadReviewState;
  answered_at: number;
  done_at: number | null;
  last_outcome: ThreadReviewOutcome;
  updated_at: number;
}

function toRecord(row: RawRow): ThreadReviewRecord {
  return {
    threadId: row.thread_id,
    state: row.state,
    answeredAt: row.answered_at,
    doneAt: row.done_at,
    lastOutcome: row.last_outcome,
    updatedAt: row.updated_at,
  };
}

export interface ThreadReviewStore {
  get(threadId: string): ThreadReviewRecord | null;
  getByThreadIds(threadIds: readonly string[]): Record<string, ThreadReviewRecord | null>;
  list(state?: ThreadReviewState): ThreadReviewRecord[];
  countOpen(): number;
  recordAnswer(
    threadId: string,
    answeredAt: number,
    outcome: Exclude<ThreadReviewOutcome, "manual">,
    now?: number,
  ): ThreadReviewRecord;
  seedOpenIfAbsent(
    threadId: string,
    answeredAt: number,
    outcome: Exclude<ThreadReviewOutcome, "manual">,
    now?: number,
  ): boolean;
  markDone(threadId: string, now?: number): ThreadReviewRecord;
  markManyDone(threadIds: readonly string[], now?: number): number;
  reopen(threadId: string, now?: number): ThreadReviewRecord;
  markArchived(threadId: string, now?: number): boolean;
  remove(threadId: string): boolean;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export function createThreadReviewStore(
  db: Database.Database,
  migrate: (db: Database.Database, statements: string[]) => void,
): ThreadReviewStore {
  migrate(db, MIGRATIONS);

  const selectOneStmt = db.prepare<[string], RawRow>(
    `SELECT thread_id, state, answered_at, done_at, last_outcome, updated_at
     FROM thread_review_state
     WHERE thread_id = ?`,
  );

  const selectAllStmt = db.prepare<[], RawRow>(
    `SELECT thread_id, state, answered_at, done_at, last_outcome, updated_at
     FROM thread_review_state
     ORDER BY answered_at DESC`,
  );

  const selectByStateStmt = db.prepare<[ThreadReviewState], RawRow>(
    `SELECT thread_id, state, answered_at, done_at, last_outcome, updated_at
     FROM thread_review_state
     WHERE state = ?
     ORDER BY answered_at DESC`,
  );

  const countOpenStmt = db.prepare<[], { total: number }>(
    `SELECT COUNT(*) AS total FROM thread_review_state WHERE state = 'needs_close'`,
  );

  const upsertAnswerStmt = db.prepare(
    `INSERT INTO thread_review_state (thread_id, state, answered_at, done_at, last_outcome, updated_at)
     VALUES (?, 'needs_close', ?, NULL, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       state = 'needs_close',
       answered_at = excluded.answered_at,
       done_at = NULL,
       last_outcome = excluded.last_outcome,
       updated_at = excluded.updated_at`,
  );

  const insertIfAbsentStmt = db.prepare(
    `INSERT OR IGNORE INTO thread_review_state (thread_id, state, answered_at, done_at, last_outcome, updated_at)
     VALUES (?, 'needs_close', ?, NULL, ?, ?)`,
  );

  const upsertDoneStmt = db.prepare(
    `INSERT INTO thread_review_state (thread_id, state, answered_at, done_at, last_outcome, updated_at)
     VALUES (?, 'done', ?, ?, 'manual', ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       state = 'done',
       done_at = excluded.done_at,
       updated_at = excluded.updated_at`,
  );

  const upsertReopenStmt = db.prepare(
    `INSERT INTO thread_review_state (thread_id, state, answered_at, done_at, last_outcome, updated_at)
     VALUES (?, 'needs_close', ?, NULL, 'manual', ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       state = 'needs_close',
       done_at = NULL,
       updated_at = excluded.updated_at`,
  );

  const markArchivedStmt = db.prepare(
    `UPDATE thread_review_state
     SET state = 'done', done_at = ?, updated_at = ?
     WHERE thread_id = ? AND state = 'needs_close'`,
  );

  const deleteStmt = db.prepare(`DELETE FROM thread_review_state WHERE thread_id = ?`);

  const getMetaStmt = db.prepare<[string], { value: string }>(
    `SELECT value FROM thread_review_meta WHERE key = ?`,
  );
  const setMetaStmt = db.prepare(
    `INSERT INTO thread_review_meta (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );

  const markManyDoneTx = db.transaction((threadIds: readonly string[], now: number): number => {
    let updated = 0;
    for (const threadId of threadIds) {
      const result = upsertDoneStmt.run(threadId, now, now, now);
      if (result.changes > 0) updated += 1;
    }
    return updated;
  });

  return {
    get(threadId) {
      const row = selectOneStmt.get(threadId);
      return row ? toRecord(row) : null;
    },

    getByThreadIds(threadIds) {
      const out: Record<string, ThreadReviewRecord | null> = {};
      if (threadIds.length === 0) return out;
      const unique = Array.from(new Set(threadIds));
      for (const id of unique) out[id] = null;

      // Chunk to stay comfortably below SQLite parameter limits.
      const chunkSize = 200;
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const stmt = db.prepare<string[], RawRow>(
          `SELECT thread_id, state, answered_at, done_at, last_outcome, updated_at
           FROM thread_review_state
           WHERE thread_id IN (${placeholders})`,
        );
        for (const row of stmt.all(...chunk)) {
          out[row.thread_id] = toRecord(row);
        }
      }
      return out;
    },

    list(state) {
      const rows = state === undefined ? selectAllStmt.all() : selectByStateStmt.all(state);
      return rows.map(toRecord);
    },

    countOpen() {
      return countOpenStmt.get()?.total ?? 0;
    },

    recordAnswer(threadId, answeredAt, outcome, now = Date.now()) {
      upsertAnswerStmt.run(threadId, answeredAt, outcome, now);
      return {
        threadId,
        state: "needs_close",
        answeredAt,
        doneAt: null,
        lastOutcome: outcome,
        updatedAt: now,
      };
    },

    seedOpenIfAbsent(threadId, answeredAt, outcome, now = Date.now()) {
      const res = insertIfAbsentStmt.run(threadId, answeredAt, outcome, now);
      return res.changes > 0;
    },

    markDone(threadId, now = Date.now()) {
      upsertDoneStmt.run(threadId, now, now, now);
      const saved = selectOneStmt.get(threadId);
      if (!saved) {
        return {
          threadId,
          state: "done",
          answeredAt: now,
          doneAt: now,
          lastOutcome: "manual",
          updatedAt: now,
        };
      }
      return toRecord(saved);
    },

    markManyDone(threadIds, now = Date.now()) {
      if (threadIds.length === 0) return 0;
      return markManyDoneTx(Array.from(new Set(threadIds)), now);
    },

    reopen(threadId, now = Date.now()) {
      upsertReopenStmt.run(threadId, now, now);
      const saved = selectOneStmt.get(threadId);
      if (!saved) {
        return {
          threadId,
          state: "needs_close",
          answeredAt: now,
          doneAt: null,
          lastOutcome: "manual",
          updatedAt: now,
        };
      }
      return toRecord(saved);
    },

    markArchived(threadId, now = Date.now()) {
      return markArchivedStmt.run(now, now, threadId).changes > 0;
    },

    remove(threadId) {
      return deleteStmt.run(threadId).changes > 0;
    },

    getMeta(key) {
      return getMetaStmt.get(key)?.value ?? null;
    },

    setMeta(key, value) {
      setMetaStmt.run(key, value);
    },
  };
}
