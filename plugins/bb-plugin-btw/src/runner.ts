import type { PluginBbSdk, PluginLogger } from "@get-bb/plugin-sdk";
import type { LiveThreadSnapshot } from "./context.js";

export const BTW_WORKER_ROLE = "btw-worker";
export const WARM_WORKER_IDLE_MS = 15 * 60 * 1000;
export const MAX_ASKS_PER_WARM_WORKER = 12;

export const BTW_WORKER_INSTRUCTIONS = [
  "You are an ephemeral /btw live-thread inspector inside BB.",
  "Answer the user's question concisely and directly in the same language as the user's question.",
  "Base your answer strictly on the live thread snapshot provided in each message.",
  "Do NOT invoke any tools, do NOT run shell commands, do NOT read or edit workspace files, and do NOT spawn subagents.",
  "When a turn is currently running, clearly highlight: (1) what is actively executing right now and for how long, (2) any pending approvals/questions/blockers, (3) what has already been completed or edited, and (4) any errors or stalls.",
  "If a detail is not present in the snapshot, state that plainly rather than guessing.",
].join("\n");

export interface BtwRunnerSettings {
  providerId: string;
  model: string;
  reasoningLevel: "default" | "low" | "medium" | "high";
  keepWarmSession: boolean;
  timeoutSeconds: number;
}

interface WarmWorker {
  workerThreadId: string;
  providerId: string;
  model: string | null;
  reasoningLevel: string;
  lastUsedAt: number;
  askCount: number;
}

export interface BtwAskParams {
  snapshot: LiveThreadSnapshot;
  question: string;
  settings: BtwRunnerSettings;
  overrideProviderId?: string;
  overrideModel?: string;
  fresh?: boolean;
  signal?: AbortSignal;
}

export interface BtwAskResult {
  answer: string;
  providerId: string;
  model: string | null;
}

function buildBtwPrompt(args: {
  snapshot: LiveThreadSnapshot;
  question: string;
  isWarmFollowUp: boolean;
}): string {
  const modeNote = args.isWarmFollowUp
    ? "Updated live snapshot of the inspected thread (replaces earlier live status):"
    : "Live snapshot of the inspected thread:";

  return [
    "Answer the user's /btw side question strictly from the live thread snapshot below.",
    "Do NOT call any tools, do NOT run commands, do NOT edit files. Reply concisely in the user's language.",
    "",
    modeNote,
    "<thread_live_snapshot>",
    args.snapshot.promptContext,
    "</thread_live_snapshot>",
    "",
    `User /btw question: ${args.question}`,
  ].join("\n");
}

function resolveTargetExecution(
  params: BtwAskParams,
): {
  providerId: string;
  model: string | null;
  reasoningLevel: "low" | "medium" | "high" | undefined;
} {
  const explicitProvider = params.overrideProviderId?.trim() || "";
  const settingsProvider = params.settings.providerId.trim();
  const sourceProvider = params.snapshot.sourceThread.providerId;

  const providerId = explicitProvider || settingsProvider || sourceProvider;

  const explicitModel = params.overrideModel?.trim() || "";
  const settingsModel = params.settings.model.trim();
  let model: string | null = null;
  if (explicitModel.length > 0) {
    model = explicitModel;
  } else if (settingsModel.length > 0 && (!explicitProvider || explicitProvider === settingsProvider)) {
    model = settingsModel;
  } else if (providerId === sourceProvider && params.snapshot.sourceThread.model) {
    model = params.snapshot.sourceThread.model;
  }

  const reasoningLevel =
    params.settings.reasoningLevel === "low" ||
    params.settings.reasoningLevel === "medium" ||
    params.settings.reasoningLevel === "high"
      ? params.settings.reasoningLevel
      : undefined;

  return { providerId, model, reasoningLevel };
}

export class BtwRunner {
  private readonly warmWorkers = new Map<string, WarmWorker>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly getSdk: () => PluginBbSdk,
    private readonly log: PluginLogger,
  ) {}

  hasWarmSession(sourceThreadId: string): boolean {
    return this.warmWorkers.has(sourceThreadId);
  }

  async ask(params: BtwAskParams): Promise<BtwAskResult> {
    const sourceThreadId = params.snapshot.sourceThread.id;
    const prev = this.queues.get(sourceThreadId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.executeAsk(params));

    this.queues.set(sourceThreadId, run);
    try {
      return await run;
    } finally {
      if (this.queues.get(sourceThreadId) === run) {
        this.queues.delete(sourceThreadId);
      }
    }
  }

  async resetSession(sourceThreadId: string): Promise<boolean> {
    const existing = this.warmWorkers.get(sourceThreadId);
    if (!existing) {
      return false;
    }
    this.warmWorkers.delete(sourceThreadId);
    await this.cleanupWorker(existing.workerThreadId);
    return true;
  }

  async sweepIdleWorkers(now = Date.now()): Promise<number> {
    let swept = 0;
    for (const [sourceThreadId, worker] of this.warmWorkers.entries()) {
      if (now - worker.lastUsedAt > WARM_WORKER_IDLE_MS) {
        this.warmWorkers.delete(sourceThreadId);
        await this.cleanupWorker(worker.workerThreadId);
        swept += 1;
      }
    }
    return swept;
  }

  async disposeAll(): Promise<void> {
    const workers = [...this.warmWorkers.values()];
    this.warmWorkers.clear();
    await Promise.allSettled(
      workers.map((worker) => this.cleanupWorker(worker.workerThreadId)),
    );
  }

  private async executeAsk(params: BtwAskParams): Promise<BtwAskResult> {
    const sdk = this.getSdk();
    const { sourceThread } = params.snapshot;
    const target = resolveTargetExecution(params);
    const timeoutMs = Math.max(10, Math.min(300, params.settings.timeoutSeconds)) * 1000;

    let reusable = params.fresh ? undefined : this.warmWorkers.get(sourceThread.id);
    if (
      reusable &&
      (reusable.providerId !== target.providerId ||
        reusable.model !== target.model ||
        reusable.reasoningLevel !== (target.reasoningLevel ?? "") ||
        reusable.askCount >= MAX_ASKS_PER_WARM_WORKER ||
        !params.settings.keepWarmSession)
    ) {
      this.warmWorkers.delete(sourceThread.id);
      await this.cleanupWorker(reusable.workerThreadId);
      reusable = undefined;
    }

    if (reusable) {
      const prompt = buildBtwPrompt({
        snapshot: params.snapshot,
        question: params.question,
        isWarmFollowUp: true,
      });
      try {
        await sdk.threads.send({
          threadId: reusable.workerThreadId,
          mode: "auto",
          input: [{ type: "text", text: prompt, mentions: [] }],
        });
        await sdk.threads.wait({
          threadId: reusable.workerThreadId,
          status: "idle",
          timeoutMs,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        const result = await sdk.threads.output({
          threadId: reusable.workerThreadId,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        reusable.lastUsedAt = Date.now();
        reusable.askCount += 1;
        return {
          answer: (result.output ?? "").trim() || "(Empty response from model)",
          providerId: target.providerId,
          model: target.model,
        };
      } catch (error) {
        this.log.warn(
          `Warm btw worker ${reusable.workerThreadId} failed, falling back to fresh worker: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        this.warmWorkers.delete(sourceThread.id);
        await this.cleanupWorker(reusable.workerThreadId);
        if (params.signal?.aborted) {
          throw error;
        }
      }
    }

    const prompt = buildBtwPrompt({
      snapshot: params.snapshot,
      question: params.question,
      isWarmFollowUp: false,
    });

    const worker = await sdk.threads.spawn({
      projectId: sourceThread.projectId,
      environment: sourceThread.environmentId
        ? { type: "reuse", environmentId: sourceThread.environmentId }
        : { type: "project-default" },
      providerId: target.providerId,
      ...(target.model ? { model: target.model } : {}),
      ...(target.reasoningLevel ? { reasoningLevel: target.reasoningLevel } : {}),
      permissionMode: "accept-edits",
      visibility: "hidden",
      lifecycleOwnerThreadId: sourceThread.id,
      title: `BTW: ${sourceThread.title}`.slice(0, 120),
      prompt,
      pluginMetadata: {
        role: BTW_WORKER_ROLE,
        sourceThreadId: sourceThread.id,
      },
    });

    let keepWorker = false;
    try {
      await sdk.threads.wait({
        threadId: worker.id,
        status: "idle",
        timeoutMs,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      const result = await sdk.threads.output({
        threadId: worker.id,
        ...(params.signal ? { signal: params.signal } : {}),
      });

      if (params.settings.keepWarmSession) {
        this.warmWorkers.set(sourceThread.id, {
          workerThreadId: worker.id,
          providerId: target.providerId,
          model: target.model,
          reasoningLevel: target.reasoningLevel ?? "",
          lastUsedAt: Date.now(),
          askCount: 1,
        });
        keepWorker = true;
      }

      return {
        answer: (result.output ?? "").trim() || "(Empty response from model)",
        providerId: target.providerId,
        model: target.model,
      };
    } finally {
      if (!keepWorker) {
        await this.cleanupWorker(worker.id);
      }
    }
  }

  private async cleanupWorker(workerThreadId: string): Promise<void> {
    let sdk: PluginBbSdk;
    try {
      sdk = this.getSdk();
    } catch {
      return;
    }
    try {
      await sdk.threads.archive({ threadId: workerThreadId });
    } catch (error) {
      this.log.debug(
        `Archive btw worker ${workerThreadId} skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    try {
      await sdk.threads.stop({ threadId: workerThreadId });
    } catch (error) {
      this.log.debug(
        `Stop btw worker ${workerThreadId} skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
