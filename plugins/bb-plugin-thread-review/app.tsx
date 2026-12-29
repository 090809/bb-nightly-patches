import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { isRecordStale } from "./contract.js";
import {
  ICON_DONE,
  ICON_OPEN,
  ICON_STALE,
  ThreadReviewDoneIcon,
  ThreadReviewOpenIcon,
  ThreadReviewStaleIcon,
} from "./ui/icons.js";
import { OpenThreadsPanel } from "./ui/OpenThreadsPanel.js";
import {
  ReviewRowMetadata,
  useReviewRowMetadataData,
} from "./ui/ReviewRowMetadata.js";
import { mountRowStatusBridge } from "./ui/row-status-bridge.js";
import { RowStatusSyncOverlay } from "./ui/RowStatusSyncOverlay.js";
import { useBusyThreadIds } from "./ui/use-busy-threads.js";
import {
  applyOptimisticManyDone,
  applyOptimisticRecord,
  useMinuteTick,
  useReviewStore,
} from "./ui/use-review-state.js";

function useOpenThreadsBadge() {
  const { threads } = experimental_useSidebarThreads();
  const { recordsById, staleHours } = useReviewStore();
  const busyThreadIds = useBusyThreadIds();
  const now = useMinuteTick();

  let openCount = 0;
  let hasStale = false;
  for (const thread of threads) {
    if (thread.isArchived || thread.isHidden) continue;
    if (busyThreadIds.has(thread.id)) continue;
    const record = recordsById.get(thread.id);
    if (!record || record.state !== "needs_close") continue;
    openCount += 1;
    if (!thread.isUnread && isRecordStale(record, staleHours, now)) {
      hasStale = true;
    }
  }

  if (openCount === 0) return null;
  return {
    count: openCount,
    tone: hasStale ? ("critical" as const) : ("warning" as const),
    label: `Незавершённых тредов: ${openCount}`,
  };
}

function useThreadActionData() {
  const store = useReviewStore();
  const busyThreadIds = useBusyThreadIds();
  return { ...store, busyThreadIds };
}

export default definePluginApp((app) => {
  app.experimental_icons.register({
    name: ICON_OPEN,
    component: ThreadReviewOpenIcon,
  });
  app.experimental_icons.register({
    name: ICON_STALE,
    component: ThreadReviewStaleIcon,
  });
  app.experimental_icons.register({
    name: ICON_DONE,
    component: ThreadReviewDoneIcon,
  });

  app.contentScripts.register({
    id: "row-status-bridge",
    mount({ generation, signal, experimental_setThreadRowStatus }) {
      const dispose = mountRowStatusBridge(generation, experimental_setThreadRowStatus);
      signal.addEventListener("abort", dispose, { once: true });
      return dispose;
    },
  });

  app.slots.experimental_appOverlay({
    id: "status-sync",
    component: RowStatusSyncOverlay,
  });

  app.slots.experimental_threadRowMetadata({
    id: "review-status",
    order: 5,
    useData: useReviewRowMetadataData,
    component: ReviewRowMetadata,
  });

  // Menu + sidebar hover quick action (+ bulk selection menu).
  app.slots.experimental_threadAction({
    id: "toggle-done",
    title: "Завершить / вернуть тред",
    icon: "CircleCheck",
    group: experimental_THREAD_ACTION_GROUPS.state,
    order: 15,
    useData: useThreadActionData,
    item: ({ thread, data }) => {
      if (thread.archivedAt !== null) return null;
      const record = data.recordsById.get(thread.id);
      const isOpen = record?.state === "needs_close";

      if (isOpen) {
        return {
          label: "Завершить тред",
          icon: "Check",
          run: async () => {
            const nowTs = Date.now();
            applyOptimisticRecord({
              ...record,
              state: "done",
              doneAt: nowTs,
              updatedAt: nowTs,
            });
            try {
              await data.rpc.call("mark_done", { threadId: thread.id });
              toast.success("Тред отмечен завершённым", {
                action: {
                  label: "Отменить",
                  onClick: () => {
                    void data.rpc.call("reopen", { threadId: thread.id }).then(data.refetch);
                  },
                },
              });
            } catch (cause) {
              toast.error(cause instanceof Error ? cause.message : String(cause));
              void data.refetch();
            }
          },
        };
      }

      return {
        label: "Вернуть в незавершённые",
        icon: "RotateCcw",
        run: async () => {
          const nowTs = Date.now();
          applyOptimisticRecord({
            threadId: thread.id,
            state: "needs_close",
            answeredAt: record?.answeredAt ?? nowTs,
            doneAt: null,
            lastOutcome: record?.lastOutcome ?? "manual",
            updatedAt: nowTs,
          });
          try {
            await data.rpc.call("reopen", { threadId: thread.id });
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : String(cause));
            void data.refetch();
          }
        },
      };
    },
    experimental_bulkItem: ({ threads, data }) => {
      const openIds = threads
        .filter((t) => t.archivedAt === null && data.recordsById.get(t.id)?.state === "needs_close")
        .map((t) => t.id);
      if (openIds.length === 0) return null;
      return {
        label: `Завершить (${openIds.length})`,
        icon: "Check",
        run: async () => {
          applyOptimisticManyDone(openIds);
          try {
            const res = await data.rpc.call("mark_many_done", { threadIds: openIds });
            toast.success(`Завершено тредов: ${res.updatedCount}`);
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : String(cause));
            void data.refetch();
          }
        },
      };
    },
  });

  // 1-click button right in the open thread's header while reading an answer.
  app.slots.experimental_threadAction({
    id: "header-done",
    title: "Завершить тред",
    icon: "Check",
    group: experimental_THREAD_ACTION_GROUPS.state,
    order: 10,
    placement: "header",
    useData: useThreadActionData,
    item: ({ thread, data }) => {
      if (thread.archivedAt !== null) return null;
      if (data.busyThreadIds.has(thread.id)) return null;
      const record = data.recordsById.get(thread.id);
      if (!record || record.state !== "needs_close") return null;
      return {
        label: "Завершить",
        detail: "Отметить ответ проверенным и снять метку в сайдбаре",
        icon: "Check",
        run: async () => {
          const nowTs = Date.now();
          applyOptimisticRecord({
            ...record,
            state: "done",
            doneAt: nowTs,
            updatedAt: nowTs,
          });
          try {
            await data.rpc.call("mark_done", { threadId: thread.id });
            toast.success("Тред отмечен завершённым", {
              action: {
                label: "Отменить",
                onClick: () => {
                  void data.rpc.call("reopen", { threadId: thread.id }).then(data.refetch);
                },
              },
            });
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : String(cause));
            void data.refetch();
          }
        },
      };
    },
  });

  app.slots.navPanel({
    id: "open-threads",
    title: "На проверке",
    icon: "CircleCheck",
    path: "open",
    component: OpenThreadsPanel,
    experimental_useBadge: useOpenThreadsBadge,
  });
});
