import {
  cliCommand,
  defineCli,
  experimental_BbHttpError,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  REMINDER_BODY_MAX_LENGTH,
  REMINDER_TITLE_MAX_LENGTH,
  reminderActionSchema,
  remindersRpcContract,
  type Reminder,
  type ReminderAction,
  type ReminderFilter,
  type ReminderOrigin,
} from "./src/contract.js";
import { ReminderScheduler } from "./src/scheduler.js";
import { REMINDER_STORAGE_MIGRATIONS, ReminderStorage } from "./src/storage.js";
import {
  formatDateTimeLabel,
  formatRelativeTime,
  MAX_DELAY_MS,
  resolveDueAtInput,
} from "./src/time.js";

function describeReminderBehavior(reminder: Reminder): string {
  switch (reminder.action) {
    case "notify":
      return "push notification to user only (does NOT wake agent or post into the thread)";
    case "wake":
      return `will wake and re-prompt thread ${reminder.threadId ?? ""}`.trim();
    case "both":
      return `will send push notification AND wake/re-prompt thread ${reminder.threadId ?? ""}`.trim();
  }
}

function formatReminderLine(reminder: Reminder, nowMs: number): string {
  const timing =
    reminder.status === "pending"
      ? `${formatDateTimeLabel(reminder.dueAt, nowMs)} (${formatRelativeTime(reminder.dueAt, nowMs)})`
      : reminder.firedAt !== null
        ? `${reminder.status} ${formatDateTimeLabel(reminder.firedAt, nowMs)}`
        : reminder.status;
  const actionTag = reminder.action === "notify" ? "" : ` [${reminder.action}]`;
  const threadTag = reminder.threadId ? ` [${reminder.threadId}]` : "";
  const bodyTag = reminder.body ? ` — ${reminder.body}` : "";
  return `${reminder.id}  [${reminder.status}]${actionTag}  ${timing}  ${reminder.title}${bodyTag}${threadTag}`;
}

function formatReminderDetails(reminder: Reminder, nowMs: number): string {
  const lines = [
    `ID: ${reminder.id}`,
    `Status: ${reminder.status}`,
    `Action: ${reminder.action}`,
    `Title: ${reminder.title}`,
  ];
  if (reminder.body) {
    lines.push(`Body: ${reminder.body}`);
  }
  lines.push(
    `Due: ${new Date(reminder.dueAt).toISOString()} (${formatDateTimeLabel(reminder.dueAt, nowMs)}, ${formatRelativeTime(reminder.dueAt, nowMs)})`,
  );
  if (reminder.threadId) {
    lines.push(
      `Thread: ${reminder.threadTitle ? `${reminder.threadTitle} (${reminder.threadId})` : reminder.threadId}`,
    );
  }
  if (reminder.deliveredChannels.length > 0) {
    lines.push(`Delivered: ${reminder.deliveredChannels.join(", ")}`);
  }
  if (reminder.wokenThread) {
    lines.push(`Woken thread: yes`);
  }
  if (reminder.errorMessage) {
    lines.push(`Error: ${reminder.errorMessage}`);
  }
  return lines.join("\n");
}

function validateFutureDueAt(dueAt: number, nowMs: number): string | null {
  if (!Number.isFinite(dueAt)) {
    return "Reminder time must be a valid timestamp.";
  }
  if (dueAt <= nowMs) {
    return "Reminder time must be in the future.";
  }
  if (dueAt - nowMs > MAX_DELAY_MS) {
    return "Reminder time cannot be more than 365 days in the future.";
  }
  return null;
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    defaultSnoozeMinutes: {
      type: "number",
      label: "Default snooze duration (minutes)",
      experimental_schema: z.number().int().min(1).max(1440),
      default: 15,
    },
    historyRetentionDays: {
      type: "number",
      label: "Keep history (days)",
      experimental_schema: z.number().int().min(1).max(365),
      default: 30,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...REMINDER_STORAGE_MIGRATIONS]);

  const storage = new ReminderStorage(db);
  const scheduler = new ReminderScheduler(bb, storage);

  async function resolveThreadInfo(
    threadId: string | null,
    requireWakeable: boolean,
  ): Promise<{ threadId: string | null; threadTitle: string | null }> {
    if (threadId === null) {
      return { threadId: null, threadTitle: null };
    }
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (requireWakeable) {
        if (thread.deletedAt !== null) {
          throw new experimental_PluginRpcRefusal({
            code: "conflict",
            message: `Thread ${threadId} was deleted and cannot be woken.`,
          });
        }
        if (thread.archivedAt !== null) {
          throw new experimental_PluginRpcRefusal({
            code: "conflict",
            message: `Thread ${threadId} is archived and cannot be woken.`,
          });
        }
      }
      return {
        threadId: thread.id,
        threadTitle: thread.title ?? null,
      };
    } catch (error) {
      if (error instanceof experimental_PluginRpcRefusal) {
        throw error;
      }
      if (
        error instanceof experimental_BbHttpError &&
        error.status === 404
      ) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Thread ${threadId} was not found.`,
        });
      }
      return { threadId, threadTitle: null };
    }
  }

  async function createReminder(input: {
    title: string;
    body?: string;
    dueAt: number;
    action?: ReminderAction;
    threadId?: string | null;
    origin: ReminderOrigin;
  }): Promise<Reminder> {
    const now = Date.now();
    const action: ReminderAction = input.action ?? "notify";
    const timeError = validateFutureDueAt(input.dueAt, now);
    if (timeError !== null) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: timeError,
      });
    }

    const wantsWake = action === "wake" || action === "both";
    const requestedThreadId = input.threadId ?? null;
    if (wantsWake && requestedThreadId === null) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: `Action '${action}' requires a linked threadId.`,
      });
    }

    const threadInfo = await resolveThreadInfo(requestedThreadId, wantsWake);
    const reminder = storage.create({
      title: input.title.trim(),
      body: (input.body ?? "").trim(),
      dueAt: Math.trunc(input.dueAt),
      action,
      threadId: threadInfo.threadId,
      threadTitle: threadInfo.threadTitle,
      origin: input.origin,
      now,
    });
    scheduler.notifyStateChanged();
    return reminder;
  }

  function snoozeReminder(id: string, dueAt: number): Reminder {
    const now = Date.now();
    const timeError = validateFutureDueAt(dueAt, now);
    if (timeError !== null) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: timeError,
      });
    }

    const existing = storage.get(id);
    if (existing === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Reminder ${id} was not found.`,
      });
    }
    if (existing.status === "cancelled") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Reminder ${id} is cancelled and cannot be snoozed.`,
      });
    }

    const updated = storage.snooze(id, Math.trunc(dueAt), now);
    if (updated === null) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Reminder ${id} could not be snoozed.`,
      });
    }
    scheduler.notifyStateChanged();
    return updated;
  }

  function cancelReminder(id: string): Reminder {
    const existing = storage.get(id);
    if (existing === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Reminder ${id} was not found.`,
      });
    }
    if (existing.status !== "pending") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Reminder ${id} is already ${existing.status}.`,
      });
    }

    const updated = storage.cancel(id, Date.now());
    if (updated === null) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Reminder ${id} could not be cancelled.`,
      });
    }
    scheduler.notifyStateChanged();
    return updated;
  }

  async function fireReminderNow(id: string): Promise<Reminder> {
    const existing = storage.get(id);
    if (existing === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Reminder ${id} was not found.`,
      });
    }
    if (existing.status !== "pending") {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Reminder ${id} is ${existing.status} and cannot be fired.`,
      });
    }
    const updated = await scheduler.deliverReminder(id);
    if (updated === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Reminder ${id} was not found.`,
      });
    }
    return updated;
  }

  bb.rpc.register(remindersRpcContract, {
    list(input) {
      const reminders = storage.list({
        status: input.status,
        threadId: input.threadId,
        limit: input.limit,
      });
      const counts = storage.getCounts(input.threadId);
      return { reminders, counts };
    },
    summary() {
      const counts = storage.getCounts();
      return {
        pendingCount: counts.pending,
        nextDueAt: storage.getNextPendingDueAt(),
      };
    },
    async create(input) {
      const reminder = await createReminder({
        title: input.title,
        body: input.body,
        dueAt: input.dueAt,
        action: input.action,
        threadId: input.threadId ?? null,
        origin: input.origin ?? "ui",
      });
      return { reminder };
    },
    snooze(input) {
      return { reminder: snoozeReminder(input.id, input.dueAt) };
    },
    cancel(input) {
      return { reminder: cancelReminder(input.id) };
    },
    remove(input) {
      const deleted = storage.remove(input.id);
      if (deleted) {
        scheduler.notifyStateChanged();
      }
      return { deleted };
    },
    async fireNow(input) {
      const reminder = await fireReminderNow(input.id);
      return { reminder };
    },
    clearHistory() {
      const deletedCount = storage.clearHistory();
      if (deletedCount > 0) {
        scheduler.notifyStateChanged();
      }
      return { deletedCount };
    },
  });

  bb.background.service("reminder-scheduler", {
    start: (signal) => scheduler.runLoop(signal),
  });

  bb.background.schedule("prune-history", "0 4 * * *", async () => {
    const { historyRetentionDays } = await settings.get();
    const deleted = storage.pruneOldHistory(historyRetentionDays, Date.now());
    if (deleted > 0) {
      scheduler.notifyStateChanged();
    }
  });

  bb.cli.register(
    defineCli({
      name: "remind",
      summary:
        "Schedule and manage lightweight one-shot push notifications or delayed thread wake-ups",
      commands: {
        add: cliCommand({
          summary:
            "Schedule a one-shot delayed notification or thread wake-up",
          positionals: [
            {
              name: "title",
              description: "Notification title or wake-up summary (up to 200 characters)",
              required: true,
            },
          ],
          options: {
            in: {
              type: "string",
              aliases: ["after", "delay"],
              description: "Relative delay, e.g. 15m, 2h, 1h30m, 1d",
            },
            at: {
              type: "string",
              aliases: ["when"],
              description:
                "Absolute local time or ISO-8601, e.g. 18:30, 'tomorrow 10:00', 2026-12-01T14:00",
            },
            body: {
              type: "string",
              aliases: ["message", "text"],
              description:
                "Optional notification body or wake-up prompt details (up to 1000 characters)",
            },
            action: {
              type: "enum",
              values: ["notify", "wake", "both"],
              description:
                "What happens when due: notify (push to user only, default), wake (re-prompt linked thread), or both",
            },
            wake: {
              type: "boolean",
              description:
                "Shorthand for --action wake (re-prompt the linked thread when due)",
            },
            thread: {
              type: "string",
              description:
                "Thread ID to open on click or wake up (defaults to current thread if run inside one)",
            },
            "no-thread": {
              type: "boolean",
              description: "Do not attach the current thread",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input, ctx) {
            const title = input.positionals.title.trim();
            if (title.length === 0 || title.length > REMINDER_TITLE_MAX_LENGTH) {
              throw new PluginCliError(
                `Title must be between 1 and ${REMINDER_TITLE_MAX_LENGTH} characters.`,
                { code: "invalid_title" },
              );
            }
            const body = (input.options.body ?? "").trim();
            if (body.length > REMINDER_BODY_MAX_LENGTH) {
              throw new PluginCliError(
                `Body cannot exceed ${REMINDER_BODY_MAX_LENGTH} characters.`,
                { code: "invalid_body" },
              );
            }

            if (input.options.wake && input.options.action === "notify") {
              throw new PluginCliError(
                "Cannot combine --wake with --action notify.",
                { code: "invalid_action" },
              );
            }
            const action: ReminderAction =
              input.options.action ?? (input.options.wake ? "wake" : "notify");

            const now = Date.now();
            const resolved = resolveDueAtInput(
              { in: input.options.in, at: input.options.at },
              now,
            );
            if (!resolved.ok) {
              throw new PluginCliError(resolved.message, {
                code: resolved.code,
                hint: 'Example: bb remind add "Check deploy" --in 20m',
              });
            }

            const threadId = input.options["no-thread"]
              ? null
              : input.options.thread?.trim() || ctx.threadId?.trim() || null;

            if ((action === "wake" || action === "both") && threadId === null) {
              throw new PluginCliError(
                `Action '${action}' requires a linked thread (run inside a thread or pass --thread <id>).`,
                { code: "missing_thread" },
              );
            }

            try {
              const reminder = await createReminder({
                title,
                body,
                dueAt: resolved.dueAt,
                action,
                threadId,
                origin: "cli",
              });
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, reminder }, null, 2),
                };
              }
              const actionNote =
                reminder.action === "notify" ? "" : ` [${reminder.action}]`;
              return {
                exitCode: 0,
                stdout: `Scheduled ${reminder.id}${actionNote} for ${formatDateTimeLabel(reminder.dueAt, now)} (${formatRelativeTime(reminder.dueAt, now)}): ${reminder.title}`,
              };
            } catch (error) {
              if (error instanceof experimental_PluginRpcRefusal) {
                throw new PluginCliError(error.message, { code: error.code });
              }
              throw error;
            }
          },
        }),
        list: cliCommand({
          summary: "List reminders",
          options: {
            status: {
              type: "enum",
              values: ["pending", "history", "all"],
              default: "pending",
              description: "Filter by status group",
            },
            thread: {
              type: "string",
              description: "Filter by linked thread ID",
            },
            limit: {
              type: "integer",
              min: 1,
              max: 200,
              default: 50,
              description: "Maximum rows to return (1-200)",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            const limit = Math.min(200, Math.max(1, Math.trunc(input.options.limit)));
            const status = input.options.status as ReminderFilter;
            const reminders = storage.list({
              status,
              threadId: input.options.thread?.trim() || undefined,
              limit,
            });
            const counts = storage.getCounts(
              input.options.thread?.trim() || undefined,
            );

            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, reminders, counts }, null, 2),
              };
            }
            if (reminders.length === 0) {
              return { exitCode: 0, stdout: "No reminders." };
            }
            const now = Date.now();
            return {
              exitCode: 0,
              stdout: reminders
                .map((item) => formatReminderLine(item, now))
                .join("\n"),
            };
          },
        }),
        show: cliCommand({
          summary: "Show reminder details",
          positionals: [
            { name: "id", description: "Reminder ID", required: true },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            const reminder = storage.get(input.positionals.id.trim());
            if (reminder === null) {
              throw new PluginCliError(
                `Reminder ${input.positionals.id} was not found.`,
                { code: "not_found" },
              );
            }
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, reminder }, null, 2),
              };
            }
            return {
              exitCode: 0,
              stdout: formatReminderDetails(reminder, Date.now()),
            };
          },
        }),
        snooze: cliCommand({
          summary: "Reschedule a reminder to a later time",
          positionals: [
            { name: "id", description: "Reminder ID", required: true },
          ],
          options: {
            in: {
              type: "string",
              aliases: ["after", "delay"],
              description: "Relative delay (defaults to configured defaultSnoozeMinutes)",
            },
            at: {
              type: "string",
              aliases: ["when"],
              description: "Absolute time, e.g. 18:30 or ISO-8601",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            const now = Date.now();
            const currentSettings = await settings.get();
            const resolved =
              input.options.in === undefined && input.options.at === undefined
                ? {
                    ok: true as const,
                    dueAt: now + currentSettings.defaultSnoozeMinutes * 60_000,
                  }
                : resolveDueAtInput(
                    { in: input.options.in, at: input.options.at },
                    now,
                  );

            if (!resolved.ok) {
              throw new PluginCliError(resolved.message, { code: resolved.code });
            }

            try {
              const reminder = snoozeReminder(
                input.positionals.id.trim(),
                resolved.dueAt,
              );
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, reminder }, null, 2),
                };
              }
              return {
                exitCode: 0,
                stdout: `Snoozed ${reminder.id} until ${formatDateTimeLabel(reminder.dueAt, now)} (${formatRelativeTime(reminder.dueAt, now)}).`,
              };
            } catch (error) {
              if (error instanceof experimental_PluginRpcRefusal) {
                throw new PluginCliError(error.message, { code: error.code });
              }
              throw error;
            }
          },
        }),
        cancel: cliCommand({
          summary: "Cancel a pending reminder",
          positionals: [
            { name: "id", description: "Reminder ID", required: true },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            try {
              const reminder = cancelReminder(input.positionals.id.trim());
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, reminder }, null, 2),
                };
              }
              return {
                exitCode: 0,
                stdout: `Cancelled ${reminder.id}.`,
              };
            } catch (error) {
              if (error instanceof experimental_PluginRpcRefusal) {
                throw new PluginCliError(error.message, { code: error.code });
              }
              throw error;
            }
          },
        }),
        delete: cliCommand({
          summary: "Permanently delete a reminder",
          positionals: [
            { name: "id", description: "Reminder ID", required: true },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            const id = input.positionals.id.trim();
            const deleted = storage.remove(id);
            if (!deleted) {
              throw new PluginCliError(`Reminder ${id} was not found.`, {
                code: "not_found",
              });
            }
            scheduler.notifyStateChanged();
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, id, deleted: true }, null, 2),
              };
            }
            return { exitCode: 0, stdout: `Deleted ${id}.` };
          },
        }),
        fire: cliCommand({
          summary: "Deliver a pending reminder immediately",
          positionals: [
            { name: "id", description: "Reminder ID", required: true },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input) {
            try {
              const reminder = await fireReminderNow(input.positionals.id.trim());
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, reminder }, null, 2),
                };
              }
              if (reminder.status === "fired") {
                const outcomes: string[] = [];
                if (reminder.deliveredChannels.length > 0) {
                  outcomes.push(
                    `push via ${reminder.deliveredChannels.join(", ")}`,
                  );
                }
                if (reminder.wokenThread && reminder.threadId !== null) {
                  outcomes.push(`woke thread ${reminder.threadId}`);
                }
                const warning = reminder.errorMessage
                  ? ` (warning: ${reminder.errorMessage})`
                  : "";
                return {
                  exitCode: 0,
                  stdout: `Fired ${reminder.id}: ${outcomes.join(" + ") || "done"}${warning}.`,
                };
              }
              return {
                exitCode: 1,
                stderr: `Delivery failed for ${reminder.id}: ${reminder.errorMessage ?? "unknown error"}`,
              };
            } catch (error) {
              if (error instanceof experimental_PluginRpcRefusal) {
                throw new PluginCliError(error.message, { code: error.code });
              }
              throw error;
            }
          },
        }),
      },
    }),
  );

  bb.agents.registerTool({
    name: "reminder_create",
    description:
      "Schedule a one-shot delayed reminder: push notification to the user ('notify', default), waking and re-prompting a BB thread ('wake'), or both ('both'). IMPORTANT: 'notify' ONLY notifies the human and NEVER wakes the agent; use 'wake' or 'both' whenever the agent itself needs to run later (e.g. check CI, launch e2e, follow up).",
    instructions:
      "Use reminder_create for one-shot delayed reminders or delayed thread follow-ups.\n- action: 'notify' (default) ONLY sends a push notification to the user (web/desktop/mobile) and NEVER wakes up the agent or posts into the thread. Never promise that you will check/run something later when using action: 'notify'.\n- action: 'wake' (or 'both' to also push-notify the user) actually wakes up and re-prompts the linked thread when due so the agent can check CI, trigger pipelines, or continue work automatically. Requires a linked thread (attaches the current thread by default).\n- For recurring schedules or spawning a brand-new thread/script, use bb automation instead.",
    presentation: {
      icon: { glyph: "Clock" },
      label: {
        pending: "Scheduling reminder",
        completed: "Scheduled reminder",
      },
    },
    parameters: z.object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(REMINDER_TITLE_MAX_LENGTH)
        .describe("Short title (up to 80 chars shown on OS banner) or wake-up summary."),
      body: z
        .string()
        .trim()
        .max(REMINDER_BODY_MAX_LENGTH)
        .optional()
        .describe("Optional details shown in the notification body or passed as wake-up instructions to the thread."),
      in: z
        .string()
        .trim()
        .optional()
        .describe("Relative delay like '15m', '2h', '1h30m', '1d'. Mutually exclusive with `at`."),
      at: z
        .string()
        .trim()
        .optional()
        .describe(
          "Absolute time like '18:30', 'tomorrow 10:00', '2026-12-01 14:00', or ISO-8601. Mutually exclusive with `in`.",
        ),
      action: reminderActionSchema
        .optional()
        .describe(
          "What happens when due: 'notify' (default — push notification to user only, NEVER wakes agent), 'wake' (re-prompt linked thread so the agent runs automatically), or 'both' (push notification + wake linked thread). Use 'wake' or 'both' whenever the agent itself should act later.",
        ),
      threadId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional thread ID to open on click or wake up when due."),
      attachCurrentThread: z
        .boolean()
        .optional()
        .describe(
          "Attach the current thread (defaults to true). Required (or pass threadId) when action is 'wake' or 'both'.",
        ),
    }),
    async execute(input, ctx) {
      const now = Date.now();
      const resolved = resolveDueAtInput({ in: input.in, at: input.at }, now);
      if (!resolved.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: resolved.message }],
        };
      }
      const action: ReminderAction = input.action ?? "notify";
      const attachCurrent = input.attachCurrentThread ?? true;
      const threadId =
        input.threadId ?? (attachCurrent ? ctx.threadId : null);

      try {
        const reminder = await createReminder({
          title: input.title,
          body: input.body,
          dueAt: resolved.dueAt,
          action,
          threadId,
          origin: "agent",
        });
        return JSON.stringify(
          {
            ok: true,
            reminder,
            action: reminder.action,
            behavior: describeReminderBehavior(reminder),
            scheduledFor: formatDateTimeLabel(reminder.dueAt, now),
            relative: formatRelativeTime(reminder.dueAt, now),
          },
          null,
          2,
        );
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "reminder_list",
    description: "List scheduled or past one-shot reminders.",
    presentation: {
      icon: { glyph: "Clock" },
      label: {
        pending: "Listing reminders",
        completed: "Listed reminders",
      },
    },
    parameters: z.object({
      status: z
        .enum(["pending", "history", "all"])
        .optional()
        .describe("Which reminders to list (default: pending)."),
      threadId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional thread ID filter."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum number of reminders to return (default: 50)."),
    }),
    async execute(input) {
      const reminders = storage.list({
        status: input.status ?? "pending",
        threadId: input.threadId,
        limit: input.limit ?? 50,
      });
      const counts = storage.getCounts(input.threadId);
      return JSON.stringify({ ok: true, reminders, counts }, null, 2);
    },
  });

  bb.agents.registerTool({
    name: "reminder_cancel",
    description: "Cancel a pending one-shot reminder by ID.",
    presentation: {
      icon: { glyph: "Clock" },
      label: {
        pending: "Cancelling reminder",
        completed: "Cancelled reminder",
      },
    },
    parameters: z.object({
      id: z.string().trim().min(1).describe("Reminder ID to cancel (e.g. rem_...)."),
    }),
    async execute(input) {
      try {
        const reminder = cancelReminder(input.id);
        return JSON.stringify({ ok: true, reminder }, null, 2);
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "reminder_snooze",
    description: "Reschedule a reminder to a later time.",
    presentation: {
      icon: { glyph: "Clock" },
      label: {
        pending: "Snoozing reminder",
        completed: "Snoozed reminder",
      },
    },
    parameters: z.object({
      id: z.string().trim().min(1).describe("Reminder ID to snooze."),
      in: z
        .string()
        .trim()
        .optional()
        .describe("Relative delay (e.g. '15m', '1h'). Defaults to plugin defaultSnoozeMinutes."),
      at: z
        .string()
        .trim()
        .optional()
        .describe("Absolute time (e.g. '18:30', 'tomorrow 10:00', ISO-8601)."),
    }),
    async execute(input) {
      const now = Date.now();
      const currentSettings = await settings.get();
      const resolved =
        input.in === undefined && input.at === undefined
          ? {
              ok: true as const,
              dueAt: now + currentSettings.defaultSnoozeMinutes * 60_000,
            }
          : resolveDueAtInput({ in: input.in, at: input.at }, now);
      if (!resolved.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: resolved.message }],
        };
      }
      try {
        const reminder = snoozeReminder(input.id, resolved.dueAt);
        return JSON.stringify({ ok: true, reminder }, null, 2);
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  });

  bb.onDispose(() => {
    scheduler.dispose();
  });
}
