import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const REMINDER_TITLE_MAX_LENGTH = 200;
export const REMINDER_BODY_MAX_LENGTH = 1_000;
export const REMINDERS_REALTIME_CHANNEL = "reminders:updated";
export const REMINDERS_PANEL_PATH = "reminders";

export const reminderStatusSchema = z.enum([
  "pending",
  "fired",
  "failed",
  "cancelled",
]);
export type ReminderStatus = z.infer<typeof reminderStatusSchema>;

export const reminderChannelSchema = z.enum(["web", "desktop", "mobile"]);
export type ReminderChannel = z.infer<typeof reminderChannelSchema>;

export const reminderOriginSchema = z.enum(["ui", "cli", "agent"]);
export type ReminderOrigin = z.infer<typeof reminderOriginSchema>;

export const reminderActionSchema = z.enum(["notify", "wake", "both"]);
export type ReminderAction = z.infer<typeof reminderActionSchema>;

export const reminderFilterSchema = z.enum(["all", "pending", "history"]);
export type ReminderFilter = z.infer<typeof reminderFilterSchema>;

export const reminderSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(REMINDER_TITLE_MAX_LENGTH),
    body: z.string().max(REMINDER_BODY_MAX_LENGTH),
    dueAt: z.number().int(),
    status: reminderStatusSchema,
    action: reminderActionSchema,
    threadId: z.string().nullable(),
    threadTitle: z.string().nullable(),
    origin: reminderOriginSchema,
    deliveredChannels: z.array(reminderChannelSchema),
    wokenThread: z.boolean(),
    errorMessage: z.string().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    firedAt: z.number().int().nullable(),
  })
  .strict();
export type Reminder = z.infer<typeof reminderSchema>;

export const reminderCountsSchema = z
  .object({
    pending: z.number().int().min(0),
    fired: z.number().int().min(0),
    failed: z.number().int().min(0),
    cancelled: z.number().int().min(0),
  })
  .strict();
export type ReminderCounts = z.infer<typeof reminderCountsSchema>;

export const listRemindersInputSchema = z
  .object({
    status: reminderFilterSchema.optional(),
    threadId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

export const listRemindersOutputSchema = z
  .object({
    reminders: z.array(reminderSchema),
    counts: reminderCountsSchema,
  })
  .strict();

export const reminderSummaryOutputSchema = z
  .object({
    pendingCount: z.number().int().min(0),
    nextDueAt: z.number().int().nullable(),
  })
  .strict();

export const createReminderInputSchema = z
  .object({
    title: z.string().trim().min(1).max(REMINDER_TITLE_MAX_LENGTH),
    body: z.string().trim().max(REMINDER_BODY_MAX_LENGTH).optional(),
    dueAt: z.number().int(),
    action: reminderActionSchema.optional(),
    threadId: z.string().trim().min(1).nullable().optional(),
    origin: reminderOriginSchema.optional(),
  })
  .strict();

export const snoozeReminderInputSchema = z
  .object({
    id: z.string().trim().min(1),
    dueAt: z.number().int(),
  })
  .strict();

export const reminderIdInputSchema = z
  .object({
    id: z.string().trim().min(1),
  })
  .strict();

export const reminderResultOutputSchema = z
  .object({
    reminder: reminderSchema,
  })
  .strict();

export const remindersRpcContract = defineRpcContract({
  list: {
    input: listRemindersInputSchema,
    output: listRemindersOutputSchema,
    tags: () => ["reminders:list"],
  },
  summary: {
    input: z.null(),
    output: reminderSummaryOutputSchema,
    tags: () => ["reminders:summary"],
  },
  create: {
    input: createReminderInputSchema,
    output: reminderResultOutputSchema,
  },
  snooze: {
    input: snoozeReminderInputSchema,
    output: reminderResultOutputSchema,
  },
  cancel: {
    input: reminderIdInputSchema,
    output: reminderResultOutputSchema,
  },
  remove: {
    input: reminderIdInputSchema,
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  fireNow: {
    input: reminderIdInputSchema,
    output: reminderResultOutputSchema,
  },
  clearHistory: {
    input: z.null(),
    output: z.object({ deletedCount: z.number().int().min(0) }).strict(),
  },
});

export const pushSendOutputSchema = z
  .object({
    ok: z.literal(true),
    channels: z.array(reminderChannelSchema),
  })
  .strict();
