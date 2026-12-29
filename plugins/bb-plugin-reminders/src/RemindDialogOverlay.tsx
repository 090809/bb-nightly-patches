import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  experimental_showErrorToast,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  REMINDER_BODY_MAX_LENGTH,
  REMINDER_TITLE_MAX_LENGTH,
  type ReminderAction,
  type remindersRpcContract,
} from "./contract.js";
import {
  closeRemindDialog,
  useRemindDialogRequest,
} from "./remind-dialog-state.js";
import {
  formatDateTimeLabel,
  formatRelativeTime,
  nextMorningTimestamp,
  parseAtTimestamp,
  toLocalDateInputValue,
  toLocalTimeInputValue,
} from "./time.js";

type PresetId = "15m" | "30m" | "1h" | "3h" | "tomorrow" | "custom";

const PRESETS: readonly { id: PresetId; label: string }[] = [
  { id: "15m", label: "+15m" },
  { id: "30m", label: "+30m" },
  { id: "1h", label: "+1h" },
  { id: "3h", label: "+3h" },
  { id: "tomorrow", label: "Tomorrow 10:00" },
  { id: "custom", label: "Custom" },
];

function computePresetDueAt(preset: PresetId, nowMs: number): number | null {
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

const ACTIONS: readonly { id: ReminderAction; label: string }[] = [
  { id: "notify", label: "Notify me" },
  { id: "wake", label: "Wake thread" },
  { id: "both", label: "Both" },
];

export function RemindDialogOverlay() {
  const rpc = useRpc<typeof remindersRpcContract>();
  const request = useRemindDialogRequest();
  const isOpen = request !== null;

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [preset, setPreset] = useState<PresetId>("1h");
  const [customDate, setCustomDate] = useState("");
  const [customTime, setCustomTime] = useState("");
  const [attachThread, setAttachThread] = useState(true);
  const [action, setAction] = useState<ReminderAction>("notify");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (request === null) return;
    const defaultCustom = Date.now() + 60 * 60_000;
    setTitle(request.initialTitle);
    setBody("");
    setPreset("1h");
    setCustomDate(toLocalDateInputValue(defaultCustom));
    setCustomTime(toLocalTimeInputValue(defaultCustom));
    setAttachThread(request.threadId !== null);
    setAction("notify");
    setError(null);
    setBusy(false);
  }, [request]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request === null || busy) return;

    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setError("Enter a reminder title.");
      return;
    }

    const now = Date.now();
    const dueAt =
      preset === "custom"
        ? parseAtTimestamp(`${customDate} ${customTime}`, now)
        : computePresetDueAt(preset, now);

    if (dueAt === null || dueAt <= now) {
      setError("Pick a time in the future.");
      return;
    }

    const effectiveThreadId = attachThread ? request.threadId : null;
    const effectiveAction: ReminderAction =
      effectiveThreadId !== null ? action : "notify";

    setBusy(true);
    setError(null);
    try {
      const { reminder } = await rpc.call("create", {
        title: trimmedTitle,
        body: body.trim(),
        dueAt,
        action: effectiveAction,
        threadId: effectiveThreadId,
        origin: "ui",
      });
      closeRemindDialog();
      toast.success(
        `Reminder set for ${formatDateTimeLabel(reminder.dueAt, Date.now())} (${formatRelativeTime(reminder.dueAt, Date.now())})`,
      );
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : String(submitError),
      );
      experimental_showErrorToast({
        error: submitError,
        fallbackMessage: "Failed to create reminder",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) closeRemindDialog();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Schedule reminder</DialogTitle>
          <DialogDescription>
            {action === "wake" && attachThread && request?.threadId !== null
              ? "Re-prompts this thread automatically when due."
              : action === "both" && attachThread && request?.threadId !== null
                ? "Sends a push notification and wakes this thread when due."
                : "Sends a one-shot push notification to your enabled BB channels."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="bb-remind-title" className="text-xs font-medium text-foreground">
              Title
            </label>
            <Input
              id="bb-remind-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={REMINDER_TITLE_MAX_LENGTH}
              placeholder="Check deployment status"
              autoFocus
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="bb-remind-body" className="text-xs font-medium text-foreground">
              Details (optional)
            </label>
            <Input
              id="bb-remind-body"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              maxLength={REMINDER_BODY_MAX_LENGTH}
              placeholder="Optional note shown in the notification"
            />
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-foreground">When</div>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  variant={preset === item.id ? "default" : "outline"}
                  onClick={() => {
                    setPreset(item.id);
                    setError(null);
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </div>
            {preset === "custom" ? (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <Input
                  type="date"
                  aria-label="Reminder date"
                  value={customDate}
                  onChange={(event) => setCustomDate(event.target.value)}
                />
                <Input
                  type="time"
                  aria-label="Reminder time"
                  value={customTime}
                  onChange={(event) => setCustomTime(event.target.value)}
                />
              </div>
            ) : null}
          </div>

          {request?.threadId !== null && request !== null ? (
            <div className="space-y-2.5">
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                <input
                  type="checkbox"
                  checked={attachThread}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setAttachThread(checked);
                    if (!checked) setAction("notify");
                  }}
                  className="rounded border-input"
                />
                <span>Attach current thread</span>
              </label>

              {attachThread ? (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">Action</div>
                  <div className="flex flex-wrap gap-1.5">
                    {ACTIONS.map((item) => (
                      <Button
                        key={item.id}
                        type="button"
                        size="sm"
                        variant={action === item.id ? "default" : "outline"}
                        onClick={() => setAction(item.id)}
                      >
                        {item.label}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => closeRemindDialog()}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy || title.trim().length === 0}>
              {busy ? "Scheduling…" : "Remind me"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
