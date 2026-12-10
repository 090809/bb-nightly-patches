import type Database from "better-sqlite3";
import { z } from "zod";

export const auditEntrySchema = z.object({
  id: z.number().int(),
  createdAt: z.number().int(),
  threadId: z.string(),
  providerId: z.string(),
  permissionMode: z.string(),
  subjectKind: z.string(),
  subjectSummary: z.string(),
  stage: z.enum(["rules", "llm", "fallback", "bypass"]),
  decision: z.enum(["allow_once", "ask_user", "deny", "deny_suggest_bypass"]),
  reason: z.string(),
  judgeProviderId: z.string().nullable(),
  judgeModel: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
});

export type AuditEntry = z.infer<typeof auditEntrySchema>;

export interface RecordAuditEntryInput {
  threadId: string;
  providerId: string;
  permissionMode: string;
  subjectKind: string;
  subjectSummary: string;
  stage: AuditEntry["stage"];
  decision: AuditEntry["decision"];
  reason: string;
  judgeProviderId: string | null;
  judgeModel: string | null;
  durationMs: number;
}

const MAX_AUDIT_ROWS = 500;

export const AUDIT_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS approval_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_summary TEXT NOT NULL,
    stage TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    judge_provider_id TEXT,
    judge_model TEXT,
    duration_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS approval_audit_log_created_idx ON approval_audit_log(created_at DESC);`,
] as const;

export function recordAuditEntry(
  db: Database.Database,
  input: RecordAuditEntryInput,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO approval_audit_log (
      created_at,
      thread_id,
      provider_id,
      permission_mode,
      subject_kind,
      subject_summary,
      stage,
      decision,
      reason,
      judge_provider_id,
      judge_model,
      duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now,
    input.threadId,
    input.providerId,
    input.permissionMode,
    input.subjectKind,
    input.subjectSummary.slice(0, 500),
    input.stage,
    input.decision,
    input.reason.slice(0, 500),
    input.judgeProviderId,
    input.judgeModel,
    Math.max(0, Math.round(input.durationMs)),
  );
  db.prepare(
    `DELETE FROM approval_audit_log
     WHERE id NOT IN (
       SELECT id FROM approval_audit_log ORDER BY id DESC LIMIT ?
     )`,
  ).run(MAX_AUDIT_ROWS);
}

export function listAuditEntries(
  db: Database.Database,
  limit = 50,
): AuditEntry[] {
  const boundedLimit = Math.min(Math.max(1, Math.trunc(limit)), MAX_AUDIT_ROWS);
  const rows = db
    .prepare(
      `SELECT
        id,
        created_at AS createdAt,
        thread_id AS threadId,
        provider_id AS providerId,
        permission_mode AS permissionMode,
        subject_kind AS subjectKind,
        subject_summary AS subjectSummary,
        stage,
        decision,
        reason,
        judge_provider_id AS judgeProviderId,
        judge_model AS judgeModel,
        duration_ms AS durationMs
      FROM approval_audit_log
      ORDER BY id DESC
      LIMIT ?`,
    )
    .all(boundedLimit);
  return z.array(auditEntrySchema).parse(rows);
}

export function clearAuditEntries(db: Database.Database): void {
  db.prepare("DELETE FROM approval_audit_log").run();
}
