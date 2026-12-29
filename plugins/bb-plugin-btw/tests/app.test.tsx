// @vitest-environment jsdom
import {
  experimental_makeActionContext,
  experimental_makePanelController,
} from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BTW_TAB_ID, extractBtwComposerQuestion } from "../src/contract.js";

describe("bb-plugin-btw frontend", () => {
  it("parses leading /btw prompts cleanly", () => {
    expect(extractBtwComposerQuestion("/btw что происходит?")).toBe(
      "что происходит?",
    );
    expect(extractBtwComposerQuestion("  /BTW   ")).toBe("");
    expect(extractBtwComposerQuestion("normal message")).toBeNull();
  });

  it("registers fixed thread tab, shortcut command, composer actions, and settings section", async () => {
    const app = await loadPluginApp(() => import("../app.js"));

    const tab = app.tabs.find(
      (
        t,
      ): t is Extract<
        (typeof app.tabs)[number],
        { availability: "fixed"; context: { kind: "thread" } }
      > =>
        t.id === BTW_TAB_ID &&
        t.availability === "fixed" &&
        t.context.kind === "thread",
    );
    expect(tab).toBeDefined();
    if (!tab) {
      throw new Error("Expected fixed thread tab");
    }
    expect(tab?.availability).toBe("fixed");
    expect(tab?.context).toEqual({ kind: "thread" });

    const toggleCmd = app.commands.find((c) => c.id === "toggle-btw");
    expect(toggleCmd).toBeDefined();
    expect(toggleCmd?.defaultShortcut).toMatchObject({
      key: "b",
      mod: true,
      shift: true,
    });

    const toggleTab = vi.fn(() => true);
    const openTab = vi.fn(() => true);
    const replace = vi.fn();

    toggleCmd?.run({
      ...experimental_makeActionContext({
        panel: experimental_makePanelController({ toggleTab, openTab }),
      }),
      threadId: "thr_1",
      projectId: "proj_1",
    });
    expect(toggleTab).toHaveBeenCalledTimes(1);

    const composerCustomization = app.composerCustomizations[0];
    expect(composerCustomization?.sendMenu?.[0]?.id).toBe("ask-btw");
    expect(composerCustomization?.plusMenu?.[0]?.id).toBe("open-btw");

    const fakeComposer = {
      text: "/btw какие файлы изменены?",
      replace,
    };
    composerCustomization?.sendMenu?.[0]?.run({
      ...experimental_makeActionContext({
        panel: experimental_makePanelController({ openTab }),
      }),
      composer: fakeComposer as never,
    });

    expect(replace).toHaveBeenCalledWith({ text: "", mentions: [] });
    expect(openTab).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          initialQuestion: "какие файлы изменены?",
          autoSubmit: true,
        }),
      }),
    );

    expect(
      app.settingsSections.some((section) => section.id === "btw-model-picker"),
    ).toBe(true);
  });

  it("renders live status, quick prompts, and asks /btw via RPC", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const tab = app.tabs.find(
      (
        t,
      ): t is Extract<
        (typeof app.tabs)[number],
        { availability: "fixed"; context: { kind: "thread" } }
      > =>
        t.id === BTW_TAB_ID &&
        t.availability === "fixed" &&
        t.context.kind === "thread",
    );
    expect(tab).toBeDefined();
    if (!tab) {
      throw new Error("Expected fixed thread tab");
    }

    const now = Date.now();
    const entries: Array<Record<string, unknown>> = [];
    const askSpy = vi.fn(async (input: unknown) => {
      const { question } = input as { question: string };
      const created = {
        id: "btw_1",
        sourceThreadId: "thr_1",
        question,
        answer: "Тесты миграций сейчас на 80%, ошибок нет.",
        status: "completed",
        errorMessage: null,
        providerId: "codex",
        model: "gpt-5",
        snapshotSeq: 14,
        snapshotStatus: "active",
        createdAt: now,
        completedAt: now + 1200,
        durationMs: 1200,
      };
      entries.push(created);
      return created;
    });

    const slot = renderSlot(
      tab!,
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        rpc: {
          state: () => ({
            activity: {
              threadId: "thr_1",
              title: "Migration",
              status: "active",
              providerId: "codex",
              model: "gpt-5",
              currentTurnElapsedMs: 65_000,
              inProgressItems: [
                {
                  kind: "command",
                  label: "Run migration tests",
                  detail: "Running 0042 backfill...",
                  elapsedMs: 42_000,
                },
              ],
              pendingInteractionsCount: 0,
              backgroundTasksCount: 1,
              activeChildThreadsCount: 0,
              filesChangedCount: 2,
              latestSeq: 14,
              capturedAt: now,
            },
            entries: [...entries],
            hasWarmSession: entries.length > 0,
          }),
          ask: askSpy,
        },
      },
    );

    await slot.findByText(/Run migration tests/);
    const quickBtn = await slot.findByText("Что сейчас происходит?");
    fireEvent.click(quickBtn);

    await waitFor(() => {
      expect(askSpy).toHaveBeenCalledTimes(1);
    });
    await slot.findByText(/Тесты миграций сейчас на 80%/);
    slot.lifecycle.unmount();
  });
});
