// @vitest-environment jsdom
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPluginApp,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import type { Reminder } from "../src/contract.js";
import {
  openRemindDialog,
  resetRemindDialogState,
} from "../src/remind-dialog-state.js";

function makeReminder(overrides: Partial<Reminder> = {}): Reminder {
  const now = Date.now();
  return {
    id: "rem_123456",
    title: "Check canary rollout",
    body: "Ensure alerts are quiet",
    dueAt: now + 30 * 60_000,
    status: "pending",
    action: "notify",
    threadId: "thr_abc",
    threadTitle: "Release v1.2",
    origin: "ui",
    deliveredChannels: [],
    wokenThread: false,
    errorMessage: null,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    firedAt: null,
    ...overrides,
  };
}

describe("reminders plugin frontend", () => {
  afterEach(() => {
    resetRemindDialogState();
  });

  it("registers navPanel, threadAction, appOverlay, and command", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.navPanels.map((panel) => panel.id)).toEqual(["reminders"]);
    expect(app.threadActions.map((action) => action.id)).toEqual([
      "remind-thread",
    ]);
    expect(app.appOverlays.map((overlay) => overlay.id)).toEqual([
      "remind-dialog",
    ]);
    expect(app.commands.map((command) => command.id)).toEqual(["new-reminder"]);
  });

  it("renders RemindersPanel, creates a reminder, navigates to thread, and cancels", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const reminder = makeReminder();
    let items: Reminder[] = [reminder];

    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: {
          list: () => ({
            reminders: items,
            counts: {
              pending: items.filter((item) => item.status === "pending").length,
              fired: 0,
              failed: 0,
              cancelled: items.filter((item) => item.status === "cancelled")
                .length,
            },
          }),
          create: (rawInput: unknown) => {
            const input = rawInput as {
              title: string;
              body?: string;
              dueAt: number;
            };
            const created = makeReminder({
              id: "rem_created",
              title: input.title,
              body: input.body ?? "",
              dueAt: input.dueAt,
              threadId: null,
              threadTitle: null,
            });
            items = [created, ...items];
            return { reminder: created };
          },
          cancel: (rawInput: unknown) => {
            const input = rawInput as { id: string };
            items = items.map((item) =>
              item.id === input.id
                ? { ...item, status: "cancelled" as const }
                : item,
            );
            return { reminder: items.find((item) => item.id === input.id)! };
          },
        },
        settings: { defaultSnoozeMinutes: 15 },
      },
    );

    expect(await slot.findByText("Check canary rollout")).toBeTruthy();

    fireEvent.click(slot.getByText("Release v1.2"));
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_abc",
    });

    const titleInput = slot.getByLabelText("Reminder title");
    fireEvent.change(titleInput, { target: { value: "Review PR" } });
    fireEvent.click(slot.getByRole("button", { name: "Remind" }));

    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (call) =>
            call.method === "create" &&
            (call.input as { title: string }).title === "Review PR",
        ),
      ).toBe(true);
    });

    const cancelButtons = slot.getAllByRole("button", { name: "Cancel" });
    fireEvent.click(cancelButtons[0]!);
    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some((call) => call.method === "cancel"),
      ).toBe(true);
    });

    slot.lifecycle.unmount();
  });

  it("opens RemindDialogOverlay and submits a thread-linked wake reminder", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const createSpy = vi.fn((rawInput: unknown) => {
      const input = rawInput as {
        title: string;
        action?: Reminder["action"];
        threadId: string | null;
      };
      return {
        reminder: makeReminder({
          id: "rem_dialog",
          title: input.title,
          action: input.action ?? "notify",
          threadId: input.threadId,
        }),
      };
    });

    const slot = renderSlot(
      app.appOverlays[0]!,
      {},
      {
        rpc: {
          create: createSpy,
        },
      },
    );

    openRemindDialog({
      threadId: "thr_custom",
      initialTitle: "Follow up on build",
    });

    const wakeButton = await slot.findByRole("button", { name: "Wake thread" });
    fireEvent.click(wakeButton);

    const submitButton = await slot.findByRole("button", { name: "Remind me" });
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy.mock.calls[0]?.[0]).toMatchObject({
      title: "Follow up on build",
      action: "wake",
      threadId: "thr_custom",
      origin: "ui",
    });

    slot.lifecycle.unmount();
  });
});
