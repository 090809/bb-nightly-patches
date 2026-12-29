import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import { ReminderScheduler } from "../src/scheduler.js";
import { REMINDER_STORAGE_MIGRATIONS, ReminderStorage } from "../src/storage.js";
import {
  parseAtTimestamp,
  parseDurationMs,
  resolveDueAtInput,
} from "../src/time.js";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

describe("time parsing", () => {
  it("parses single and compound durations and rejects invalid values", () => {
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("15m")).toBe(900_000);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    expect(parseDurationMs("2d 4h")).toBe((2 * 24 + 4) * 3_600_000);
    expect(parseDurationMs("")).toBeNull();
    expect(parseDurationMs("0m")).toBeNull();
    expect(parseDurationMs("15x")).toBeNull();
    expect(parseDurationMs("400d")).toBeNull();
  });

  it("rolls HH:MM past current time to tomorrow and validates calendar dates", () => {
    const now = new Date(2026, 10, 30, 14, 0, 0, 0).getTime();
    const laterToday = parseAtTimestamp("18:30", now);
    expect(laterToday).toBe(new Date(2026, 10, 30, 18, 30, 0, 0).getTime());

    const rolledTomorrow = parseAtTimestamp("09:15", now);
    expect(rolledTomorrow).toBe(new Date(2026, 11, 1, 9, 15, 0, 0).getTime());

    const explicitTomorrow = parseAtTimestamp("tomorrow 10:00", now);
    expect(explicitTomorrow).toBe(new Date(2026, 11, 1, 10, 0, 0, 0).getTime());

    expect(parseAtTimestamp("2026-02-30 10:00", now)).toBeNull();
  });

  it("enforces mutual exclusivity and future timestamps", () => {
    const now = Date.UTC(2026, 10, 30, 10, 0, 0);
    expect(resolveDueAtInput({ in: "10m", at: "18:00" }, now).ok).toBe(false);
    expect(resolveDueAtInput({}, now).ok).toBe(false);
    expect(
      resolveDueAtInput({ at: "2026-11-30T09:00:00Z" }, now),
    ).toMatchObject({ ok: false, code: "time_in_past" });
    expect(resolveDueAtInput({ in: "20m" }, now)).toEqual({
      ok: true,
      dueAt: now + 20 * 60_000,
    });
  });
});

describe("reminders plugin backend", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  async function setupHost(options?: {
    callRpc?: (req: {
      pluginId: string;
      method: string;
      input: unknown;
    }) => Promise<unknown>;
    getThread?: (input: { threadId: string }) => Promise<unknown>;
    sendThread?: (input: unknown) => Promise<unknown>;
  }) {
    const sendCalls: Array<{
      pluginId: string;
      method: string;
      input: unknown;
    }> = [];
    const threadSendCalls: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "reminders",
      sdk: {
        threads: {
          get: async (input: { threadId: string }) => {
            if (options?.getThread) {
              return (await options.getThread(input)) as ReturnType<
                typeof makeThreadResponse
              >;
            }
            return makeThreadResponse({
              id: input.threadId,
              title: "Deploy pipeline",
            });
          },
          send: async (input: unknown) => {
            threadSendCalls.push(input);
            if (options?.sendThread) {
              return await options.sendThread(input);
            }
            return { delivery: "sent" };
          },
        },
        plugins: {
          callRpc: async (request: {
            pluginId: string;
            method: string;
            input?: unknown;
          }) => {
            sendCalls.push({
              pluginId: request.pluginId,
              method: request.method,
              input: request.input ?? null,
            });
            if (options?.callRpc) {
              return await options.callRpc({
                pluginId: request.pluginId,
                method: request.method,
                input: request.input ?? null,
              });
            }
            return { ok: true, channels: ["desktop", "mobile"] };
          },
        },
      },
    });
    await plugin(bb);
    disposers.push(() => harness.lifecycle.dispose());
    return { bb, harness, sendCalls, threadSendCalls };
  }

  it("uses public SDK imports only", async () => {
    const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [
        /^react(\/|$)/,
        /^react-dom(\/|$)/,
        /^sonner$/,
        /^vitest(\/|$)/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^class-variance-authority$/,
        /^vaul$/,
        /^@radix-ui\//,
        /^@testing-library\//,
        /^@\//,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("creates, lists, snoozes, fires, and cancels reminders via RPC", async () => {
    const { harness, sendCalls } = await setupHost();
    const dueAt = Date.now() + 60_000;

    const created = (await harness.behavior.callRpc("create", {
      title: "Check canary rollout",
      body: "Verify error rate is zero",
      dueAt,
      threadId: "thr_deploy1",
      origin: "ui",
    })) as { reminder: { id: string; threadTitle: string | null; status: string } };

    expect(created.reminder.id).toMatch(/^rem_/);
    expect(created.reminder.threadTitle).toBe("Deploy pipeline");
    expect(created.reminder.status).toBe("pending");

    const summary = (await harness.behavior.callRpc("summary", null)) as {
      pendingCount: number;
      nextDueAt: number | null;
    };
    expect(summary.pendingCount).toBe(1);
    expect(summary.nextDueAt).toBe(dueAt);

    const fired = (await harness.behavior.callRpc("fireNow", {
      id: created.reminder.id,
    })) as {
      reminder: { status: string; deliveredChannels: string[] };
    };
    expect(fired.reminder.status).toBe("fired");
    expect(fired.reminder.deliveredChannels).toEqual(["desktop", "mobile"]);
    expect(sendCalls).toEqual([
      {
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: "Check canary rollout",
          body: "Verify error rate is zero",
          threadId: "thr_deploy1",
        },
      },
    ]);

    const snoozedDue = Date.now() + 120_000;
    const snoozed = (await harness.behavior.callRpc("snooze", {
      id: created.reminder.id,
      dueAt: snoozedDue,
    })) as { reminder: { status: string; dueAt: number } };
    expect(snoozed.reminder.status).toBe("pending");
    expect(snoozed.reminder.dueAt).toBe(snoozedDue);

    const cancelled = (await harness.behavior.callRpc("cancel", {
      id: created.reminder.id,
    })) as { reminder: { status: string } };
    expect(cancelled.reminder.status).toBe("cancelled");
  });

  it("falls back to standalone notification when linked thread was deleted", async () => {
    let calls = 0;
    const { harness, sendCalls } = await setupHost({
      callRpc: async (request) => {
        calls += 1;
        if (calls === 1) {
          throw new experimental_BbHttpError({
            status: 404,
            code: "thread_not_found",
            message: "Thread not found",
            body: null,
          });
        }
        return { ok: true, channels: ["web"] };
      },
    });

    const created = (await harness.behavior.callRpc("create", {
      title: "Deleted thread reminder",
      dueAt: Date.now() + 60_000,
      threadId: "thr_gone",
      origin: "ui",
    })) as { reminder: { id: string } };

    const fired = (await harness.behavior.callRpc("fireNow", {
      id: created.reminder.id,
    })) as {
      reminder: {
        status: string;
        threadId: string | null;
        deliveredChannels: string[];
      };
    };

    expect(fired.reminder.status).toBe("fired");
    expect(fired.reminder.threadId).toBeNull();
    expect(fired.reminder.deliveredChannels).toEqual(["web"]);
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.input).toEqual({
      title: "Deleted thread reminder",
      body: "",
    });
  });

  it("marks reminder failed when push-notifications delivers to zero channels", async () => {
    const { harness } = await setupHost({
      callRpc: async () => ({ ok: true, channels: [] }),
    });

    const created = (await harness.behavior.callRpc("create", {
      title: "Silent failure check",
      dueAt: Date.now() + 60_000,
      origin: "ui",
    })) as { reminder: { id: string } };

    const result = (await harness.behavior.callRpc("fireNow", {
      id: created.reminder.id,
    })) as { reminder: { status: string; errorMessage: string | null } };

    expect(result.reminder.status).toBe("failed");
    expect(result.reminder.errorMessage).toContain("No notification channel");
  });

  it("supports CLI add, list, show, snooze, cancel, and delete", async () => {
    const { harness } = await setupHost();

    const added = await harness.behavior.runCli(
      ["add", "Check logs", "--in", "30m", "--body", "API gateway", "--json"],
      { threadId: "thr_cli1" },
    );
    expect(added.exitCode).toBe(0);
    const addedJson = JSON.parse(added.stdout ?? "{}") as {
      ok: boolean;
      reminder: { id: string; threadId: string | null };
    };
    expect(addedJson.ok).toBe(true);
    expect(addedJson.reminder.threadId).toBe("thr_cli1");

    const listed = await harness.behavior.runCli(["list", "--json"]);
    expect(listed.exitCode).toBe(0);
    const listedJson = JSON.parse(listed.stdout ?? "{}") as {
      reminders: Array<{ id: string }>;
    };
    expect(listedJson.reminders.map((r) => r.id)).toContain(addedJson.reminder.id);

    const snoozed = await harness.behavior.runCli([
      "snooze",
      addedJson.reminder.id,
      "--in",
      "45m",
      "--json",
    ]);
    expect(snoozed.exitCode).toBe(0);

    const cancelled = await harness.behavior.runCli([
      "cancel",
      addedJson.reminder.id,
      "--json",
    ]);
    expect(cancelled.exitCode).toBe(0);

    const deleted = await harness.behavior.runCli([
      "delete",
      addedJson.reminder.id,
      "--json",
    ]);
    expect(deleted.exitCode).toBe(0);
  });

  it("supports native agent tools reminder_create, reminder_list, reminder_snooze, reminder_cancel", async () => {
    const { harness } = await setupHost();

    const createRes = await harness.behavior.callAgentTool(
      "reminder_create",
      {
        title: "Ping team about release",
        in: "25m",
      },
      { threadId: "thr_agent1" },
    );
    const createText =
      typeof createRes === "string"
        ? createRes
        : createRes.content[0]?.type === "text"
          ? createRes.content[0].text
          : "";
    const parsedCreate = JSON.parse(createText) as {
      ok: boolean;
      reminder: { id: string; threadId: string | null; origin: string };
    };
    expect(parsedCreate.ok).toBe(true);
    expect(parsedCreate.reminder.threadId).toBe("thr_agent1");
    expect(parsedCreate.reminder.origin).toBe("agent");

    const listRes = await harness.behavior.callAgentTool("reminder_list", {
      status: "pending",
    });
    const listText =
      typeof listRes === "string"
        ? listRes
        : listRes.content[0]?.type === "text"
          ? listRes.content[0].text
          : "";
    expect(JSON.parse(listText).reminders).toHaveLength(1);

    const cancelRes = await harness.behavior.callAgentTool("reminder_cancel", {
      id: parsedCreate.reminder.id,
    });
    const cancelText =
      typeof cancelRes === "string"
        ? cancelRes
        : cancelRes.content[0]?.type === "text"
          ? cancelRes.content[0].text
          : "";
    expect(JSON.parse(cancelText).reminder.status).toBe("cancelled");
  });

  it("delivers due reminders automatically in scheduler loop and exits cleanly on abort", async () => {
    let fakeNow = 1_700_000_000_000;
    const callRpc = vi.fn(async () => ({ ok: true, channels: ["desktop"] }));
    const { bb, harness } = createFakePluginHost({
      pluginId: "reminders",
      sdk: {
        plugins: { callRpc },
      },
    });
    disposers.push(() => harness.lifecycle.dispose());

    const db = bb.storage.database();
    bb.storage.migrate(db, [...REMINDER_STORAGE_MIGRATIONS]);
    const storage = new ReminderStorage(db);
    const scheduler = new ReminderScheduler(bb, storage, () => fakeNow);

    const overdue = storage.create({
      title: "Missed while offline",
      body: "",
      dueAt: fakeNow - 5_000,
      action: "notify",
      threadId: null,
      threadTitle: null,
      origin: "cli",
      now: fakeNow - 60_000,
    });
    const future = storage.create({
      title: "Future reminder",
      body: "",
      dueAt: fakeNow + 60_000,
      action: "notify",
      threadId: null,
      threadTitle: null,
      origin: "cli",
      now: fakeNow,
    });

    const controller = new AbortController();
    const loopPromise = scheduler.runLoop(controller.signal);

    await vi.waitFor(() => {
      expect(storage.get(overdue.id)?.status).toBe("fired");
    });
    expect(storage.get(future.id)?.status).toBe("pending");
    expect(callRpc).toHaveBeenCalledTimes(1);

    controller.abort();
    await loopPromise;
  });

  it("wakes the linked thread for action='wake' and rejects wake without a thread", async () => {
    const { harness, sendCalls, threadSendCalls } = await setupHost();

    const rejected = await harness.behavior.callAgentTool(
      "reminder_create",
      {
        title: "Wake without thread",
        in: "10m",
        action: "wake",
        attachCurrentThread: false,
      },
      { threadId: "thr_wake1" },
    );
    expect(typeof rejected !== "string" && rejected.isError).toBe(true);

    const createRes = await harness.behavior.callAgentTool(
      "reminder_create",
      {
        title: "Check MR build_fe:mr",
        body: "Once green, trigger e2e:multimaster-cache.",
        in: "8m",
        action: "wake",
      },
      { threadId: "thr_wake1" },
    );
    const createText =
      typeof createRes === "string"
        ? createRes
        : createRes.content[0]?.type === "text"
          ? createRes.content[0].text
          : "";
    const parsed = JSON.parse(createText) as {
      ok: boolean;
      action: string;
      behavior: string;
      reminder: { id: string; action: string; threadId: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.action).toBe("wake");
    expect(parsed.behavior).toContain("thr_wake1");

    const fired = (await harness.behavior.callRpc("fireNow", {
      id: parsed.reminder.id,
    })) as {
      reminder: {
        status: string;
        wokenThread: boolean;
        deliveredChannels: string[];
      };
    };
    expect(fired.reminder.status).toBe("fired");
    expect(fired.reminder.wokenThread).toBe(true);
    expect(fired.reminder.deliveredChannels).toEqual([]);
    expect(sendCalls).toHaveLength(0);
    expect(threadSendCalls).toHaveLength(1);
    expect(threadSendCalls[0]).toMatchObject({
      threadId: "thr_wake1",
      mode: "steer-if-active",
      input: [
        {
          type: "text",
          text: `[bb reminder due:${parsed.reminder.id}]\n\nCheck MR build_fe:mr\n\nOnce green, trigger e2e:multimaster-cache.`,
        },
      ],
    });
  });

  it("handles action='both' with partial push failure without losing thread wake-up", async () => {
    const { harness, threadSendCalls } = await setupHost({
      callRpc: async () => ({ ok: true, channels: [] }),
    });

    const added = await harness.behavior.runCli(
      ["add", "Check pipeline", "--in", "5m", "--action", "both", "--json"],
      { threadId: "thr_both1" },
    );
    expect(added.exitCode).toBe(0);
    const { reminder } = JSON.parse(added.stdout ?? "{}") as {
      reminder: { id: string; action: string };
    };
    expect(reminder.action).toBe("both");

    const fired = (await harness.behavior.callRpc("fireNow", {
      id: reminder.id,
    })) as {
      reminder: {
        status: string;
        wokenThread: boolean;
        deliveredChannels: string[];
        errorMessage: string | null;
      };
    };
    expect(fired.reminder.status).toBe("fired");
    expect(fired.reminder.wokenThread).toBe(true);
    expect(fired.reminder.deliveredChannels).toEqual([]);
    expect(fired.reminder.errorMessage).toContain("Push failed:");
    expect(threadSendCalls).toHaveLength(1);
  });

  it("retries transient push notification failures before succeeding", async () => {
    let attempts = 0;
    const callRpc = vi.fn(async () => {
      attempts += 1;
      if (attempts < 2) {
        throw new Error("temporary network timeout");
      }
      return { ok: true, channels: ["mobile"] };
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "reminders",
      sdk: { plugins: { callRpc } },
    });
    disposers.push(() => harness.lifecycle.dispose());

    const db = bb.storage.database();
    bb.storage.migrate(db, [...REMINDER_STORAGE_MIGRATIONS]);
    const storage = new ReminderStorage(db);
    const scheduler = new ReminderScheduler(bb, storage, () => 1_700_000_000_000, 0);

    const reminder = storage.create({
      title: "Flaky network push",
      body: "Retry test",
      dueAt: 1_699_999_999_000,
      action: "notify",
      threadId: null,
      threadTitle: null,
      origin: "cli",
      now: 1_699_999_900_000,
    });

    const delivered = await scheduler.deliverReminder(reminder.id);
    expect(delivered?.status).toBe("fired");
    expect(delivered?.deliveredChannels).toEqual(["mobile"]);
    expect(callRpc).toHaveBeenCalledTimes(2);
  });
});
