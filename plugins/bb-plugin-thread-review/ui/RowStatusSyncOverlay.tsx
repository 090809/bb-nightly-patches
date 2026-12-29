import { useEffect, useSyncExternalStore } from "react";
import {
  experimental_useSidebarThreads,
  useSettings,
  type PluginComposerThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import { isRecordStale } from "../contract.js";
import { ICON_DONE, ICON_OPEN, ICON_STALE } from "./icons.js";
import {
  applyThreadRowStatuses,
  hasRowStatusBridge,
  subscribeRowStatusBridge,
} from "./row-status-bridge.js";
import { useBusyThreadIds } from "./use-busy-threads.js";
import { useMinuteTick, useReviewStore } from "./use-review-state.js";

export function RowStatusSyncOverlay() {
  const { threads } = experimental_useSidebarThreads();
  const { recordsById, staleHours } = useReviewStore();
  const busyThreadIds = useBusyThreadIds();
  const { values: settings } = useSettings();
  const now = useMinuteTick();
  const bridgeReady = useSyncExternalStore(
    subscribeRowStatusBridge,
    hasRowStatusBridge,
    hasRowStatusBridge,
  );

  const showRowIcon = settings?.showRowIcon !== false;

  useEffect(() => {
    if (!bridgeReady) return;
    const desired = new Map<string, PluginComposerThreadRowStatus>();

    if (showRowIcon) {
      for (const thread of threads) {
        if (thread.isArchived || thread.isHidden) continue;
        // Let BB's native working/workflow/subagent/unread indicators show while work is on the agent side.
        if (busyThreadIds.has(thread.id)) continue;
        if (thread.isUnread) continue;
        if (thread.status !== "idle" && thread.status !== "error") continue;

        const record = recordsById.get(thread.id);
        if (!record) continue;

        if (record.state === "done") {
          desired.set(thread.id, {
            icon: ICON_DONE,
            label: "Тред завершён",
            tone: "success",
          });
          continue;
        }

        const stale = isRecordStale(record, staleHours, now);
        desired.set(thread.id, {
          icon: stale ? ICON_STALE : ICON_OPEN,
          label: stale
            ? "Забытый ответ — тред не завершён"
            : "Есть ответ — тред не завершён",
          tone: stale ? "error" : "default",
        });
      }
    }

    applyThreadRowStatuses(desired);
  }, [bridgeReady, threads, recordsById, busyThreadIds, staleHours, now, showRowIcon]);

  return null;
}
