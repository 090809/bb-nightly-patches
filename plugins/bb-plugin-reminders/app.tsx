import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_lazy,
  experimental_showErrorToast,
  experimental_THREAD_ACTION_GROUPS,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSdk,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import {
  REMINDERS_PANEL_PATH,
  REMINDERS_REALTIME_CHANNEL,
  type remindersRpcContract,
} from "./src/contract.js";
import { openRemindDialog } from "./src/remind-dialog-state.js";
import {
  formatDateTimeLabel,
  formatRelativeTime,
  nextMorningTimestamp,
} from "./src/time.js";

const RemindersPanel = experimental_lazy(() =>
  import("./src/RemindersPanel.js").then((module) => ({
    default: module.RemindersPanel,
  })),
);

const RemindDialogOverlay = experimental_lazy(() =>
  import("./src/RemindDialogOverlay.js").then((module) => ({
    default: module.RemindDialogOverlay,
  })),
);

function usePendingRemindersBadge(): ExperimentalBadge | null {
  const rpc = useRpc<typeof remindersRpcContract>();
  const connectionState = useRealtimeConnectionState();
  const [pendingCount, setPendingCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const summary = await rpc.call("summary", null);
      setPendingCount(summary.pendingCount);
    } catch {
      return;
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(REMINDERS_REALTIME_CHANNEL, () => {
    void refresh();
  });

  useEffect(() => {
    if (connectionState === "connected") {
      void refresh();
    }
  }, [connectionState, refresh]);

  if (pendingCount <= 0) return null;
  return {
    count: pendingCount,
    label: `${pendingCount} pending reminder${pendingCount === 1 ? "" : "s"}`,
  };
}

function useThreadRemindData() {
  const rpc = useRpc<typeof remindersRpcContract>();
  const sdk = useSdk();
  const schedulePreset = useCallback(
    async (threadId: string, presetId: string): Promise<void> => {
      const thread = await sdk.threads
        .get({ threadId })
        .catch(() => null);
      const resolvedTitle = thread?.title?.trim() || "Check thread";

      const now = Date.now();
      let dueAt: number | null = null;
      if (presetId === "15m") dueAt = now + 15 * 60_000;
      else if (presetId === "1h") dueAt = now + 60 * 60_000;
      else if (presetId === "3h") dueAt = now + 180 * 60_000;
      else if (presetId === "tomorrow") dueAt = nextMorningTimestamp(now, 10);

      if (dueAt === null) {
        openRemindDialog({ threadId, initialTitle: resolvedTitle });
        return;
      }

      try {
        const { reminder } = await rpc.call("create", {
          title: resolvedTitle,
          body: "",
          dueAt,
          threadId,
          origin: "ui",
        });
        toast.success(
          `Reminder set for ${formatDateTimeLabel(reminder.dueAt, Date.now())} (${formatRelativeTime(reminder.dueAt, Date.now())})`,
        );
      } catch (error) {
        experimental_showErrorToast({
          error,
          fallbackMessage: "Failed to schedule reminder",
        });
      }
    },
    [rpc, sdk],
  );

  return { schedulePreset };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "reminders",
    title: "Reminders",
    icon: "Clock",
    path: REMINDERS_PANEL_PATH,
    component: RemindersPanel,
    experimental_useBadge: usePendingRemindersBadge,
  });

  app.slots.experimental_appOverlay({
    id: "remind-dialog",
    component: RemindDialogOverlay,
  });

  app.slots.experimental_threadAction({
    id: "remind-thread",
    title: "Remind me",
    icon: "Clock",
    group: experimental_THREAD_ACTION_GROUPS.state,
    order: 55,
    useData: useThreadRemindData,
    item: ({ thread, data }) => {
      if (thread.archivedAt !== null) return null;
      return {
        label: "Remind me",
        icon: "Clock",
        choices: {
          items: [
            { id: "15m", label: "In 15 minutes" },
            { id: "1h", label: "In 1 hour" },
            { id: "3h", label: "In 3 hours" },
            { id: "tomorrow", label: "Tomorrow at 10:00" },
            { id: "custom", label: "Custom time…" },
          ],
        },
        run: async ({ value }) => {
          await data.schedulePreset(thread.id, value ?? "custom");
        },
      };
    },
  });

  app.commands.register({
    id: "new-reminder",
    title: "New reminder",
    run(context) {
      openRemindDialog({
        threadId: context.threadId,
        initialTitle: "",
      });
    },
  });
});
