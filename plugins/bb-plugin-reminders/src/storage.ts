import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  reminderActionSchema,
  reminderChannelSchema,
  reminderOriginSchema,
  reminderStatusSchema,
  type Reminder,
  type ReminderAction,
  type ReminderChannel,
  type ReminderCounts,
  type ReminderFilter,
  type ReminderOrigin,
} from "./contract.js";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

interface ReminderRow {
  id: string;
  title: string;
  body: string;
  due_at: number;
  status: string;
  action: string;
  thread_id: string | null;
  thread_title: string | null;
  origin: string;
  delivered_channels: string;
  woken_thread: number;
  error_message: string | null;
  created_at: number;
  updated_at: number;
  fired_at: number | null;
}

interface CountRow {
  status: string;
  count: number;
}

export const REMINDER_STORAGE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    thread_id TEXT,
    thread_title TEXT,
    origin TEXT NOT NULL DEFAULT 'ui',
    delivered_channels TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    fired_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS reminders_status_due_idx
    ON reminders(status, due_at ASC);
  CREATE INDEX IF NOT EXISTS reminders_thread_idx
    ON reminders(thread_id, due_at ASC);`,
  `ALTER TABLE reminders ADD COLUMN action TEXT NOT NULL DEFAULT 'notify';
  ALTER TABLE reminders ADD COLUMN woken_thread INTEGER NOT NULL DEFAULT 0;`,
];

function parseChannels(raw: string): ReminderChannel[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: ReminderChannel[] = [];
    for (const item of parsed) {
      const checked = reminderChannelSchema.safeParse(item);
      if (checked.success) result.push(checked.data);
    }
    return result;
  } catch {
    return [];
  }
}

function rowToReminder(row: ReminderRow): Reminder {
  const status = reminderStatusSchema.safeParse(row.status);
  const action = reminderActionSchema.safeParse(row.action);
  const origin = reminderOriginSchema.safeParse(row.origin);
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    dueAt: row.due_at,
    status: status.success ? status.data : "failed",
    action: action.success ? action.data : "notify",
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    origin: origin.success ? origin.data : "ui",
    deliveredChannels: parseChannels(row.delivered_channels),
    wokenThread: Boolean(row.woken_thread),
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    firedAt: row.fired_at,
  };
}

function generateReminderId(): string {
  return `rem_${randomBytes(6).toString("hex")}`;
}

export class ReminderStorage {
  constructor(private readonly db: PluginDatabase) {}

  create(input: {
    title: string;
    body: string;
    dueAt: number;
    action: ReminderAction;
    threadId: string | null;
    threadTitle: string | null;
    origin: ReminderOrigin;
    now: number;
  }): Reminder {
    const id = generateReminderId();
    this.db
      .prepare(
        `INSERT INTO reminders (
          id, title, body, due_at, status, action, thread_id, thread_title,
          origin, delivered_channels, woken_thread, error_message, created_at, updated_at, fired_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, '[]', 0, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.title,
        input.body,
        input.dueAt,
        input.action,
        input.threadId,
        input.threadTitle,
        input.origin,
        input.now,
        input.now,
      );
    return this.get(id)!;
  }

  get(id: string): Reminder | null {
    const row = this.db
      .prepare(`SELECT * FROM reminders WHERE id = ?`)
      .get(id) as ReminderRow | undefined;
    return row === undefined ? null : rowToReminder(row);
  }

  list(options: {
    status?: ReminderFilter;
    threadId?: string;
    limit?: number;
  }): Reminder[] {
    const filter = options.status ?? "all";
    const limit = options.limit ?? 100;
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter === "pending") {
      clauses.push(`status = 'pending'`);
    } else if (filter === "history") {
      clauses.push(`status != 'pending'`);
    }

    if (options.threadId !== undefined) {
      clauses.push(`thread_id = ?`);
      params.push(options.threadId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const orderBy =
      filter === "pending"
        ? `ORDER BY due_at ASC, created_at ASC`
        : filter === "history"
          ? `ORDER BY COALESCE(fired_at, updated_at) DESC, created_at DESC`
          : `ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC,
             CASE WHEN status = 'pending' THEN due_at ELSE -COALESCE(fired_at, updated_at) END ASC`;

    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM reminders ${where} ${orderBy} LIMIT ?`)
      .all(...params) as ReminderRow[];
    return rows.map(rowToReminder);
  }

  getCounts(threadId?: string): ReminderCounts {
    const rows = (
      threadId === undefined
        ? this.db
            .prepare(
              `SELECT status, COUNT(*) AS count FROM reminders GROUP BY status`,
            )
            .all()
        : this.db
            .prepare(
              `SELECT status, COUNT(*) AS count FROM reminders WHERE thread_id = ? GROUP BY status`,
            )
            .all(threadId)
    ) as CountRow[];

    const counts: ReminderCounts = {
      pending: 0,
      fired: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const row of rows) {
      if (row.status === "pending") counts.pending = row.count;
      else if (row.status === "fired") counts.fired = row.count;
      else if (row.status === "failed") counts.failed = row.count;
      else if (row.status === "cancelled") counts.cancelled = row.count;
    }
    return counts;
  }

  getNextPendingDueAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(due_at) AS next_due_at FROM reminders WHERE status = 'pending'`,
      )
      .get() as { next_due_at: number | null } | undefined;
    return row?.next_due_at ?? null;
  }

  listDuePending(nowMs: number, limit = 50): Reminder[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM reminders
         WHERE status = 'pending' AND due_at <= ?
         ORDER BY due_at ASC, created_at ASC
         LIMIT ?`,
      )
      .all(nowMs, limit) as ReminderRow[];
    return rows.map(rowToReminder);
  }

  markFired(
    id: string,
    input: {
      firedAt: number;
      deliveredChannels: readonly ReminderChannel[];
      wokenThread: boolean;
      errorMessage?: string | null;
      threadId?: string | null;
      updatedAt: number;
    },
  ): Reminder | null {
    const errorMessage = input.errorMessage ?? null;
    const wokenThread = input.wokenThread ? 1 : 0;
    const result =
      input.threadId === undefined
        ? this.db
            .prepare(
              `UPDATE reminders
               SET status = 'fired',
                   delivered_channels = ?,
                   woken_thread = ?,
                   error_message = ?,
                   fired_at = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(
              JSON.stringify(input.deliveredChannels),
              wokenThread,
              errorMessage,
              input.firedAt,
              input.updatedAt,
              id,
            )
        : this.db
            .prepare(
              `UPDATE reminders
               SET status = 'fired',
                   delivered_channels = ?,
                   woken_thread = ?,
                   error_message = ?,
                   thread_id = ?,
                   fired_at = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(
              JSON.stringify(input.deliveredChannels),
              wokenThread,
              errorMessage,
              input.threadId,
              input.firedAt,
              input.updatedAt,
              id,
            );
    if (Number(result.changes ?? 0) === 0) return null;
    return this.get(id);
  }

  markFailed(
    id: string,
    input: {
      firedAt: number;
      errorMessage: string;
      updatedAt: number;
    },
  ): Reminder | null {
    const result = this.db
      .prepare(
        `UPDATE reminders
         SET status = 'failed',
             delivered_channels = '[]',
             woken_thread = 0,
             error_message = ?,
             fired_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(input.errorMessage, input.firedAt, input.updatedAt, id);
    if (Number(result.changes ?? 0) === 0) return null;
    return this.get(id);
  }

  snooze(id: string, dueAt: number, updatedAt: number): Reminder | null {
    const result = this.db
      .prepare(
        `UPDATE reminders
         SET status = 'pending',
             due_at = ?,
             delivered_channels = '[]',
             woken_thread = 0,
             error_message = NULL,
             fired_at = NULL,
             updated_at = ?
         WHERE id = ? AND status IN ('pending', 'fired', 'failed')`,
      )
      .run(dueAt, updatedAt, id);
    if (Number(result.changes ?? 0) === 0) return null;
    return this.get(id);
  }

  cancel(id: string, updatedAt: number): Reminder | null {
    const result = this.db
      .prepare(
        `UPDATE reminders
         SET status = 'cancelled',
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(updatedAt, id);
    if (Number(result.changes ?? 0) === 0) return null;
    return this.get(id);
  }

  remove(id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM reminders WHERE id = ?`)
      .run(id);
    return Number(result.changes ?? 0) > 0;
  }

  clearHistory(): number {
    const result = this.db
      .prepare(`DELETE FROM reminders WHERE status != 'pending'`)
      .run();
    return Number(result.changes ?? 0);
  }

  pruneOldHistory(retentionDays: number, nowMs: number): number {
    const cutoff = nowMs - retentionDays * 86_400_000;
    const result = this.db
      .prepare(
        `DELETE FROM reminders
         WHERE status != 'pending' AND COALESCE(fired_at, updated_at) < ?`,
      )
      .run(cutoff);
    return Number(result.changes ?? 0);
  }
}
