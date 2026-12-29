import { randomUUID } from "node:crypto";
import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { collectLiveThreadSnapshot, formatDuration } from "./src/context.js";
import {
  btwRpcContract,
  DEFAULT_BTW_QUESTION,
  type BtwEntry,
  type LiveActivitySummary,
} from "./src/contract.js";
import {
  BTW_WORKER_INSTRUCTIONS,
  BTW_WORKER_ROLE,
  BtwRunner,
  type BtwRunnerSettings,
} from "./src/runner.js";
import { BTW_STORAGE_MIGRATIONS, BtwStorage } from "./src/storage.js";

const BTW_REALTIME_CHANNEL = "btw:updated";

const REASONING_LEVELS = ["default", "low", "medium", "high"] as const;

function parseReasoningLevel(value: string): BtwRunnerSettings["reasoningLevel"] {
  if (value === "low" || value === "medium" || value === "high") {
    return value;
  }
  return "default";
}

function formatStatusText(activity: LiveActivitySummary): string {
  const lines = [
    `Thread: ${activity.title} (${activity.threadId})`,
    `Status: ${activity.status}${activity.currentTurnElapsedMs !== null ? ` · running ${formatDuration(activity.currentTurnElapsedMs)}` : ""}`,
    `Provider: ${activity.providerId}${activity.model ? ` (${activity.model})` : ""}`,
    `Files changed: ${activity.filesChangedCount} · Pending approvals/questions: ${activity.pendingInteractionsCount} · Background tasks: ${activity.backgroundTasksCount} · Active children: ${activity.activeChildThreadsCount}`,
  ];
  if (activity.inProgressItems.length > 0) {
    lines.push("In-progress:");
    for (const item of activity.inProgressItems) {
      const elapsed = item.elapsedMs !== null ? ` (${formatDuration(item.elapsedMs)})` : "";
      lines.push(
        `  - [${item.kind}${elapsed}] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

function resolveCliThreadId(
  explicitThreadId: string | undefined,
  ctxThreadId: string | undefined,
): string {
  const resolved = explicitThreadId?.trim() || ctxThreadId?.trim() || "";
  if (resolved.length === 0) {
    throw new PluginCliError("No target thread specified.", {
      code: "missing_thread_id",
      hint: "Pass --thread <threadId> or run inside a BB thread.",
    });
  }
  return resolved;
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    providerId: {
      type: "string",
      label: "Provider ID",
      default: "",
    },
    model: {
      type: "string",
      label: "Model ID",
      default: "",
    },
    reasoningLevel: {
      type: "select",
      label: "Reasoning level",
      options: [...REASONING_LEVELS],
      experimental_optionLabels: {
        default: "Provider default",
        low: "Low (fastest)",
        medium: "Medium",
        high: "High",
      },
      default: "low",
    },
    keepWarmSession: {
      type: "boolean",
      label: "Keep warm hidden worker per thread",
      default: true,
    },
    timeoutSeconds: {
      type: "number",
      label: "Response timeout (seconds)",
      experimental_schema: z.number().int().min(10).max(300),
      default: 60,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...BTW_STORAGE_MIGRATIONS]);
  const storage = new BtwStorage(db);
  storage.failStaleRunningEntries(Date.now());

  const runner = new BtwRunner(() => bb.sdk, bb.log);

  async function readRunnerSettings(): Promise<BtwRunnerSettings> {
    const current = await settings.get();
    return {
      providerId: current.providerId,
      model: current.model,
      reasoningLevel: parseReasoningLevel(current.reasoningLevel),
      keepWarmSession: current.keepWarmSession,
      timeoutSeconds: current.timeoutSeconds,
    };
  }

  function notifyThread(threadId: string): void {
    bb.rpc.experimental_invalidate([`btw:${threadId}`]);
    bb.realtime.publish(BTW_REALTIME_CHANNEL, { threadId });
  }

  async function askBtw(args: {
    threadId: string;
    question: string;
    providerId?: string;
    model?: string;
    fresh?: boolean;
    signal?: AbortSignal;
  }): Promise<BtwEntry> {
    const startedAt = Date.now();
    const runnerSettings = await readRunnerSettings();
    const snapshot = await collectLiveThreadSnapshot(bb.sdk, args.threadId, {
      ...(args.signal ? { signal: args.signal } : {}),
      now: startedAt,
    });

    const entryId = `btw_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const initialProvider =
      args.providerId?.trim() ||
      runnerSettings.providerId.trim() ||
      snapshot.sourceThread.providerId;
    const initialModel =
      args.model?.trim() ||
      runnerSettings.model.trim() ||
      (initialProvider === snapshot.sourceThread.providerId
        ? snapshot.sourceThread.model
        : null);

    storage.insertRunning({
      id: entryId,
      sourceThreadId: args.threadId,
      question: args.question,
      providerId: initialProvider,
      model: initialModel,
      snapshotSeq: snapshot.activity.latestSeq,
      snapshotStatus: snapshot.activity.status,
      createdAt: startedAt,
    });
    notifyThread(args.threadId);

    try {
      const result = await runner.ask({
        snapshot,
        question: args.question,
        settings: runnerSettings,
        ...(args.providerId ? { overrideProviderId: args.providerId } : {}),
        ...(args.model ? { overrideModel: args.model } : {}),
        ...(args.fresh !== undefined ? { fresh: args.fresh } : {}),
        ...(args.signal ? { signal: args.signal } : {}),
      });
      const completedAt = Date.now();
      const updated = storage.markCompleted({
        id: entryId,
        answer: result.answer,
        providerId: result.providerId,
        model: result.model,
        completedAt,
        durationMs: Math.max(0, completedAt - startedAt),
      });
      notifyThread(args.threadId);
      if (updated === null) {
        throw new Error("BTW entry disappeared before completion");
      }
      return updated;
    } catch (error) {
      const completedAt = Date.now();
      const message = error instanceof Error ? error.message : String(error);
      const failed = storage.markError({
        id: entryId,
        errorMessage: message,
        completedAt,
        durationMs: Math.max(0, completedAt - startedAt),
      });
      notifyThread(args.threadId);
      if (failed !== null) {
        return failed;
      }
      throw error;
    }
  }

  bb.agents.configure((context) => {
    const isBtwWorker =
      context.origin.pluginId === bb.pluginId &&
      context.pluginMetadata.role === BTW_WORKER_ROLE;
    if (isBtwWorker) {
      return {
        tools: [],
        skills: [],
        instructions: BTW_WORKER_INSTRUCTIONS,
      };
    }
    return {
      tools: [],
      skills: ["btw"],
    };
  });

  bb.rpc.register(btwRpcContract, {
    async state({ threadId }, context) {
      const snapshot = await collectLiveThreadSnapshot(bb.sdk, threadId, {
        signal: context.experimental_signal,
      });
      return {
        activity: snapshot.activity,
        entries: storage.listByThread(threadId),
        hasWarmSession: runner.hasWarmSession(threadId),
      };
    },
    async ask(input, context) {
      return askBtw({
        threadId: input.threadId,
        question: input.question,
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.fresh !== undefined ? { fresh: input.fresh } : {}),
        signal: context.experimental_signal,
      });
    },
    async clear({ threadId }) {
      const deleted = storage.clearThread(threadId);
      await runner.resetSession(threadId);
      notifyThread(threadId);
      return { deleted };
    },
    async resetSession({ threadId }) {
      const reset = await runner.resetSession(threadId);
      notifyThread(threadId);
      return { reset };
    },
    async snapshot({ threadId }, context) {
      const snap = await collectLiveThreadSnapshot(bb.sdk, threadId, {
        signal: context.experimental_signal,
      });
      return {
        activity: snap.activity,
        promptPreview: snap.promptContext,
      };
    },
    async setModelSettings(input, context) {
      if (context.experimental_caller.kind !== "client") {
        throw new Error("Only client sessions may update BTW model settings");
      }
      const next = await settings.experimental_set({
        ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.reasoningLevel !== undefined
          ? { reasoningLevel: input.reasoningLevel }
          : {}),
      });
      return {
        providerId: next.providerId,
        model: next.model,
        reasoningLevel: next.reasoningLevel,
      };
    },
  });

  bb.events.on("thread.archived", async ({ thread }) => {
    await runner.resetSession(thread.id);
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    await runner.resetSession(thread.id);
    storage.clearThread(thread.id);
  });

  bb.background.schedule("warm-worker-sweep", "*/10 * * * *", async () => {
    const swept = await runner.sweepIdleWorkers(Date.now());
    if (swept > 0) {
      bb.log.info(`Swept ${swept} idle BTW worker session(s)`);
    }
  });

  bb.onDispose(async () => {
    await runner.disposeAll();
  });

  bb.cli.register(
    defineCli({
      name: "btw",
      summary:
        "Ask ephemeral side questions about a thread's live in-progress state without interrupting it",
      description:
        "Inspect what a running or idle BB thread is doing right now without steering it or polluting its conversation context.",
      commands: {
        ask: cliCommand({
          summary: "Ask a /btw question against a thread's live snapshot",
          positionals: [
            {
              name: "question",
              description: "Side question (defaults to summarizing live progress)",
              required: false,
            },
          ],
          options: {
            thread: {
              type: "string",
              aliases: ["t"],
              description: "Target thread ID (defaults to current thread)",
            },
            provider: {
              type: "string",
              description: "Override provider ID for this /btw answer",
            },
            model: {
              type: "string",
              description: "Override model ID for this /btw answer",
            },
            fresh: {
              type: "boolean",
              description: "Start a fresh hidden worker instead of reusing the warm session",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input, ctx) {
            const threadId = resolveCliThreadId(input.options.thread, ctx.threadId);
            const question = input.positionals.question?.trim() || DEFAULT_BTW_QUESTION;
            const entry = await askBtw({
              threadId,
              question,
              ...(input.options.provider ? { providerId: input.options.provider } : {}),
              ...(input.options.model ? { model: input.options.model } : {}),
              ...(input.options.fresh ? { fresh: true } : {}),
              signal: ctx.signal,
            });
            if (input.options.json) {
              return {
                exitCode: entry.status === "error" ? 1 : 0,
                stdout: JSON.stringify(entry, null, 2),
              };
            }
            if (entry.status === "error") {
              throw new PluginCliError(entry.errorMessage ?? "BTW request failed", {
                code: "btw_failed",
              });
            }
            return { exitCode: 0, stdout: entry.answer };
          },
        }),
        status: cliCommand({
          summary: "Show instant live activity summary for a thread (no LLM call)",
          options: {
            thread: {
              type: "string",
              aliases: ["t"],
              description: "Target thread ID (defaults to current thread)",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input, ctx) {
            const threadId = resolveCliThreadId(input.options.thread, ctx.threadId);
            const snap = await collectLiveThreadSnapshot(bb.sdk, threadId, {
              signal: ctx.signal,
            });
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(snap.activity, null, 2) };
            }
            return { exitCode: 0, stdout: formatStatusText(snap.activity) };
          },
        }),
        history: cliCommand({
          summary: "List previous /btw questions and answers for a thread",
          options: {
            thread: {
              type: "string",
              aliases: ["t"],
              description: "Target thread ID (defaults to current thread)",
            },
            limit: {
              type: "integer",
              min: 1,
              max: 50,
              default: 10,
              description: "Maximum entries to return (1-50)",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input, ctx) {
            const threadId = resolveCliThreadId(input.options.thread, ctx.threadId);
            const limit = Math.max(1, Math.min(50, input.options.limit));
            const entries = storage.listByThread(threadId, limit);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(entries, null, 2) };
            }
            if (entries.length === 0) {
              return { exitCode: 0, stdout: "No BTW history for this thread." };
            }
            const lines = entries.map((entry) => {
              const header = `[${entry.status}] Q: ${entry.question}`;
              const body =
                entry.status === "error"
                  ? `Error: ${entry.errorMessage ?? "unknown"}`
                  : entry.answer;
              return `${header}\n${body}`;
            });
            return { exitCode: 0, stdout: lines.join("\n\n---\n\n") };
          },
        }),
        clear: cliCommand({
          summary: "Clear /btw history and stop any warm worker for a thread",
          options: {
            thread: {
              type: "string",
              aliases: ["t"],
              description: "Target thread ID (defaults to current thread)",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON",
            },
          },
          async run(input, ctx) {
            const threadId = resolveCliThreadId(input.options.thread, ctx.threadId);
            const deleted = storage.clearThread(threadId);
            await runner.resetSession(threadId);
            notifyThread(threadId);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ threadId, deleted }) };
            }
            return {
              exitCode: 0,
              stdout: `Cleared ${deleted} BTW entry(ies) for ${threadId}.`,
            };
          },
        }),
      },
    }),
  );
}
