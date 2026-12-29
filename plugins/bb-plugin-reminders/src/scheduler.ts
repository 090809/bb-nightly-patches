import {
  experimental_BbHttpError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  pushSendOutputSchema,
  REMINDERS_REALTIME_CHANNEL,
  type Reminder,
  type ReminderChannel,
} from "./contract.js";
import type { ReminderStorage } from "./storage.js";

const MAX_SLEEP_MS = 60_000;
const PUSH_MAX_RETRIES = 2;
const DEFAULT_PUSH_RETRY_DELAY_MS = 1_500;

function formatError(error: unknown): string {
  if (error instanceof experimental_BbHttpError) {
    return error.code ? `${error.code}: ${error.message}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function isTransientPushError(error: unknown): boolean {
  if (error instanceof experimental_BbHttpError) {
    if (error.code === "thread_not_found" || error.code === "sender_stopped") {
      return false;
    }
    return error.status >= 500 || error.status === 429;
  }
  return true;
}

export function formatWakePrompt(reminder: Reminder): string {
  const details = reminder.body.trim();
  const lines = [`[bb reminder due:${reminder.id}]`, "", reminder.title];
  if (details.length > 0) {
    lines.push("", details);
  }
  return lines.join("\n");
}

export class ReminderScheduler {
  private readonly inFlightIds = new Set<string>();
  private wakeResolver: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly storage: ReminderStorage,
    private readonly now: () => number = () => Date.now(),
    private readonly pushRetryDelayMs: number = DEFAULT_PUSH_RETRY_DELAY_MS,
  ) {}

  wake(): void {
    const resolve = this.wakeResolver;
    this.wakeResolver = null;
    resolve?.();
  }

  dispose(): void {
    this.disposed = true;
    this.wake();
  }

  notifyStateChanged(): void {
    if (this.disposed) return;
    this.bb.rpc.experimental_invalidate(["reminders:list", "reminders:summary"]);
    this.bb.realtime.publish(REMINDERS_REALTIME_CHANNEL, { ts: this.now() });
    this.wake();
  }

  async runLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.disposed) {
      await this.deliverDue(signal);
      if (signal.aborted || this.disposed) break;

      const nextDueAt = this.storage.getNextPendingDueAt();
      const waitMs =
        nextDueAt === null
          ? MAX_SLEEP_MS
          : Math.min(MAX_SLEEP_MS, Math.max(0, nextDueAt - this.now()));

      if (waitMs > 0) {
        await this.sleepUntilWake(waitMs, signal);
      }
    }
  }

  async deliverDue(signal?: AbortSignal): Promise<number> {
    let delivered = 0;
    while (!signal?.aborted && !this.disposed) {
      const due = this.storage.listDuePending(this.now(), 50);
      const batch = due.filter((item) => !this.inFlightIds.has(item.id));
      if (batch.length === 0) break;

      for (const item of batch) {
        if (signal?.aborted || this.disposed) break;
        const result = await this.deliverReminder(item.id);
        if (result !== null) delivered += 1;
      }
    }
    return delivered;
  }

  async deliverReminder(id: string): Promise<Reminder | null> {
    if (this.inFlightIds.has(id)) {
      return this.storage.get(id);
    }

    const current = this.storage.get(id);
    if (current === null || current.status !== "pending") {
      return current;
    }

    this.inFlightIds.add(id);
    try {
      const shouldPush =
        current.action === "notify" || current.action === "both";
      const shouldWake =
        current.action === "wake" || current.action === "both";

      const pushResult = shouldPush
        ? await this.sendPushNotification(current)
        : null;
      const wakeResult = shouldWake ? await this.wakeThread(current) : null;
      const ts = this.now();

      const pushOk = pushResult?.ok ?? false;
      const wakeOk = wakeResult?.ok ?? false;
      const errors: string[] = [];
      if (pushResult !== null && !pushResult.ok) {
        errors.push(
          current.action === "both"
            ? `Push failed: ${pushResult.errorMessage}`
            : pushResult.errorMessage,
        );
      }
      if (wakeResult !== null && !wakeResult.ok) {
        errors.push(
          current.action === "both"
            ? `Wake failed: ${wakeResult.errorMessage}`
            : wakeResult.errorMessage,
        );
      }

      if (pushOk || wakeOk) {
        const updated = this.storage.markFired(id, {
          firedAt: ts,
          deliveredChannels: pushResult?.ok ? pushResult.channels : [],
          wokenThread: wakeOk,
          errorMessage: errors.length > 0 ? errors.join(" | ") : null,
          ...(pushResult?.ok && pushResult.clearedThreadId
            ? { threadId: null }
            : {}),
          updatedAt: ts,
        });
        this.notifyStateChanged();
        return updated;
      }

      const updated = this.storage.markFailed(id, {
        firedAt: ts,
        errorMessage: errors.join(" | ") || "Reminder delivery failed.",
        updatedAt: ts,
      });
      this.notifyStateChanged();
      return updated;
    } finally {
      this.inFlightIds.delete(id);
    }
  }

  private async wakeThread(
    reminder: Reminder,
  ): Promise<{ ok: true } | { ok: false; errorMessage: string }> {
    if (reminder.threadId === null) {
      return {
        ok: false,
        errorMessage: "No linked thread to wake.",
      };
    }

    try {
      const thread = await this.bb.sdk.threads.get({
        threadId: reminder.threadId,
      });
      if (thread.deletedAt !== null) {
        return {
          ok: false,
          errorMessage: `Linked thread ${reminder.threadId} was deleted.`,
        };
      }
      if (thread.archivedAt !== null) {
        return {
          ok: false,
          errorMessage: `Linked thread ${reminder.threadId} is archived.`,
        };
      }
      if (thread.status === "stopping") {
        return {
          ok: false,
          errorMessage: `Linked thread ${reminder.threadId} is stopping.`,
        };
      }

      await this.bb.sdk.threads.send({
        threadId: reminder.threadId,
        input: [
          {
            type: "text",
            text: formatWakePrompt(reminder),
            mentions: [],
          },
        ],
        mode: "steer-if-active",
      });
      return { ok: true };
    } catch (error) {
      if (
        error instanceof experimental_BbHttpError &&
        error.status === 404
      ) {
        return {
          ok: false,
          errorMessage: `Linked thread ${reminder.threadId} was deleted.`,
        };
      }
      const message = formatError(error);
      this.bb.log.warn(
        `Failed to wake thread ${reminder.threadId} for reminder ${reminder.id}: ${message}`,
      );
      return { ok: false, errorMessage: message };
    }
  }

  private async sendPushNotification(reminder: Reminder): Promise<
    | { ok: true; channels: ReminderChannel[]; clearedThreadId: boolean }
    | { ok: false; errorMessage: string }
  > {
    const sendOnce = async (
      threadId: string | null,
    ): Promise<ReminderChannel[]> => {
      const response = await this.bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: reminder.title,
          body: reminder.body,
          ...(threadId !== null ? { threadId } : {}),
        },
        outputSchema: pushSendOutputSchema,
      });
      return response.channels;
    };

    for (let attempt = 0; attempt <= PUSH_MAX_RETRIES; attempt += 1) {
      try {
        const channels = await sendOnce(reminder.threadId);
        if (channels.length === 0) {
          return {
            ok: false,
            errorMessage:
              "No notification channel received this reminder. Check Settings → Push notifications.",
          };
        }
        return { ok: true, channels, clearedThreadId: false };
      } catch (error) {
        if (
          reminder.threadId !== null &&
          error instanceof experimental_BbHttpError &&
          error.code === "thread_not_found"
        ) {
          try {
            const channels = await sendOnce(null);
            if (channels.length === 0) {
              return {
                ok: false,
                errorMessage:
                  "Linked thread was deleted and no notification channel received the fallback reminder.",
              };
            }
            return { ok: true, channels, clearedThreadId: true };
          } catch (fallbackError) {
            this.bb.log.warn(
              `Failed fallback delivery for reminder ${reminder.id}: ${formatError(fallbackError)}`,
            );
            return { ok: false, errorMessage: formatError(fallbackError) };
          }
        }

        if (
          attempt < PUSH_MAX_RETRIES &&
          !this.disposed &&
          isTransientPushError(error)
        ) {
          if (this.pushRetryDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, this.pushRetryDelayMs * (attempt + 1)),
            );
          }
          continue;
        }

        const message = formatError(error);
        this.bb.log.warn(
          `Failed to deliver reminder ${reminder.id}: ${message}`,
        );
        return { ok: false, errorMessage: message };
      }
    }

    return {
      ok: false,
      errorMessage: "Failed to deliver push notification after retries.",
    };
  }

  private sleepUntilWake(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        if (this.wakeResolver === finish) {
          this.wakeResolver = null;
        }
        resolve();
      };
      this.wakeResolver = finish;
      const timer = setTimeout(finish, ms);
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}
