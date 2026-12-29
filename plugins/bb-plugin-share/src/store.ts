import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { ShareOptions, ShareRecord } from "./shared-types.js";

export const CUSTOM_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/;

export const SHARE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS shares (
    token TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    title_override TEXT,
    show_tools INTEGER NOT NULL DEFAULT 1,
    show_thinking INTEGER NOT NULL DEFAULT 1,
    mask_local_paths INTEGER NOT NULL DEFAULT 1,
    show_attachments INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shares_thread_id ON shares(thread_id)`,
  `ALTER TABLE shares ADD COLUMN include_subthreads INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE shares ADD COLUMN allow_write INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS share_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

export interface WriteSecretRecord {
  salt: string;
  hash: string;
  signingKey: string;
  version: number;
  updatedAt: number;
}

export interface WriteSecretStatus {
  configured: boolean;
  version: number;
  updatedAt: number | null;
}

const WRITE_SECRET_META_KEY = "write_secret";
const WRITE_SECRET_VERSION_META_KEY = "write_secret_version";

interface ShareDbRow {
  token: string;
  thread_id: string;
  title_override: string | null;
  show_tools: number;
  show_thinking: number;
  mask_local_paths: number;
  show_attachments: number;
  include_subthreads?: number;
  allow_write?: number;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface MetaDbRow {
  key: string;
  value: string;
  updated_at: number;
}

function rowToRecord(row: ShareDbRow): ShareRecord {
  return {
    token: row.token,
    threadId: row.thread_id,
    titleOverride: row.title_override,
    showTools: row.show_tools !== 0,
    showThinking: row.show_thinking !== 0,
    maskLocalPaths: row.mask_local_paths !== 0,
    showAttachments: row.show_attachments !== 0,
    includeSubthreads: row.include_subthreads !== 0,
    allowWrite: row.allow_write === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export function generateShareToken(): string {
  return randomBytes(16).toString("base64url");
}

export function isShareActive(record: ShareRecord, now = Date.now()): boolean {
  if (record.revokedAt !== null) return false;
  if (record.expiresAt !== null && record.expiresAt <= now) return false;
  return true;
}

export interface CreateShareInput extends ShareOptions {
  threadId: string;
  customSlug?: string | null;
}

export interface UpdateShareInput {
  token: string;
  showTools?: boolean;
  showThinking?: boolean;
  maskLocalPaths?: boolean;
  showAttachments?: boolean;
  includeSubthreads?: boolean;
  allowWrite?: boolean;
  titleOverride?: string | null;
  expiresAt?: number | null;
}

export class ShareStore {
  constructor(private readonly db: Database.Database) {}

  create(input: CreateShareInput): ShareRecord {
    const token =
      input.customSlug != null && input.customSlug.trim() !== ""
        ? input.customSlug.trim()
        : generateShareToken();

    if (input.customSlug != null && input.customSlug.trim() !== "") {
      if (!CUSTOM_SLUG_PATTERN.test(token)) {
        throw new Error(
          "Custom slug must be 3-64 characters of lowercase letters, digits, '-' or '_'",
        );
      }
      const existing = this.getByToken(token);
      if (existing !== null) {
        throw new Error(`Share token "${token}" already exists`);
      }
    }

    const now = Date.now();
    const allowWrite = input.allowWrite === true;
    this.db
      .prepare(
        `INSERT INTO shares (
          token, thread_id, title_override, show_tools, show_thinking,
          mask_local_paths, show_attachments, include_subthreads, allow_write,
          created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        token,
        input.threadId,
        input.titleOverride,
        input.showTools ? 1 : 0,
        input.showThinking ? 1 : 0,
        input.maskLocalPaths ? 1 : 0,
        input.showAttachments ? 1 : 0,
        input.includeSubthreads ? 1 : 0,
        allowWrite ? 1 : 0,
        now,
        input.expiresAt,
      );

    return {
      token,
      threadId: input.threadId,
      titleOverride: input.titleOverride,
      showTools: input.showTools,
      showThinking: input.showThinking,
      maskLocalPaths: input.maskLocalPaths,
      showAttachments: input.showAttachments,
      includeSubthreads: input.includeSubthreads,
      allowWrite,
      createdAt: now,
      expiresAt: input.expiresAt,
      revokedAt: null,
    };
  }

  getByToken(token: string): ShareRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM shares WHERE token = ?`)
      .get(token) as ShareDbRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getActiveByToken(token: string, now = Date.now()): ShareRecord | null {
    const record = this.getByToken(token);
    if (record === null || !isShareActive(record, now)) return null;
    return record;
  }

  list(filter?: { threadId?: string; includeRevoked?: boolean }): ShareRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.threadId) {
      clauses.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (!filter?.includeRevoked) {
      clauses.push("revoked_at IS NULL");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM shares ${where} ORDER BY created_at DESC`)
      .all(...params) as ShareDbRow[];

    const now = Date.now();
    const mapped = rows.map(rowToRecord);
    if (!filter?.includeRevoked) {
      return mapped.filter((r) => isShareActive(r, now));
    }
    return mapped;
  }

  listActiveTokensByThreadIds(threadIds: readonly string[]): Record<string, ShareRecord[]> {
    if (threadIds.length === 0) return {};
    const placeholders = threadIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM shares WHERE thread_id IN (${placeholders}) AND revoked_at IS NULL ORDER BY created_at DESC`,
      )
      .all(...threadIds) as ShareDbRow[];
    const now = Date.now();
    const grouped: Record<string, ShareRecord[]> = {};
    for (const row of rows) {
      const rec = rowToRecord(row);
      if (!isShareActive(rec, now)) continue;
      const list = grouped[rec.threadId] ?? [];
      list.push(rec);
      grouped[rec.threadId] = list;
    }
    return grouped;
  }

  update(input: UpdateShareInput): ShareRecord | null {
    const current = this.getByToken(input.token);
    if (current === null) return null;
    const next: ShareRecord = {
      ...current,
      showTools: input.showTools ?? current.showTools,
      showThinking: input.showThinking ?? current.showThinking,
      maskLocalPaths: input.maskLocalPaths ?? current.maskLocalPaths,
      showAttachments: input.showAttachments ?? current.showAttachments,
      includeSubthreads: input.includeSubthreads ?? current.includeSubthreads,
      allowWrite: input.allowWrite ?? current.allowWrite,
      titleOverride:
        input.titleOverride !== undefined ? input.titleOverride : current.titleOverride,
      expiresAt: input.expiresAt !== undefined ? input.expiresAt : current.expiresAt,
    };
    this.db
      .prepare(
        `UPDATE shares SET
          title_override = ?,
          show_tools = ?,
          show_thinking = ?,
          mask_local_paths = ?,
          show_attachments = ?,
          include_subthreads = ?,
          allow_write = ?,
          expires_at = ?
        WHERE token = ?`,
      )
      .run(
        next.titleOverride,
        next.showTools ? 1 : 0,
        next.showThinking ? 1 : 0,
        next.maskLocalPaths ? 1 : 0,
        next.showAttachments ? 1 : 0,
        next.includeSubthreads ? 1 : 0,
        next.allowWrite ? 1 : 0,
        next.expiresAt,
        next.token,
      );
    return next;
  }

  revokeByToken(token: string): ShareRecord | null {
    const existing = this.getByToken(token);
    if (existing === null) return null;
    if (existing.revokedAt !== null) return existing;
    const now = Date.now();
    this.db
      .prepare(`UPDATE shares SET revoked_at = ? WHERE token = ?`)
      .run(now, token);
    return { ...existing, revokedAt: now };
  }

  revokeByThreadId(threadId: string): ShareRecord[] {
    const active = this.list({ threadId, includeRevoked: false });
    if (active.length === 0) return [];
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE shares SET revoked_at = ? WHERE thread_id = ? AND revoked_at IS NULL`,
      )
      .run(now, threadId);
    return active.map((r) => ({ ...r, revokedAt: now }));
  }

  getWriteSecretRecord(): WriteSecretRecord | null {
    const row = this.db
      .prepare(`SELECT key, value, updated_at FROM share_meta WHERE key = ?`)
      .get(WRITE_SECRET_META_KEY) as MetaDbRow | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as Partial<WriteSecretRecord>;
      if (
        typeof parsed.salt === "string" &&
        typeof parsed.hash === "string" &&
        typeof parsed.signingKey === "string" &&
        typeof parsed.version === "number" &&
        typeof parsed.updatedAt === "number"
      ) {
        return {
          salt: parsed.salt,
          hash: parsed.hash,
          signingKey: parsed.signingKey,
          version: parsed.version,
          updatedAt: parsed.updatedAt,
        };
      }
    } catch {}
    return null;
  }

  getWriteSecretStatus(): WriteSecretStatus {
    const record = this.getWriteSecretRecord();
    if (record !== null) {
      return {
        configured: true,
        version: record.version,
        updatedAt: record.updatedAt,
      };
    }
    const versionRow = this.db
      .prepare(`SELECT value FROM share_meta WHERE key = ?`)
      .get(WRITE_SECRET_VERSION_META_KEY) as { value: string } | undefined;
    const version = versionRow ? Number(versionRow.value) || 0 : 0;
    return {
      configured: false,
      version,
      updatedAt: null,
    };
  }

  setWriteSecretRecord(record: WriteSecretRecord): void {
    const upsert = this.db.prepare(
      `INSERT INTO share_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    upsert.run(WRITE_SECRET_META_KEY, JSON.stringify(record), record.updatedAt);
    upsert.run(
      WRITE_SECRET_VERSION_META_KEY,
      String(record.version),
      record.updatedAt,
    );
  }

  clearWriteSecretRecord(): WriteSecretStatus {
    const current = this.getWriteSecretStatus();
    const nextVersion = current.version + 1;
    const now = Date.now();
    this.db
      .prepare(`DELETE FROM share_meta WHERE key = ?`)
      .run(WRITE_SECRET_META_KEY);
    this.db
      .prepare(
        `INSERT INTO share_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(WRITE_SECRET_VERSION_META_KEY, String(nextVersion), now);
    return {
      configured: false,
      version: nextVersion,
      updatedAt: null,
    };
  }
}
