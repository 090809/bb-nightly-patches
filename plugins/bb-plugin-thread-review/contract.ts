import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const REVIEW_STATE_CHANGED = "review-state-changed";
export const DEFAULT_STALE_HOURS = 24;
export const DEFAULT_BACKFILL_DAYS = 7;

export const threadReviewStateSchema = z.enum(["needs_close", "done"]);
export type ThreadReviewState = z.infer<typeof threadReviewStateSchema>;

export const threadReviewOutcomeSchema = z.enum(["completed", "failed", "manual"]);
export type ThreadReviewOutcome = z.infer<typeof threadReviewOutcomeSchema>;

export const threadReviewRecordSchema = z.object({
  threadId: z.string(),
  state: threadReviewStateSchema,
  answeredAt: z.number(),
  doneAt: z.number().nullable(),
  lastOutcome: threadReviewOutcomeSchema,
  updatedAt: z.number(),
});
export type ThreadReviewRecord = z.infer<typeof threadReviewRecordSchema>;

export const rpcContract = defineRpcContract({
  list: {
    input: z
      .object({
        state: threadReviewStateSchema.optional(),
      })
      .optional(),
    output: z.object({
      records: z.array(threadReviewRecordSchema),
      openCount: z.number(),
      staleHours: z.number(),
      busyThreadIds: z.array(z.string()),
    }),
  },
  by_thread_ids: {
    input: z.object({
      keys: z.array(z.string()).max(500),
    }),
    output: z.record(z.string(), threadReviewRecordSchema.nullable()),
  },
  mark_done: {
    input: z.object({
      threadId: z.string().min(1),
    }),
    output: z.object({
      record: threadReviewRecordSchema,
    }),
  },
  mark_many_done: {
    input: z.object({
      threadIds: z.array(z.string().min(1)).max(500),
    }),
    output: z.object({
      updatedCount: z.number(),
    }),
  },
  reopen: {
    input: z.object({
      threadId: z.string().min(1),
    }),
    output: z.object({
      record: threadReviewRecordSchema,
    }),
  },
  backfill: {
    input: z.object({
      days: z.number().int().min(1).max(365),
    }),
    output: z.object({
      addedCount: z.number(),
      scannedCount: z.number(),
    }),
  },
});

export function isRecordStale(
  record: Pick<ThreadReviewRecord, "state" | "answeredAt">,
  staleHours: number,
  now: number = Date.now(),
): boolean {
  if (record.state !== "needs_close") return false;
  const thresholdMs = Math.max(1, staleHours) * 60 * 60 * 1000;
  return now - record.answeredAt >= thresholdMs;
}

export function formatAgeShortRu(timestampMs: number, now: number = Date.now()): string {
  const diffMs = Math.max(0, now - timestampMs);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "сейчас";
  if (minutes < 60) return `${minutes}м`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}ч`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}д`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}нед`;
  const months = Math.floor(days / 30);
  return `${months}мес`;
}
