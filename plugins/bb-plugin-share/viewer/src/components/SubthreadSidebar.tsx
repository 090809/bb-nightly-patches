import { useMemo } from "react";
import {
  AlertCircle,
  Archive,
  ChevronRight,
  GitBranch,
  Loader2,
  MessageSquare,
  X,
} from "lucide-react";
import type { PublicSubthreadNode } from "../../../src/shared-types";

interface TreeItem {
  node: PublicSubthreadNode;
  depth: number;
}

function cleanLabel(title: string): string {
  return (
    title
      .replace(/@thread:[a-zA-Z0-9_-]+/g, "thread")
      .replace(/@project:[a-zA-Z0-9_-]+/g, "project")
      .trim() || "Untitled thread"
  );
}

function buildFlattenedTree(
  nodes: readonly PublicSubthreadNode[],
  rootThreadId: string,
): TreeItem[] {
  const byParent = new Map<string | null, PublicSubthreadNode[]>();
  const byId = new Map<string, PublicSubthreadNode>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    const parentKey =
      node.id === rootThreadId
        ? null
        : node.parentThreadId && byId.has(node.parentThreadId)
          ? node.parentThreadId
          : rootThreadId;
    const list = byParent.get(parentKey) ?? [];
    list.push(node);
    byParent.set(parentKey, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt);
  }

  const out: TreeItem[] = [];
  const visited = new Set<string>();
  const walk = (node: PublicSubthreadNode, depth: number) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    out.push({ node, depth });
    const children = byParent.get(node.id) ?? [];
    for (const child of children) {
      walk(child, Math.min(depth + 1, 5));
    }
  };

  const root = byId.get(rootThreadId) ?? nodes[0];
  if (root) walk(root, 0);
  for (const node of nodes) {
    if (!visited.has(node.id)) walk(node, 1);
  }
  return out;
}

function ThreadStatusDot({ status, runtimeStatus }: { status: string; runtimeStatus: string | null }) {
  const isRunning = status === "active" || runtimeStatus === "running";
  if (isRunning) {
    return <Loader2 className="size-3 shrink-0 animate-spin text-timeline-accent" />;
  }
  if (status === "error") {
    return <AlertCircle className="size-3 shrink-0 text-destructive-text" />;
  }
  return <span className="size-1.5 shrink-0 rounded-full bg-subtle-foreground/60" />;
}

export function SubthreadSidebar({
  nodes,
  rootThreadId,
  activeThreadId,
  onSelectThread,
  onCloseMobile,
}: {
  nodes: readonly PublicSubthreadNode[];
  rootThreadId: string;
  activeThreadId: string;
  onSelectThread: (threadId: string) => void;
  onCloseMobile?: () => void;
}) {
  const items = useMemo(
    () => buildFlattenedTree(nodes, rootThreadId),
    [nodes, rootThreadId],
  );
  const childCount = Math.max(0, nodes.length - 1);

  return (
    <aside className="flex h-full w-68 shrink-0 flex-col border-r border-border-seam bg-surface-raised">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border-seam px-3">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <GitBranch className="size-3.5" />
          <span>Threads</span>
          <span className="rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] text-subtle-foreground">
            {childCount + 1}
          </span>
        </div>
        {onCloseMobile ? (
          <button
            type="button"
            aria-label="Close threads sidebar"
            onClick={onCloseMobile}
            className="inline-flex size-6 items-center justify-center rounded-md text-subtle-foreground hover:bg-state-hover hover:text-foreground lg:hidden"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>

      <nav className="flex-1 overflow-y-auto p-2">
        <ul className="space-y-0.5">
          {items.map(({ node, depth }) => {
            const isSelected = node.id === activeThreadId;
            const isRoot = node.id === rootThreadId;
            return (
              <li key={node.id}>
                <button
                  type="button"
                  onClick={() => {
                    onSelectThread(node.id);
                    onCloseMobile?.();
                  }}
                  style={{ paddingLeft: `${8 + depth * 14}px` }}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 text-left text-xs transition-colors ${
                    isSelected
                      ? "bg-secondary font-medium text-foreground"
                      : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  }`}
                >
                  {isRoot ? (
                    <MessageSquare className="size-3.5 shrink-0 text-subtle-foreground" />
                  ) : (
                    <ThreadStatusDot
                      status={node.status}
                      runtimeStatus={node.runtimeStatus}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {cleanLabel(node.title)}
                  </span>
                  {node.archived ? (
                    <Archive
                      className="size-3 shrink-0 text-subtle-foreground/70"
                      aria-label="Archived"
                    />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}

export function SubthreadBreadcrumb({
  nodes,
  rootThreadId,
  activeThreadId,
  onSelectThread,
}: {
  nodes: readonly PublicSubthreadNode[];
  rootThreadId: string;
  activeThreadId: string;
  onSelectThread: (threadId: string) => void;
}) {
  const trail = useMemo(() => {
    if (activeThreadId === rootThreadId) return [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const chain: PublicSubthreadNode[] = [];
    const seen = new Set<string>();
    let current = byId.get(activeThreadId);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.unshift(current);
      if (current.id === rootThreadId) break;
      current = current.parentThreadId
        ? byId.get(current.parentThreadId)
        : byId.get(rootThreadId);
    }
    return chain;
  }, [nodes, rootThreadId, activeThreadId]);

  if (trail.length <= 1) return null;

  return (
    <div className="mb-4 flex flex-wrap items-center gap-1 rounded-lg border border-border-seam bg-surface-recessed px-3 py-1.5 text-xs text-muted-foreground">
      {trail.map((node, index) => {
        const isLast = index === trail.length - 1;
        return (
          <span key={node.id} className="inline-flex min-w-0 items-center gap-1">
            {index > 0 ? (
              <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
            ) : null}
            {isLast ? (
              <span className="truncate font-medium text-foreground">
                {cleanLabel(node.title)}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onSelectThread(node.id)}
                className="cursor-pointer truncate hover:text-foreground hover:underline"
              >
                {cleanLabel(node.title)}
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}
