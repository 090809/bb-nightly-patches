import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  experimental_showErrorToast,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSettings,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import {
  REMINDER_BODY_MAX_LENGTH,
  REMINDER_TITLE_MAX_LENGTH,
  REMINDERS_REALTIME_CHANNEL,
  type Reminder,
  type ReminderCounts,
  type ReminderFilter,
  type remindersRpcContract,
} from "./contract.js";
import {
  formatDateTimeLabel,
  formatRelativeTime,
  nextMorningTimestamp,
  parseAtTimestamp,
  toLocalDateInputValue,
  toLocalTimeInputValue,
} from "./time.js";

type QuickPresetId = "15m" | "30m" | "1h" | "3h" | "tomorrow" | "custom";

const QUICK_PRESETS: readonly { id: QuickPresetId; label: string }[] = [
  { id: "15m", label: "+15m" },
  { id: "30m", label: "+30m" },
  { id: "1h", label: "+1h" },
  { id: "3h", label: "+3h" },
  { id: "tomorrow", label: "Tomorrow 10:00" },
  { id: "custom", label: "Custom" },
];

const EMPTY_COUNTS: ReminderCounts = {
  pending: 0,
  fired: 0,
  failed: 0,
  cancelled: 0,
};

function computeQuickDueAt(preset: QuickPresetId, nowMs: number): number | null {
  switch (preset) {
    case "15m":
      return nowMs + 15 * 60_000;
    case "30m":
      return nowMs + 30 * 60_000;
    case "1h":
      return nowMs + 60 * 60_000;
    case "3h":
      return nowMs + 180 * 60_000;
    case "tomorrow":
      return nextMorningTimestamp(nowMs, 10);
    case "custom":
      return null;
  }
}

function statusMeta(status: Reminder["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "pending":
      return {
        label: "Pending",
        className: "border-border bg-secondary text-secondary-foreground",
      };
    case "fired":
      return {
        label: "Sent",
        className: "border-border bg-muted text-muted-foreground",
      };
    case "failed":
      return {
        label: "Failed",
        className: "border-destructive/40 bg-destructive/10 text-destructive",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        className: "border-border bg-muted text-muted-foreground",
      };
  }
}

function actionLabel(action: Reminder["action"]): string | null {
  switch (action) {
    case "wake":
      return "Wake thread";
    case "both":
      return "Push + Wake";
    case "notify":
      return null;
  }
}

export function RemindersPanel(_props: PluginNavPanelProps) {
  const rpc = useRpc<typeof remindersRpcContract>();
  const navigate = useBbNavigate();
  const { values } = useSettings();
  const connectionState = useRealtimeConnectionState();

  const defaultSnoozeMinutes =
    typeof values?.defaultSnoozeMinutes === "number" &&
    Number.isFinite(values.defaultSnoozeMinutes) &&
    values.defaultSnoozeMinutes >= 1
      ? Math.trunc(values.defaultSnoozeMinutes)
      : 15;

  const [filter, setFilter] = useState<ReminderFilter>("pending");
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [counts, setCounts] = useState<ReminderCounts>(EMPTY_COUNTS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [preset, setPreset] = useState<QuickPresetId>("15m");
  const [customDate, setCustomDate] = useState(() =>
    toLocalDateInputValue(Date.now() + 60 * 60_000),
  );
  const [customTime, setCustomTime] = useState(() =>
    toLocalTimeInputValue(Date.now() + 60 * 60_000),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const prevConnectionRef = useRef(connectionState);

  const loadReminders = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const result = await rpc.call("list", { status: filter, limit: 100 });
        setReminders(result.reminders);
        setCounts(result.counts);
        setLoadError(null);
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        setLoading(false);
      }
    },
    [filter, rpc],
  );

  useEffect(() => {
    void loadReminders(false);
  }, [loadReminders]);

  useRealtime(REMINDERS_REALTIME_CHANNEL, () => {
    void loadReminders(true);
  });

  useEffect(() => {
    const previous = prevConnectionRef.current;
    prevConnectionRef.current = connectionState;
    if (previous === "reconnecting" && connectionState === "connected") {
      void loadReminders(true);
    }
  }, [connectionState, loadReminders]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;

    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setFormError("Enter a reminder title.");
      return;
    }

    const now = Date.now();
    const dueAt =
      preset === "custom"
        ? parseAtTimestamp(`${customDate} ${customTime}`, now)
        : computeQuickDueAt(preset, now);

    if (dueAt === null || dueAt <= now) {
      setFormError("Pick a time in the future.");
      return;
    }

    setCreating(true);
    setFormError(null);
    try {
      const { reminder } = await rpc.call("create", {
        title: trimmedTitle,
        body: body.trim(),
        dueAt,
        threadId: null,
        origin: "ui",
      });
      setTitle("");
      setBody("");
      toast.success(
        `Scheduled for ${formatDateTimeLabel(reminder.dueAt, Date.now())}`,
      );
      await loadReminders(true);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to schedule reminder",
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleSnooze(reminder: Reminder, minutes: number) {
    setBusyId(reminder.id);
    try {
      const dueAt = Date.now() + minutes * 60_000;
      const { reminder: updated } = await rpc.call("snooze", {
        id: reminder.id,
        dueAt,
      });
      toast.success(
        `Snoozed until ${formatDateTimeLabel(updated.dueAt, Date.now())}`,
      );
      await loadReminders(true);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to snooze reminder",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleFireNow(reminder: Reminder) {
    setBusyId(reminder.id);
    try {
      const { reminder: updated } = await rpc.call("fireNow", {
        id: reminder.id,
      });
      if (updated.status === "fired") {
        const parts: string[] = [];
        if (updated.deliveredChannels.length > 0) {
          parts.push(`push via ${updated.deliveredChannels.join(", ")}`);
        }
        if (updated.wokenThread) {
          parts.push("woke thread");
        }
        toast.success(
          parts.length > 0 ? `Fired: ${parts.join(" + ")}` : "Reminder fired",
        );
      } else {
        toast.error(updated.errorMessage ?? "Delivery failed");
      }
      await loadReminders(true);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to send reminder",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancel(reminder: Reminder) {
    setBusyId(reminder.id);
    try {
      await rpc.call("cancel", { id: reminder.id });
      toast.success("Reminder cancelled");
      await loadReminders(true);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to cancel reminder",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(reminder: Reminder) {
    setBusyId(reminder.id);
    try {
      await rpc.call("remove", { id: reminder.id });
      await loadReminders(true);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to delete reminder",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleClearHistory() {
    try {
      const { deletedCount } = await rpc.call("clearHistory", null);
      if (deletedCount > 0) {
        toast.success(`Cleared ${deletedCount} past reminder${deletedCount === 1 ? "" : "s"}`);
      }
      await loadReminders(true);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to clear history",
      });
    }
  }

  const historyCount = counts.fired + counts.failed + counts.cancelled;

  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <form
          onSubmit={(event) => void handleCreate(event)}
          className="rounded-lg border border-border bg-card p-4 space-y-3"
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              aria-label="Reminder title"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
                if (formError) setFormError(null);
              }}
              maxLength={REMINDER_TITLE_MAX_LENGTH}
              placeholder="Remind me to…"
            />
            <Input
              aria-label="Reminder details"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              maxLength={REMINDER_BODY_MAX_LENGTH}
              placeholder="Optional note"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {QUICK_PRESETS.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  variant={preset === item.id ? "default" : "outline"}
                  onClick={() => {
                    setPreset(item.id);
                    if (item.id === "custom") {
                      const next = Date.now() + 60 * 60_000;
                      setCustomDate(toLocalDateInputValue(next));
                      setCustomTime(toLocalTimeInputValue(next));
                    }
                    setFormError(null);
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={creating || title.trim().length === 0}
            >
              <Icon name="Clock" className="size-3.5" />
              {creating ? "Scheduling…" : "Remind"}
            </Button>
          </div>

          {preset === "custom" ? (
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="date"
                aria-label="Custom date"
                value={customDate}
                onChange={(event) => setCustomDate(event.target.value)}
              />
              <Input
                type="time"
                aria-label="Custom time"
                value={customTime}
                onChange={(event) => setCustomTime(event.target.value)}
              />
            </div>
          ) : null}

          {formError !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {formError}
            </p>
          ) : null}
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5" role="tablist">
            <Button
              type="button"
              role="tab"
              aria-selected={filter === "pending"}
              size="sm"
              variant={filter === "pending" ? "secondary" : "ghost"}
              onClick={() => setFilter("pending")}
            >
              Pending ({counts.pending})
            </Button>
            <Button
              type="button"
              role="tab"
              aria-selected={filter === "history"}
              size="sm"
              variant={filter === "history" ? "secondary" : "ghost"}
              onClick={() => setFilter("history")}
            >
              History ({historyCount})
            </Button>
            <Button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              size="sm"
              variant={filter === "all" ? "secondary" : "ghost"}
              onClick={() => setFilter("all")}
            >
              All ({counts.pending + historyCount})
            </Button>
          </div>

          {historyCount > 0 && filter !== "pending" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void handleClearHistory()}
            >
              Clear history
            </Button>
          ) : null}
        </div>

        {loadError !== null ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive flex items-center justify-between gap-3">
            <span>{loadError}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void loadReminders(false)}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {loading && reminders.length === 0 ? (
          <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
            Loading reminders…
          </div>
        ) : reminders.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center space-y-1">
            <p className="text-sm font-medium text-foreground">
              {filter === "pending"
                ? "No pending reminders"
                : "No reminders yet"}
            </p>
            <p className="text-xs text-muted-foreground">
              Schedule a one-shot notification above, from any thread menu, or with{" "}
              <code className="font-mono">bb remind add</code>.
            </p>
          </div>
        ) : (
          <ul className="space-y-2">
            {reminders.map((reminder) => {
              const badge = statusMeta(reminder.status);
              const isBusy = busyId === reminder.id;
              return (
                <li
                  key={reminder.id}
                  className="rounded-lg border border-border bg-card p-3.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground break-words">
                          {reminder.title}
                        </span>
                        {actionLabel(reminder.action) !== null ? (
                          <span className="inline-flex items-center rounded-full border border-border bg-secondary/60 px-2 py-0.5 text-xs text-secondary-foreground">
                            {actionLabel(reminder.action)}
                          </span>
                        ) : null}
                        {reminder.status !== "pending" ? (
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        ) : null}
                      </div>

                      {reminder.body ? (
                        <p className="text-xs text-muted-foreground break-words">
                          {reminder.body}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span>
                          {reminder.status === "pending"
                            ? `${formatDateTimeLabel(reminder.dueAt, nowMs)} · ${formatRelativeTime(reminder.dueAt, nowMs)}`
                            : reminder.firedAt !== null
                              ? `${formatDateTimeLabel(reminder.firedAt, nowMs)}`
                              : formatDateTimeLabel(reminder.dueAt, nowMs)}
                        </span>

                        {reminder.deliveredChannels.length > 0 ? (
                          <span>via {reminder.deliveredChannels.join(", ")}</span>
                        ) : null}

                        {reminder.wokenThread ? (
                          <span>woke thread</span>
                        ) : null}

                        {reminder.threadId !== null ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-foreground/80 underline-offset-4 hover:underline cursor-pointer"
                            onClick={() => navigate.toThread(reminder.threadId!)}
                          >
                            <Icon name="Link" className="size-3" />
                            <span className="truncate max-w-56">
                              {reminder.threadTitle ?? reminder.threadId}
                            </span>
                          </button>
                        ) : null}
                      </div>

                      {reminder.errorMessage !== null ? (
                        <p className="text-xs text-destructive">
                          {reminder.errorMessage}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      {reminder.status === "pending" ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() =>
                              void handleSnooze(reminder, defaultSnoozeMinutes)
                            }
                          >
                            +{defaultSnoozeMinutes}m
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => void handleFireNow(reminder)}
                          >
                            Send now
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => void handleCancel(reminder)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <>
                          {reminder.status !== "cancelled" ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() =>
                                void handleSnooze(reminder, defaultSnoozeMinutes)
                              }
                            >
                              Snooze +{defaultSnoozeMinutes}m
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => void handleDelete(reminder)}
                          >
                            Delete
                          </Button>
                        </>
                      )}
                    </div>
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
