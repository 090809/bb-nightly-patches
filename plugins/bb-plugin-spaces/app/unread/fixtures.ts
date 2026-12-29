import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

function displayTitle(
  id: string,
  title: string | null,
  fallback: string | null,
): string {
  if (title?.trim()) return title;
  if (fallback?.trim()) return fallback;
  return `Thread ${id.slice(0, 8)}`;
}

export function makeSidebarThread(
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  const id = overrides.id ?? "thr_test";
  const projectId = overrides.projectId ?? "proj_test";
  const title = overrides.title === undefined ? "Thread" : overrides.title;
  const titleFallback =
    overrides.titleFallback === undefined ? "Thread" : overrides.titleFallback;
  const lastReadAt = overrides.lastReadAt ?? 0;
  const latestAttentionAt = overrides.latestAttentionAt ?? 1;
  const pinnedAt = overrides.pinnedAt ?? null;
  const archivedAt = overrides.archivedAt ?? null;

  return {
    id,
    projectId,
    title,
    titleFallback,
    displayTitle: displayTitle(id, title, titleFallback),
    parentThreadId: null,
    parentNotifications: "auto",
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "provider-test",
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    indicator: "none",
    indicatorLabel: null,
    isUnread: lastReadAt < (latestAttentionAt ?? 0),
    isPinned: pinnedAt !== null,
    pinnedAt,
    pinSortKey: null,
    isArchived: archivedAt !== null,
    archivedAt,
    href: `/projects/${projectId}/threads/${id}`,
    isHidden: false,
    environment: null,
    host: null,
    createdAt: 1,
    updatedAt: 1,
    lastReadAt,
    latestAttentionAt,
    ...overrides,
    activity: {
      workflows: 0,
      backgroundAgents: 0,
      backgroundCommands: 0,
      planMode: 0,
      ...overrides.activity,
    },
  };
}
