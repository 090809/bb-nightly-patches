import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export function selectUnreadThreads(
  threads: readonly PluginSidebarThread[],
): PluginSidebarThread[] {
  return threads
    .filter(
      (thread) =>
        !thread.isArchived &&
        !thread.isHidden &&
        (thread.hasPendingInteraction ||
          (thread.isUnread &&
            (thread.status === "idle" || thread.status === "error"))),
    )
    .sort((left, right) => {
      const attentionDelta =
        (right.latestAttentionAt ?? right.updatedAt) -
        (left.latestAttentionAt ?? left.updatedAt);
      return attentionDelta || left.id.localeCompare(right.id);
    });
}
