import { resolve } from "node:path";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import plugin from "../server.js";
import { BTW_WORKER_ROLE } from "../src/runner.js";

function createLiveThreadSdkStubs(options?: {
  workerAnswer?: string;
  warmAnswer?: string;
  failWarmSend?: boolean;
}) {
  let spawnCount = 0;
  let sendCount = 0;
  const sourceThread = makeThreadResponse({
    id: "thr_live_1",
    title: "Long database migration",
    status: "active",
    providerId: "codex",
    projectId: "proj_1",
    environmentId: "env_1",
  });

  const now = Date.now();
  const timeline = {
    rows: [
      {
        id: "turn_1",
        kind: "turn",
        threadId: "thr_live_1",
        turnId: "turn_1",
        status: "completed",
        summaryCount: 1,
        sourceSeqStart: 1,
        sourceSeqEnd: 4,
        startedAt: now - 300_000,
        createdAt: now - 300_000,
        completedAt: now - 240_000,
        children: [
          {
            id: "msg_1",
            kind: "conversation",
            role: "user",
            threadId: "thr_live_1",
            turnId: "turn_1",
            messageSeq: 1,
            text: "Investigate slow query and run migration tests",
            sourceSeqStart: 1,
            sourceSeqEnd: 1,
            startedAt: now - 300_000,
            createdAt: now - 300_000,
          },
          {
            id: "msg_2",
            kind: "conversation",
            role: "assistant",
            threadId: "thr_live_1",
            turnId: "turn_1",
            messageSeq: 4,
            text: "Found missing index on events(thread_id, seq). Starting migration run.",
            sourceSeqStart: 4,
            sourceSeqEnd: 4,
            startedAt: now - 240_000,
            createdAt: now - 240_000,
          },
        ],
      },
      {
        id: "turn_2",
        kind: "turn",
        threadId: "thr_live_1",
        turnId: "turn_2",
        status: "pending",
        summaryCount: 2,
        sourceSeqStart: 5,
        sourceSeqEnd: 12,
        startedAt: now - 95_000,
        createdAt: now - 95_000,
        completedAt: null,
        children: [
          {
            id: "fc_1",
            kind: "work",
            workKind: "file-change",
            status: "completed",
            threadId: "thr_live_1",
            turnId: "turn_2",
            callId: "call_fc_1",
            change: {
              path: "src/db/migrations/0042_events_idx.sql",
              kind: "create",
              movePath: null,
              diff: null,
              diffStats: { added: 14, removed: 0 },
            },
            sourceSeqStart: 7,
            sourceSeqEnd: 8,
            startedAt: now - 80_000,
            createdAt: now - 80_000,
          },
          {
            id: "cmd_1",
            kind: "work",
            workKind: "command",
            status: "pending",
            threadId: "thr_live_1",
            turnId: "turn_2",
            callId: "call_cmd_1",
            command: "pnpm test:migrations",
            description: "Run migration integration tests",
            cwd: "/workspace",
            source: null,
            output: "PASS 12/15\nRunning 0042_events_idx backfill benchmark...",
            exitCode: null,
            completedAt: null,
            approvalStatus: null,
            activityIntents: [],
            sourceSeqStart: 9,
            sourceSeqEnd: 12,
            startedAt: now - 60_000,
            createdAt: now - 60_000,
          },
        ],
      },
    ],
  };

  return {
    threads: {
      get: vi.fn(async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ ...sourceThread, id: threadId }),
      ),
      timeline: vi.fn(async () => timeline),
      experimental_headState: vi.fn(async () => ({
        goal: { text: "Finish migration tests cleanly" },
        pendingTodos: [{ content: "Verify 0042 index benchmark", status: "in_progress" }],
      })),
      experimental_backgroundTasks: {
        list: vi.fn(async () => ({
          tasks: [{ itemId: "bg_1", description: "vitest watch worker", status: "running" }],
        })),
      },
      interactions: {
        list: vi.fn(async () => ({
          interactions: [
            {
              id: "int_1",
              kind: "approval",
              status: "pending",
              payload: { reason: "Needs command approval" },
            },
          ],
        })),
      },
      list: vi.fn(async () => [
        makeThreadResponse({
          id: "thr_child_1",
          title: "Benchmark child worker",
          status: "active",
          parentThreadId: "thr_live_1",
        }),
      ]),
      events: {
        list: vi.fn(async () => [
          {
            seq: 14,
            type: "item/commandExecution/outputDelta",
            event: { itemId: "call_cmd_1", delta: "\nProcessed 80% of rows..." },
            createdAt: now - 1_000,
          },
        ]),
      },
      spawn: vi.fn(async (req: { title?: string; providerId?: string }) => {
        spawnCount += 1;
        return makeThreadResponse({
          id: `thr_btw_worker_${spawnCount}`,
          title: String(req.title ?? "BTW"),
          status: "active",
          providerId: String(req.providerId ?? "codex"),
        });
      }),
      send: vi.fn(async () => {
        sendCount += 1;
        if (options?.failWarmSend && sendCount === 1) {
          throw new Error("warm worker crashed");
        }
        return { accepted: true };
      }),
      wait: vi.fn(async ({ threadId }: { threadId: string }) => ({
        matched: true,
        target: { kind: "status", status: "idle" },
        threadId,
        thread: makeThreadResponse({ id: threadId, status: "idle" }),
      })),
      output: vi.fn(async () => ({
        output:
          sendCount > 0 && !options?.failWarmSend
            ? (options?.warmAnswer ?? "Updated status: benchmark is at 80%.")
            : (options?.workerAnswer ?? "Running migration tests; 0042_events_idx.sql created."),
      })),
      archive: vi.fn(async () => ({ archivedCount: 1 })),
      stop: vi.fn(async () => ({ ok: true, status: "idle" })),
    },
  };
}

describe("bb-plugin-btw server", () => {
  it("uses public SDK imports only", () => {
    const report = experimental_scanPublicSdkOnly(
      resolve(import.meta.dirname, ".."),
      {
        allow: [
          /^react($|\/)/,
          /^react-dom($|\/)/,
          /^sonner$/,
          /^clsx$/,
          /^tailwind-merge$/,
          /^class-variance-authority$/,
          /^vitest($|\/)/,
          /^vaul$/,
          /^@testing-library\//,
          /^@radix-ui\//,
          /^@\//,
        ],
      },
    );
    expect(report.violations).toEqual([]);
    expect(report.privateDependencies).toEqual([]);
  });

  it("collects live in-progress turn state, answers via hidden worker, and reuses warm session", async () => {
    const sdk = createLiveThreadSdkStubs();
    const { bb, harness } = createFakePluginHost({
      pluginId: "btw",
      sdk,
    });
    await plugin(bb);

    const stateBefore = (await harness.behavior.callRpc("state", {
      threadId: "thr_live_1",
    })) as {
      activity: {
        status: string;
        filesChangedCount: number;
        pendingInteractionsCount: number;
        backgroundTasksCount: number;
        activeChildThreadsCount: number;
        latestSeq: number;
        inProgressItems: Array<{ kind: string; label: string }>;
      };
      entries: unknown[];
      hasWarmSession: boolean;
    };

    expect(stateBefore.activity.status).toBe("active");
    expect(stateBefore.activity.filesChangedCount).toBe(1);
    expect(stateBefore.activity.pendingInteractionsCount).toBe(1);
    expect(stateBefore.activity.backgroundTasksCount).toBe(1);
    expect(stateBefore.activity.activeChildThreadsCount).toBe(1);
    expect(stateBefore.activity.latestSeq).toBe(14);
    expect(stateBefore.activity.inProgressItems[0]?.kind).toBe("command");
    expect(stateBefore.hasWarmSession).toBe(false);

    const first = (await harness.behavior.callRpc("ask", {
      threadId: "thr_live_1",
      question: "Что сейчас происходит?",
    })) as { status: string; answer: string; snapshotSeq: number };

    expect(first.status).toBe("completed");
    expect(first.answer).toContain("migration tests");
    expect(first.snapshotSeq).toBe(14);
    expect(sdk.threads.spawn).toHaveBeenCalledTimes(1);

    const spawnArg = sdk.threads.spawn.mock.calls[0]?.[0] as {
      visibility: string;
      lifecycleOwnerThreadId: string;
      prompt: string;
      pluginMetadata: Record<string, unknown>;
    };
    expect(spawnArg.visibility).toBe("hidden");
    expect(spawnArg.lifecycleOwnerThreadId).toBe("thr_live_1");
    expect(spawnArg.pluginMetadata).toEqual({
      role: BTW_WORKER_ROLE,
      sourceThreadId: "thr_live_1",
    });
    expect(spawnArg.prompt).toContain("0042_events_idx.sql");
    expect(spawnArg.prompt).toContain("Processed 80% of rows...");

    const second = (await harness.behavior.callRpc("ask", {
      threadId: "thr_live_1",
      question: "А сейчас?",
    })) as { status: string; answer: string };

    expect(second.status).toBe("completed");
    expect(second.answer).toContain("80%");
    expect(sdk.threads.spawn).toHaveBeenCalledTimes(1);
    expect(sdk.threads.send).toHaveBeenCalledTimes(1);

    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thr_live_1" }),
    });
    expect(sdk.threads.archive).toHaveBeenCalledWith({
      threadId: "thr_btw_worker_1",
    });
    expect(sdk.threads.stop).toHaveBeenCalledWith({
      threadId: "thr_btw_worker_1",
    });

    await harness.lifecycle.dispose();
  });

  it("cleans up hidden worker immediately when keepWarmSession is false", async () => {
    const sdk = createLiveThreadSdkStubs();
    const { bb, harness } = createFakePluginHost({
      pluginId: "btw",
      settings: { keepWarmSession: false },
      sdk,
    });
    await plugin(bb);

    await harness.behavior.callRpc("ask", {
      threadId: "thr_live_1",
      question: "Status?",
    });

    expect(sdk.threads.archive).toHaveBeenCalledWith({
      threadId: "thr_btw_worker_1",
    });
    expect(sdk.threads.stop).toHaveBeenCalledWith({
      threadId: "thr_btw_worker_1",
    });

    await harness.lifecycle.dispose();
  });

  it("falls back to a fresh worker if warm worker send fails", async () => {
    const sdk = createLiveThreadSdkStubs({ failWarmSend: true });
    const { bb, harness } = createFakePluginHost({
      pluginId: "btw",
      sdk,
    });
    await plugin(bb);

    await harness.behavior.callRpc("ask", {
      threadId: "thr_live_1",
      question: "First?",
    });
    const second = (await harness.behavior.callRpc("ask", {
      threadId: "thr_live_1",
      question: "Second?",
    })) as { status: string; answer: string };

    expect(second.status).toBe("completed");
    expect(sdk.threads.spawn).toHaveBeenCalledTimes(2);
    expect(sdk.threads.stop).toHaveBeenCalledWith({
      threadId: "thr_btw_worker_1",
    });

    await harness.lifecycle.dispose();
  });

  it("configures btw-worker threads with read-only instructions and no skills", async () => {
    const sdk = createLiveThreadSdkStubs();
    const { bb, harness } = createFakePluginHost({
      pluginId: "btw",
      agentSkillIds: ["btw"],
      sdk,
    });
    await plugin(bb);

    const workerConfig = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId: "btw" },
        pluginMetadata: { role: BTW_WORKER_ROLE, sourceThreadId: "thr_live_1" },
      }),
    );
    expect(workerConfig.skills).toEqual([]);
    expect(workerConfig.tools).toEqual([]);
    expect(workerConfig.instructions).toContain("Do NOT invoke any tools");

    const normalConfig = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext(),
    );
    expect(normalConfig.skills).toEqual(["btw"]);

    await harness.lifecycle.dispose();
  });

  it("supports bb btw status, ask, history, and clear CLI commands", async () => {
    const sdk = createLiveThreadSdkStubs();
    const { bb, harness } = createFakePluginHost({
      pluginId: "btw",
      sdk,
    });
    await plugin(bb);

    const statusRes = await harness.behavior.runCli([
      "status",
      "--thread",
      "thr_live_1",
      "--json",
    ]);
    expect(statusRes.exitCode).toBe(0);
    expect(JSON.parse(statusRes.stdout ?? "{}").status).toBe("active");

    const askRes = await harness.behavior.runCli([
      "ask",
      "Что делается?",
      "--thread",
      "thr_live_1",
    ]);
    expect(askRes.exitCode).toBe(0);
    expect(askRes.stdout).toContain("migration tests");

    const historyRes = await harness.behavior.runCli([
      "history",
      "--thread",
      "thr_live_1",
      "--json",
    ]);
    expect(historyRes.exitCode).toBe(0);
    expect(JSON.parse(historyRes.stdout ?? "[]")).toHaveLength(1);

    const clearRes = await harness.behavior.runCli([
      "clear",
      "--thread",
      "thr_live_1",
      "--json",
    ]);
    expect(clearRes.exitCode).toBe(0);
    expect(JSON.parse(clearRes.stdout ?? "{}").deleted).toBe(1);

    const missingThread = await harness.behavior.runCli(["status"]);
    expect(missingThread.exitCode).toBe(1);

    await harness.lifecycle.dispose();
  });
});
