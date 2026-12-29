import { useEffect, useState, type MouseEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";
import {
  experimental_resolveThreadStatus,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useSidebarThreads,
  ThreadTitle,
  useBbNavigate,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
  type PluginSidebarProject,
  type PluginSidebarSection,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { selectUnreadThreads } from "./model";

const THREAD_LIST_ROOT_SELECTOR =
  '[data-bb-plugin-root][data-bb-plugin="thread-list"]';

function useThreadListPortal(): HTMLElement | null {
  const [container, setContainer] = useState<HTMLElement | null>(null);

  useEffect(() => {
    let owned: HTMLElement | null = null;

    const sync = () => {
      const root = document.querySelector(THREAD_LIST_ROOT_SELECTOR);
      const parent = root?.parentElement;
      if (!(root instanceof HTMLElement) || !parent) {
        if (owned !== null) {
          owned.remove();
          owned = null;
          setContainer(null);
        }
        return;
      }

      if (owned !== null && owned.nextElementSibling === root) return;
      if (owned === null) {
        owned = document.createElement("div");
        owned.setAttribute("data-bb-plugin-root", "");
        owned.setAttribute("data-bb-plugin", "spaces");
        owned.setAttribute("data-testid", "spaces-unread");
        setContainer(owned);
      }
      parent.insertBefore(owned, root);
    };

    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      owned?.remove();
      owned = null;
    };
  }, []);

  return container;
}

function UnreadRow({
  thread,
  project,
  section,
  onOpen,
}: {
  thread: PluginSidebarThread;
  project: PluginSidebarProject | undefined;
  section: PluginSidebarSection | undefined;
  onOpen: (thread: PluginSidebarThread) => void;
}) {
  const navigate = useBbNavigate();
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const status = experimental_resolveThreadStatus({
    thread,
    hiddenThreads: [],
    hasUnsubmittedDraft,
    rowStatus,
  });

  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    onOpen(thread);
    navigate.toThread(thread.id);
  };

  return (
    <a
      href={thread.href}
      data-sidebar-thread-shortcut-target=""
      data-sidebar-thread-id={thread.id}
      className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground no-underline hover:bg-state-active"
      onClick={open}
    >
      <ThreadStatusGlyph
        indicator={status.indicator}
        rowStatus={status.rowStatus}
        size="compact"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">
          <ThreadTitle threadId={thread.id} />
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {project?.name ?? thread.projectId}
          {section ? ` · ${section.name}` : ""}
        </span>
      </span>
    </a>
  );
}

export function UnreadSidebar(): ReactElement | null {
  const portal = useThreadListPortal();
  const { threads, projects, sections } = experimental_useSidebarThreads();
  const [dismissedInteractions, setDismissedInteractions] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const unread = selectUnreadThreads(threads).filter(
    (thread) =>
      dismissedInteractions.get(thread.id) !==
      (thread.latestAttentionAt ?? thread.updatedAt),
  );

  const dismissInteraction = (thread: PluginSidebarThread) => {
    if (!thread.hasPendingInteraction) return;
    setDismissedInteractions((current) => {
      const next = new Map(current);
      next.set(thread.id, thread.latestAttentionAt ?? thread.updatedAt);
      return next;
    });
  };

  if (portal === null || unread.length === 0) return null;

  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const sectionsById = new Map(sections.map((section) => [section.id, section]));

  return createPortal(
    <section
      data-testid="spaces-unread-content"
      aria-label="Unread threads"
      className="mb-2 border-b border-border px-1 pb-2"
    >
      <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
        Unread · {unread.length}
      </div>
      <div className="space-y-px">
        {unread.map((thread) => (
          <UnreadRow
            key={thread.id}
            thread={thread}
            project={projectsById.get(thread.projectId)}
            onOpen={dismissInteraction}
            section={
              thread.sectionId === null
                ? undefined
                : sectionsById.get(thread.sectionId)
            }
          />
        ))}
      </div>
    </section>,
    portal,
  );
}
