import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  Markdown,
  experimental_copyToClipboard,
  experimental_showErrorToast,
  experimental_useFixedTabTarget,
  experimental_useTabVisible,
  useRealtime,
  useRpc,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import { BTW_TAB_REFERENCE } from "./btw-tab-target.js";
import {
  btwRpcContract,
  DEFAULT_BTW_QUESTION,
  type BtwEntry,
  type BtwThreadState,
  type LiveActivitySummary,
} from "./contract.js";

const QUICK_PROMPTS = [
  {
    label: "Что сейчас происходит?",
    question: DEFAULT_BTW_QUESTION,
  },
  {
    label: "Какие файлы уже изменены?",
    question:
      "Какие файлы уже изменены или созданы в этом треде и на каком этапе сейчас работа?",
  },
  {
    label: "Есть ли ошибки или блокеры?",
    question:
      "Есть ли сейчас ошибки, зависания, ожидания подтверждения или другие блокеры в этом треде?",
  },
] as const;

const ACTIVE_POLL_INTERVAL_MS = 4_000;

function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return "0s";
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function formatAnswerDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) {
    return null;
  }
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function statusBadgeMeta(status: string): { label: string; dotClass: string } {
  switch (status) {
    case "active":
      return { label: "Running", dotClass: "bg-primary animate-pulse" };
    case "starting":
      return { label: "Starting", dotClass: "bg-primary animate-pulse" };
    case "error":
      return { label: "Error", dotClass: "bg-destructive" };
    case "idle":
      return { label: "Idle", dotClass: "bg-muted-foreground/60" };
    default:
      return { label: status, dotClass: "bg-muted-foreground/60" };
  }
}

function LiveStatusHeader({
  activity,
  hasWarmSession,
  hasEntries,
  refreshing,
  onRefresh,
  onResetSession,
  onClear,
}: {
  activity: LiveActivitySummary | null;
  hasWarmSession: boolean;
  hasEntries: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onResetSession: () => void;
  onClear: () => void;
}) {
  const badge = statusBadgeMeta(activity?.status ?? "loading");

  return (
    <div className="border-b border-border bg-surface-recessed/50 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`size-2 shrink-0 rounded-full ${badge.dotClass}`} />
          <span className="truncate text-xs font-medium text-foreground">
            {badge.label}
            {activity?.currentTurnElapsedMs !== null &&
            activity?.currentTurnElapsedMs !== undefined
              ? ` · ${formatElapsed(activity.currentTurnElapsedMs)}`
              : ""}
          </span>
          {activity && activity.pendingInteractionsCount > 0 ? (
            <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-medium text-destructive">
              {activity.pendingInteractionsCount} waiting
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-xs text-muted-foreground"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh live activity"
          >
            <Icon
              name="Refresh"
              className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
            />
          </Button>
          {hasWarmSession ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-xs text-muted-foreground"
              onClick={onResetSession}
              aria-label="Stop warm BTW worker session"
            >
              Reset
            </Button>
          ) : null}
          {hasEntries ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-xs text-muted-foreground"
              onClick={onClear}
              aria-label="Clear BTW history for this thread"
            >
              Clear
            </Button>
          ) : null}
        </div>
      </div>

      {activity ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span>
            {activity.providerId}
            {activity.model ? ` · ${activity.model}` : ""}
          </span>
          {activity.filesChangedCount > 0 ? (
            <span>{activity.filesChangedCount} files</span>
          ) : null}
          {activity.backgroundTasksCount > 0 ? (
            <span>{activity.backgroundTasksCount} bg</span>
          ) : null}
          {activity.activeChildThreadsCount > 0 ? (
            <span>{activity.activeChildThreadsCount} child</span>
          ) : null}
        </div>
      ) : null}

      {activity && activity.inProgressItems.length > 0 ? (
        <div className="mt-2 space-y-1">
          {activity.inProgressItems.slice(0, 3).map((item, idx) => (
            <div
              key={`${item.kind}-${idx}-${item.label}`}
              className="flex items-start justify-between gap-2 rounded bg-background/70 px-2 py-1 text-xs"
            >
              <div className="min-w-0 flex-1">
                <span className="font-medium text-foreground">{item.label}</span>
                {item.detail ? (
                  <p className="truncate text-muted-foreground">{item.detail}</p>
                ) : null}
              </div>
              {item.elapsedMs !== null ? (
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {formatElapsed(item.elapsedMs)}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function EntryCard({
  entry,
  onReask,
  busy,
}: {
  entry: BtwEntry;
  onReask: (question: string) => void;
  busy: boolean;
}) {
  const durationLabel = formatAnswerDuration(entry.durationMs);

  const handleCopy = useCallback(async () => {
    const ok = await experimental_copyToClipboard({ text: entry.answer });
    if (ok) {
      toast.success("Copied BTW answer");
    } else {
      toast.error("Failed to copy");
    }
  }, [entry.answer]);

  return (
    <div className="rounded-lg border border-border bg-card p-2.5 shadow-xs">
      <div className="rounded-md bg-surface-recessed px-2 py-1.5 text-xs font-medium text-foreground">
        {entry.question}
      </div>

      <div className="mt-2">
        {entry.status === "running" ? (
          <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
            <span className="size-2 rounded-full bg-primary animate-pulse" />
            <span>Analyzing live thread state…</span>
          </div>
        ) : entry.status === "error" ? (
          <div className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
            {entry.errorMessage ?? "BTW request failed"}
          </div>
        ) : (
          <Markdown
            content={entry.answer}
            className="text-xs leading-5 [&_blockquote]:my-1 [&_code]:text-xs [&_h1]:mb-1 [&_h1]:mt-0 [&_h1]:text-sm [&_h2]:mb-1 [&_h2]:mt-0 [&_h2]:text-xs [&_h3]:mb-1 [&_h3]:mt-0 [&_h3]:text-xs [&_li]:mb-0.5 [&_ol]:mb-1 [&_p]:mb-1.5 [&_p:last-child]:mb-0 [&_pre]:my-1.5 [&_ul]:mb-1"
          />
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5 truncate">
          {entry.model || entry.providerId ? (
            <span className="truncate">{entry.model ?? entry.providerId}</span>
          ) : null}
          {durationLabel ? <span>· {durationLabel}</span> : null}
          <span>· {entry.snapshotStatus}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {entry.status === "completed" && entry.answer.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-xs text-muted-foreground"
              onClick={() => {
                void handleCopy();
              }}
              aria-label="Copy answer"
            >
              Copy
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-xs text-muted-foreground"
            disabled={busy}
            onClick={() => onReask(entry.question)}
            aria-label="Re-ask with fresh live snapshot"
          >
            Re-ask
          </Button>
        </div>
      </div>
    </div>
  );
}

export function BtwPanel({ threadId }: ExperimentalThreadTabProps) {
  const rpc = useRpc<typeof btwRpcContract>();
  const tabVisible = experimental_useTabVisible();
  const targetState = experimental_useFixedTabTarget(BTW_TAB_REFERENCE);

  const [state, setState] = useState<BtwThreadState | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const handledTargetNonceRef = useRef<number | null>(null);

  const loadState = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      try {
        const next = await rpc.call("state", { threadId });
        setState(next);
        setLoadError(null);
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [rpc, threadId],
  );

  useEffect(() => {
    setState(null);
    setLoadError(null);
    if (tabVisible) {
      void loadState(false);
    }
  }, [threadId, tabVisible, loadState]);

  const isThreadActive =
    state?.activity.status === "active" || state?.activity.status === "starting";

  useEffect(() => {
    if (!tabVisible || !isThreadActive) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadState(true);
    }, ACTIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [tabVisible, isThreadActive, loadState]);

  useRealtime("btw:updated", (payload) => {
    if (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { threadId?: unknown }).threadId === threadId &&
      tabVisible
    ) {
      void loadState(true);
    }
  });

  const submitQuestion = useCallback(
    async (rawQuestion: string) => {
      const question = rawQuestion.trim();
      if (question.length === 0 || asking) {
        return;
      }
      setAsking(true);
      try {
        const entry = await rpc.call("ask", { threadId, question });
        setState((prev) => {
          if (!prev) return prev;
          const withoutDup = prev.entries.filter((item) => item.id !== entry.id);
          return {
            ...prev,
            entries: [...withoutDup, entry],
          };
        });
        await loadState(true);
      } catch (error) {
        experimental_showErrorToast({
          error,
          fallbackMessage: "BTW request failed",
        });
      } finally {
        setAsking(false);
      }
    },
    [asking, loadState, rpc, threadId],
  );

  useEffect(() => {
    if (!targetState) {
      return;
    }
    const { target, clear } = targetState;
    const nonce = target.nonce ?? 0;
    if (nonce !== 0 && handledTargetNonceRef.current === nonce) {
      return;
    }
    handledTargetNonceRef.current = nonce;
    const question = target.initialQuestion?.trim() ?? "";
    clear();
    if (question.length > 0 && target.autoSubmit) {
      void submitQuestion(question);
    } else if (question.length > 0) {
      setDraft(question);
      inputRef.current?.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [targetState, submitQuestion]);

  const entriesCount = state?.entries.length ?? 0;
  useEffect(() => {
    if (entriesCount > 0) {
      feedEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
    }
  }, [entriesCount]);

  const handleClear = useCallback(async () => {
    try {
      await rpc.call("clear", { threadId });
      await loadState(true);
      toast.success("Cleared BTW history");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to clear BTW history",
      });
    }
  }, [loadState, rpc, threadId]);

  const handleResetSession = useCallback(async () => {
    try {
      await rpc.call("resetSession", { threadId });
      await loadState(true);
      toast.success("Reset warm BTW worker");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to reset BTW session",
      });
    }
  }, [loadState, rpc, threadId]);

  const handleFormSubmit = useCallback(
    (event?: { preventDefault(): void }) => {
      event?.preventDefault();
      const q = draft.trim();
      if (q.length === 0 || asking) {
        return;
      }
      setDraft("");
      void submitQuestion(q);
    },
    [asking, draft, submitQuestion],
  );

  const entries = state?.entries ?? [];
  const hasRunningEntry = entries.some((entry) => entry.status === "running");
  const isBusy = asking || hasRunningEntry;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <LiveStatusHeader
        activity={state?.activity ?? null}
        hasWarmSession={state?.hasWarmSession ?? false}
        hasEntries={entries.length > 0}
        refreshing={refreshing}
        onRefresh={() => {
          void loadState(true);
        }}
        onResetSession={() => {
          void handleResetSession();
        }}
        onClear={() => {
          void handleClear();
        }}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {loading && state === null ? (
          <div className="py-6 text-center text-xs text-muted-foreground">
            Loading live thread state…
          </div>
        ) : loadError !== null && state === null ? (
          <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <p>{loadError}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                void loadState(false);
              }}
            >
              Retry
            </Button>
          </div>
        ) : entries.length === 0 ? (
          <div className="space-y-3 py-2">
            <p className="text-xs leading-5 text-muted-foreground">
              Задай вопрос по живому состоянию треда (включая текущий
              незавершённый ход) — без прерывания агента и без записи в основной
              контекст.
            </p>
            <div className="flex flex-col gap-1.5">
              {QUICK_PROMPTS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    void submitQuestion(preset.question);
                  }}
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                >
                  <span>{preset.label}</span>
                  <Icon
                    name="MessageQuestion"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {entries.map((entry) => (
              <EntryCard
                key={entry.id}
                entry={entry}
                busy={isBusy}
                onReask={(question) => {
                  void submitQuestion(question);
                }}
              />
            ))}
            <div ref={feedEndRef} />
          </div>
        )}
      </div>

      <form
        onSubmit={handleFormSubmit}
        className="border-t border-border bg-surface-recessed/30 px-3 py-2"
      >
        {entries.length > 0 ? (
          <div className="mb-1.5 flex flex-wrap gap-1">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                void submitQuestion(DEFAULT_BTW_QUESTION);
              }}
              className="rounded-full border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              Что сейчас происходит?
            </button>
          </div>
        ) : null}

        <div className="flex items-end gap-1.5">
          <textarea
            ref={inputRef}
            rows={2}
            value={draft}
            disabled={isBusy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleFormSubmit();
              }
            }}
            placeholder="Спросить /btw про текущий ход…"
            className="min-h-14 max-h-32 flex-1 resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          />
          <Button
            type="submit"
            size="sm"
            disabled={isBusy || draft.trim().length === 0}
            className="h-8 shrink-0 px-2.5 text-xs"
          >
            {isBusy ? "…" : "Ask"}
          </Button>
        </div>
      </form>
    </div>
  );
}
