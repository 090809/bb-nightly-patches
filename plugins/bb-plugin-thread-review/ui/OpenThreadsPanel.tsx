import { useMemo, useState } from "react";
import {
  ThreadTitle,
  experimental_useSidebarThreads,
  useBbNavigate,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  DEFAULT_BACKFILL_DAYS,
  formatAgeShortRu,
  isRecordStale,
  type ThreadReviewRecord,
} from "../contract.js";
import {
  ThreadReviewDoneIcon,
  ThreadReviewOpenIcon,
  ThreadReviewStaleIcon,
} from "./icons.js";
import { useBusyThreadIds } from "./use-busy-threads.js";
import {
  applyOptimisticManyDone,
  applyOptimisticRecord,
  useMinuteTick,
  useReviewStore,
} from "./use-review-state.js";

type FilterKind = "open" | "read_open" | "unread" | "done";
type SortKind = "oldest" | "newest";

interface EnrichedItem {
  record: ThreadReviewRecord;
  thread: PluginSidebarThread;
  projectName: string | null;
  stale: boolean;
}

export function OpenThreadsPanel() {
  const { threads, projects } = experimental_useSidebarThreads();
  const { records, staleHours, isLoading, error, rpc, refetch } = useReviewStore();
  const busyThreadIds = useBusyThreadIds();
  const now = useMinuteTick();
  const navigate = useBbNavigate();

  const [filter, setFilter] = useState<FilterKind>("open");
  const [sort, setSort] = useState<SortKind>("oldest");
  const [query, setQuery] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.isPersonal ? "Личные" : p.name);
    }
    return map;
  }, [projects]);

  const threadsById = useMemo(() => {
    const map = new Map<string, PluginSidebarThread>();
    for (const t of threads) map.set(t.id, t);
    return map;
  }, [threads]);

  const allItems = useMemo<EnrichedItem[]>(() => {
    const items: EnrichedItem[] = [];
    for (const record of records) {
      const thread = threadsById.get(record.threadId);
      if (!thread || thread.isArchived || thread.isHidden) continue;
      if (busyThreadIds.has(thread.id)) continue;
      items.push({
        record,
        thread,
        projectName: projectNames.get(thread.projectId) ?? null,
        stale: isRecordStale(record, staleHours, now),
      });
    }
    return items;
  }, [records, threadsById, busyThreadIds, projectNames, staleHours, now]);

  const counts = useMemo(() => {
    let open = 0;
    let readOpen = 0;
    let unread = 0;
    let stale = 0;
    let done = 0;
    for (const item of allItems) {
      if (item.record.state === "needs_close") {
        open += 1;
        if (item.thread.isUnread) unread += 1;
        else readOpen += 1;
        if (item.stale && !item.thread.isUnread) stale += 1;
      } else {
        done += 1;
      }
    }
    return { open, readOpen, unread, stale, done };
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allItems.filter((item) => {
      if (filter === "open" && item.record.state !== "needs_close") return false;
      if (
        filter === "read_open" &&
        (item.record.state !== "needs_close" || item.thread.isUnread)
      ) {
        return false;
      }
      if (
        filter === "unread" &&
        (item.record.state !== "needs_close" || !item.thread.isUnread)
      ) {
        return false;
      }
      if (filter === "done" && item.record.state !== "done") return false;
      if (q) {
        const hay = `${item.thread.displayTitle} ${item.projectName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) =>
      sort === "oldest"
        ? a.record.answeredAt - b.record.answeredAt
        : b.record.answeredAt - a.record.answeredAt,
    );
    return list;
  }, [allItems, filter, sort, query]);

  async function handleMarkDone(item: EnrichedItem) {
    const nowTs = Date.now();
    applyOptimisticRecord({
      ...item.record,
      state: "done",
      doneAt: nowTs,
      updatedAt: nowTs,
    });
    try {
      await rpc.call("mark_done", { threadId: item.record.threadId });
      toast.success("Тред отмечен завершённым", {
        description: item.thread.displayTitle,
        action: {
          label: "Отменить",
          onClick: () => {
            void rpc.call("reopen", { threadId: item.record.threadId }).then(refetch);
          },
        },
      });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      void refetch();
    }
  }

  async function handleReopen(item: EnrichedItem) {
    const nowTs = Date.now();
    applyOptimisticRecord({
      ...item.record,
      state: "needs_close",
      doneAt: null,
      updatedAt: nowTs,
    });
    try {
      await rpc.call("reopen", { threadId: item.record.threadId });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      void refetch();
    }
  }

  async function handleCloseAllVisible() {
    const openIds = filteredItems
      .filter((i) => i.record.state === "needs_close")
      .map((i) => i.record.threadId);
    if (openIds.length === 0 || busyAction) return;
    setBusyAction(true);
    applyOptimisticManyDone(openIds);
    try {
      const res = await rpc.call("mark_many_done", { threadIds: openIds });
      toast.success(`Завершено тредов: ${res.updatedCount}`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      void refetch();
    } finally {
      setBusyAction(false);
    }
  }

  async function handleBackfill() {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const res = await rpc.call("backfill", { days: DEFAULT_BACKFILL_DAYS });
      await refetch();
      toast.success(
        res.addedCount > 0
          ? `Подтянуто незавершённых тредов: ${res.addedCount}`
          : "Новых неотслеживаемых тредов за 7 дней не найдено",
      );
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(false);
    }
  }

  const filterTabs: { id: FilterKind; label: string; count: number }[] = [
    { id: "open", label: "Все незавершённые", count: counts.open },
    { id: "read_open", label: "Прочитанные", count: counts.readOpen },
    { id: "unread", label: "Новые ответы", count: counts.unread },
    { id: "done", label: "Завершённые", count: counts.done },
  ];

  const visibleOpenCount = filteredItems.filter(
    (i) => i.record.state === "needs_close",
  ).length;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-4xl space-y-4 px-4 pb-6 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              Открытых с ответом: <strong className="text-foreground">{counts.open}</strong>
            </span>
            {counts.stale > 0 ? (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium"
                style={{
                  color: "var(--destructive, #f85149)",
                  background: "color-mix(in srgb, var(--destructive, #f85149) 14%, transparent)",
                }}
              >
                Забытых (&gt;{staleHours}ч): {counts.stale}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busyAction}
              onClick={() => void handleBackfill()}
            >
              <Icon name="RotateCcw" className="size-3.5" />
              Подтянуть за 7д
            </Button>
            {visibleOpenCount > 0 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busyAction}
                onClick={() => void handleCloseAllVisible()}
              >
                <Icon name="Check" className="size-3.5" />
                Завершить видимые ({visibleOpenCount})
              </Button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Фильтр тредов">
            {filterTabs.map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(tab.id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                    active
                      ? "border-border bg-accent text-foreground"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="font-mono text-[11px] opacity-75">{tab.count}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative w-48 sm:w-56">
              <Icon
                name="Search"
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Поиск треда или проекта…"
                className="h-8 pl-8 text-xs"
                aria-label="Поиск по тредам"
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-8 text-xs text-muted-foreground"
              onClick={() => setSort((prev) => (prev === "oldest" ? "newest" : "oldest"))}
              aria-label="Переключить сортировку"
            >
              <Icon name="Clock" className="size-3.5" />
              {sort === "oldest" ? "Сначала старые" : "Сначала свежие"}
            </Button>
          </div>
        </div>

        {error ? (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            Не удалось загрузить статусы: {error}
          </div>
        ) : null}

        {isLoading ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            Загрузка списка…
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            {filter === "done"
              ? "Завершённых тредов пока нет."
              : "Все треды с ответами закрыты."}
          </div>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {filteredItems.map((item) => {
              const { record, thread, projectName, stale } = item;
              const age = formatAgeShortRu(record.answeredAt, now);
              const isOpen = record.state === "needs_close";
              const isRunning =
                thread.status === "active" ||
                thread.status === "starting" ||
                thread.status === "stopping";

              return (
                <li
                  key={record.threadId}
                  className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-accent/50"
                >
                  <button
                    type="button"
                    onClick={() => navigate.toThread(thread.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <span className="inline-flex size-4 shrink-0 items-center justify-center">
                      {isRunning ? (
                        <Icon name="Loading" className="size-3.5 animate-spin text-muted-foreground" />
                      ) : !isOpen ? (
                        <ThreadReviewDoneIcon />
                      ) : thread.isUnread ? (
                        <span
                          className="size-2 rounded-full"
                          style={{ background: "var(--success, #3fb950)" }}
                        />
                      ) : stale ? (
                        <ThreadReviewStaleIcon />
                      ) : (
                        <ThreadReviewOpenIcon />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "truncate text-sm",
                            isOpen ? "font-medium text-foreground" : "text-muted-foreground",
                          )}
                        >
                          <ThreadTitle threadId={thread.id} />
                        </span>
                        {projectName ? (
                          <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground sm:inline">
                            {projectName}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {isOpen ? (
                          thread.isUnread ? (
                            <span style={{ color: "var(--success, #3fb950)" }}>
                              Новый ответ · {age} назад
                            </span>
                          ) : stale ? (
                            <span style={{ color: "var(--destructive, #f85149)" }}>
                              Забытый ответ · {age} назад
                            </span>
                          ) : (
                            <span style={{ color: "var(--warning, #e3a024)" }}>
                              Прочитан, не завершён · {age} назад
                            </span>
                          )
                        ) : (
                          <span>
                            Завершён
                            {record.doneAt ? ` · ${formatAgeShortRu(record.doneAt, now)} назад` : ""}
                          </span>
                        )}
                        {record.lastOutcome === "failed" ? (
                          <span className="text-destructive">· с ошибкой</span>
                        ) : null}
                      </div>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={() => navigate.toThread(thread.id, { split: true })}
                      aria-label="Открыть рядом (split)"
                    >
                      Сплит
                    </Button>
                    {isOpen ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => void handleMarkDone(item)}
                      >
                        <Icon name="Check" className="size-3.5" />
                        Завершить
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2.5 text-xs text-muted-foreground"
                        onClick={() => void handleReopen(item)}
                      >
                        Вернуть
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
