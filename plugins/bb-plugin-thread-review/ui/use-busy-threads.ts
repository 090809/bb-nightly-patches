import { useMemo } from "react";
import {
  experimental_useSidebarThreads,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { computeBusyThreadIds, type ThreadLinkNode } from "../busy.js";
import { useReviewStore } from "./use-review-state.js";

const WORKING_RUNTIME_STATUSES: ReadonlySet<PluginSidebarThread["runtimeStatus"]> =
  new Set(["active", "starting", "stopping", "provisioning", "waiting-for-host"]);

export function isSidebarThreadDirectlyBusy(thread: PluginSidebarThread): boolean {
  if (thread.isArchived) return false;
  if (thread.status !== "idle" && thread.status !== "error") return true;
  if (WORKING_RUNTIME_STATUSES.has(thread.runtimeStatus)) return true;
  if (thread.activity.workflows > 0) return true;
  if (thread.activity.backgroundAgents > 0) return true;
  if (thread.activity.backgroundCommands > 0) return true;
  if (thread.activity.planMode > 0) return true;
  if (thread.queuedWork === "waiting") return true;
  if (thread.hasPendingInteraction) return true;
  return false;
}

export function computeClientBusyThreadIds(
  threads: readonly PluginSidebarThread[],
): Set<string> {
  const directlyBusy: string[] = [];
  const linksById = new Map<string, ThreadLinkNode>();

  for (const thread of threads) {
    linksById.set(thread.id, {
      id: thread.id,
      parentThreadId: thread.parentThreadId,
      lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId,
    });
    if (isSidebarThreadDirectlyBusy(thread)) {
      directlyBusy.push(thread.id);
    }
  }

  return computeBusyThreadIds(directlyBusy, linksById);
}

/**
 * Combines live server-tracked busy threads (including hidden workflow/subagent
 * workers not present in the sidebar bootstrap) with immediate client-side
 * sidebar activity (running turns, background agents/commands, workflows,
 * queued messages, pending interactions, and visible child threads).
 */
export function useBusyThreadIds(): ReadonlySet<string> {
  const { threads } = experimental_useSidebarThreads();
  const { serverBusyThreadIds } = useReviewStore();

  return useMemo(() => {
    const busy = computeClientBusyThreadIds(threads);
    if (serverBusyThreadIds.size === 0) return busy;

    // Also walk any visible client links from server-reported busy IDs.
    const linksById = new Map<string, ThreadLinkNode>();
    for (const thread of threads) {
      linksById.set(thread.id, {
        id: thread.id,
        parentThreadId: thread.parentThreadId,
        lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId,
      });
    }
    const merged = computeBusyThreadIds(
      [...busy, ...serverBusyThreadIds],
      linksById,
    );
    return merged;
  }, [threads, serverBusyThreadIds]);
}
