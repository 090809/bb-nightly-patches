import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const BTW_PLUGIN_ID = "btw";
export const BTW_TAB_ID = "btw";

export const DEFAULT_BTW_QUESTION =
  "Что сейчас происходит в этом треде? Кратко опиши текущее состояние, активные действия, прогресс и есть ли блокеры или ошибки.";

export const btwTabTargetSchema = z
  .object({
    initialQuestion: z.string().optional(),
    autoSubmit: z.boolean().optional(),
    nonce: z.number().optional(),
  })
  .strict();

export type BtwTabTarget = z.infer<typeof btwTabTargetSchema>;

export const liveActivityItemSchema = z
  .object({
    kind: z.string(),
    label: z.string(),
    detail: z.string().nullable(),
    elapsedMs: z.number().nonnegative().nullable(),
  })
  .strict();

export type LiveActivityItem = z.infer<typeof liveActivityItemSchema>;

export const liveActivitySummarySchema = z
  .object({
    threadId: z.string(),
    title: z.string(),
    status: z.string(),
    providerId: z.string(),
    model: z.string().nullable(),
    currentTurnElapsedMs: z.number().nonnegative().nullable(),
    inProgressItems: z.array(liveActivityItemSchema),
    pendingInteractionsCount: z.number().int().nonnegative(),
    backgroundTasksCount: z.number().int().nonnegative(),
    activeChildThreadsCount: z.number().int().nonnegative(),
    filesChangedCount: z.number().int().nonnegative(),
    latestSeq: z.number().int().nonnegative(),
    capturedAt: z.number(),
  })
  .strict();

export type LiveActivitySummary = z.infer<typeof liveActivitySummarySchema>;

export const btwEntryStatusSchema = z.enum(["running", "completed", "error"]);
export type BtwEntryStatus = z.infer<typeof btwEntryStatusSchema>;

export const btwEntrySchema = z
  .object({
    id: z.string(),
    sourceThreadId: z.string(),
    question: z.string(),
    answer: z.string(),
    status: btwEntryStatusSchema,
    errorMessage: z.string().nullable(),
    providerId: z.string().nullable(),
    model: z.string().nullable(),
    snapshotSeq: z.number().int().nonnegative(),
    snapshotStatus: z.string(),
    createdAt: z.number(),
    completedAt: z.number().nullable(),
    durationMs: z.number().nonnegative().nullable(),
  })
  .strict();

export type BtwEntry = z.infer<typeof btwEntrySchema>;

export const btwThreadStateSchema = z
  .object({
    activity: liveActivitySummarySchema,
    entries: z.array(btwEntrySchema),
    hasWarmSession: z.boolean(),
  })
  .strict();

export type BtwThreadState = z.infer<typeof btwThreadStateSchema>;

export const btwSettingsUpdateInputSchema = z
  .object({
    providerId: z.string().optional(),
    model: z.string().optional(),
    reasoningLevel: z.enum(["default", "low", "medium", "high"]).optional(),
  })
  .strict();

export const btwRpcContract = defineRpcContract({
  state: {
    input: z.object({ threadId: z.string().trim().min(1) }).strict(),
    output: btwThreadStateSchema,
    tags: ({ threadId }) => [`btw:${threadId}`],
  },
  ask: {
    experimental_description:
      "Ask a side question about a thread's live state without interrupting or polluting its context.",
    input: z
      .object({
        threadId: z.string().trim().min(1),
        question: z.string().trim().min(1).max(8000),
        providerId: z.string().trim().optional(),
        model: z.string().trim().optional(),
        fresh: z.boolean().optional(),
      })
      .strict(),
    output: btwEntrySchema,
  },
  clear: {
    input: z.object({ threadId: z.string().trim().min(1) }).strict(),
    output: z.object({ deleted: z.number().int().nonnegative() }).strict(),
  },
  resetSession: {
    input: z.object({ threadId: z.string().trim().min(1) }).strict(),
    output: z.object({ reset: z.boolean() }).strict(),
  },
  snapshot: {
    input: z.object({ threadId: z.string().trim().min(1) }).strict(),
    output: z
      .object({
        activity: liveActivitySummarySchema,
        promptPreview: z.string(),
      })
      .strict(),
  },
  setModelSettings: {
    input: btwSettingsUpdateInputSchema,
    output: z
      .object({
        providerId: z.string(),
        model: z.string(),
        reasoningLevel: z.string(),
      })
      .strict(),
  },
});

export function extractBtwComposerQuestion(text: string): string | null {
  const match = /^\s*\/btw(?:\s+([\s\S]*))?$/iu.exec(text);
  if (match === null) {
    return null;
  }
  return (match[1] ?? "").trim();
}
