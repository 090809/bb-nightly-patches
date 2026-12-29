import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { computeBusyThreadIds, setsEqual, type ThreadLinkNode } from "./busy.js";
import {
  DEFAULT_BACKFILL_DAYS,
  DEFAULT_STALE_HOURS,
  REVIEW_STATE_CHANGED,
  formatAgeShortRu,
  isRecordStale,
  rpcContract,
  type ThreadReviewRecord,
} from "./contract.js";
import { createThreadReviewStore } from "./store.js";

export { rpcContract } from "./contract.js";
export type { ThreadReviewOutcome, ThreadReviewRecord, ThreadReviewState } from "./contract.js";

const INITIAL_BACKFILL_META_KEY = "initial_backfill_done_at";

interface TrackableThread {
  id: string;
  parentThreadId: string | null;
  visibility: "hidden" | "visible";
  archivedAt: number | null;
  deletedAt: number | null;
  status: string;
  createdAt: number;
  latestAttentionAt: number;
  updatedAt: number;
}

function isTrackable(thread: TrackableThread, trackChildThreads: boolean): boolean {
  if (thread.visibility === "hidden") return false;
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (!trackChildThreads && thread.parentThreadId !== null) return false;
  return true;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    staleHours: {
      type: "number",
      label: "Порог «забытого» треда (часы)",
      description:
        "Через сколько часов незавершённый ответ выделяется красным как забытый.",
      default: DEFAULT_STALE_HOURS,
    },
    trackChildThreads: {
      type: "boolean",
      label: "Отслеживать дочерние треды",
      description:
        "По умолчанию отслеживаются только корневые треды, как и стандартный индикатор непрочитанного.",
      default: false,
    },
    showRowIcon: {
      type: "boolean",
      label: "Показывать иконку статуса в сайдбаре",
      description:
        "Рисует янтарную/красную метку в статус-слоте строки для прочитанных незавершённых тредов.",
      default: true,
    },
    showRowMetadata: {
      type: "boolean",
      label: "Показывать строку статуса под названием треда",
      description:
        "Выводит статус и возраст ответа во второй строке сайдбара (требует Organize → Rows → Metadata).",
      default: true,
    },
  });

  const resolvedSettings = await settings.get();
  const staleHours =
    typeof resolvedSettings.staleHours === "number" &&
    Number.isFinite(resolvedSettings.staleHours) &&
    resolvedSettings.staleHours >= 1
      ? resolvedSettings.staleHours
      : DEFAULT_STALE_HOURS;
  const trackChildThreads = resolvedSettings.trackChildThreads === true;

  const db = bb.storage.database();
  const store = createThreadReviewStore(db, (database, statements) =>
    bb.storage.migrate(database, statements),
  );

  // Tracks every currently running thread (visible AND hidden workflow/subagent workers)
  // and their parent/lifecycleOwner links so any parent with active agent-side work
  // is not marked as waiting on the user.
  const activeThreadIds = new Set<string>();
  const linksById = new Map<string, ThreadLinkNode>();
  let cachedBusyThreadIds = new Set<string>();

  function rememberLinks(thread: {
    id: string;
    parentThreadId: string | null;
    lifecycleOwnerThreadId: string | null;
  }) {
    linksById.set(thread.id, {
      id: thread.id,
      parentThreadId: thread.parentThreadId,
      lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId,
    });
  }

  function recomputeBusySet(): boolean {
    const next = computeBusyThreadIds(activeThreadIds, linksById);
    const changed = !setsEqual(cachedBusyThreadIds, next);
    cachedBusyThreadIds = next;
    return changed;
  }

  function countUnbusyOpen(): number {
    if (cachedBusyThreadIds.size === 0) return store.countOpen();
    let count = 0;
    for (const row of store.list("needs_close")) {
      if (!cachedBusyThreadIds.has(row.threadId)) count += 1;
    }
    return count;
  }

  function publishChange(reason: string, threadIds?: readonly string[]) {
    bb.realtime.publish(REVIEW_STATE_CHANGED, {
      reason,
      openCount: countUnbusyOpen(),
      threadIds: threadIds ? [...threadIds] : null,
      at: Date.now(),
    });
  }

  async function hydrateMissingAncestors(
    initialMissing: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    let frontier = Array.from(new Set(initialMissing)).filter(
      (id) => !linksById.has(id),
    );
    let hops = 0;
    while (frontier.length > 0 && hops < 6 && !signal?.aborted) {
      hops += 1;
      const nextFrontier: string[] = [];
      for (let i = 0; i < frontier.length; i += 200) {
        const chunk = frontier.slice(i, i + 200);
        const fetched = await bb.sdk.threads.list({
          threadIds: chunk,
          includeHidden: true,
          limit: 200,
          signal,
        });
        for (const t of fetched) {
          rememberLinks(t);
          if (t.parentThreadId && !linksById.has(t.parentThreadId)) {
            nextFrontier.push(t.parentThreadId);
          }
          if (t.lifecycleOwnerThreadId && !linksById.has(t.lifecycleOwnerThreadId)) {
            nextFrontier.push(t.lifecycleOwnerThreadId);
          }
        }
      }
      frontier = Array.from(new Set(nextFrontier)).filter(
        (id) => !linksById.has(id),
      );
    }
    return recomputeBusySet();
  }

  async function syncRunningThreads(signal?: AbortSignal): Promise<void> {
    const running = await bb.sdk.threads.listRunning({ signal });
    activeThreadIds.clear();
    if (running.length > 0) {
      const runningIds = running.map((r) => r.id);
      const missingAncestors: string[] = [];
      for (let i = 0; i < runningIds.length; i += 200) {
        if (signal?.aborted) return;
        const chunk = runningIds.slice(i, i + 200);
        const fetched = await bb.sdk.threads.list({
          threadIds: chunk,
          includeHidden: true,
          limit: 200,
          signal,
        });
        for (const t of fetched) {
          if (t.archivedAt !== null || t.deletedAt !== null) continue;
          activeThreadIds.add(t.id);
          rememberLinks(t);
          if (t.parentThreadId && !linksById.has(t.parentThreadId)) {
            missingAncestors.push(t.parentThreadId);
          }
          if (t.lifecycleOwnerThreadId && !linksById.has(t.lifecycleOwnerThreadId)) {
            missingAncestors.push(t.lifecycleOwnerThreadId);
          }
        }
      }
      await hydrateMissingAncestors(missingAncestors, signal);
    }
    if (recomputeBusySet()) {
      publishChange("startup.running");
    }
  }

  async function backfillRecentThreads(
    days: number,
    signal?: AbortSignal,
  ): Promise<{ addedCount: number; scannedCount: number }> {
    const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
    const limit = 200;
    let offset = 0;
    let scannedCount = 0;
    let addedCount = 0;
    const addedIds: string[] = [];

    for (;;) {
      if (signal?.aborted) break;
      const items = await bb.sdk.threads.list({
        archived: false,
        hasParent: trackChildThreads ? undefined : false,
        includeHidden: false,
        limit,
        offset,
        signal,
      });

      scannedCount += items.length;

      for (const thread of items) {
        if (!isTrackable(thread, trackChildThreads)) continue;
        if (thread.status !== "idle" && thread.status !== "error") continue;
        const attentionAt = thread.latestAttentionAt;
        if (attentionAt < cutoffMs) continue;
        // Skip brand-new threads that never received an agent turn.
        if (attentionAt <= 0 || attentionAt <= thread.createdAt) continue;

        const outcome = thread.status === "error" ? "failed" : "completed";
        if (store.seedOpenIfAbsent(thread.id, attentionAt, outcome)) {
          addedCount += 1;
          addedIds.push(thread.id);
        }
      }

      if (items.length < limit) break;
      offset += limit;
    }

    if (addedCount > 0) {
      publishChange("backfill", addedIds);
    }
    return { addedCount, scannedCount };
  }

  async function reconcileTrackedThreads(signal?: AbortSignal): Promise<void> {
    const openRows = store.list("needs_close");
    if (openRows.length === 0) return;

    const changedIds: string[] = [];
    const chunkSize = 200;
    for (let i = 0; i < openRows.length; i += chunkSize) {
      if (signal?.aborted) return;
      const chunk = openRows.slice(i, i + chunkSize);
      const ids = chunk.map((r) => r.threadId);
      const threads = await bb.sdk.threads.list({
        threadIds: ids,
        includeHidden: true,
        limit: chunkSize,
        signal,
      });
      const byId = new Map(threads.map((t) => [t.id, t]));
      for (const row of chunk) {
        const live = byId.get(row.threadId);
        if (!live || live.deletedAt !== null) {
          if (store.remove(row.threadId)) changedIds.push(row.threadId);
        } else if (live.archivedAt !== null) {
          if (store.markArchived(row.threadId)) changedIds.push(row.threadId);
        } else if (
          live.latestAttentionAt > row.answeredAt &&
          (live.status === "idle" || live.status === "error")
        ) {
          store.recordAnswer(
            row.threadId,
            live.latestAttentionAt,
            live.status === "error" ? "failed" : "completed",
          );
          changedIds.push(row.threadId);
        }
      }
    }

    if (changedIds.length > 0) {
      publishChange("reconcile", changedIds);
    }
  }

  // Register lifecycle handlers BEFORE startup reconciliation so no completion is missed.
  bb.events.on("thread.created", ({ thread }) => {
    rememberLinks(thread);
  });

  bb.events.on("experimental_thread.parentChanged", ({ thread }) => {
    rememberLinks(thread);
    if (recomputeBusySet()) {
      publishChange("thread.parentChanged", [thread.id]);
    }
  });

  bb.events.on("thread.active", ({ thread }) => {
    rememberLinks(thread);
    activeThreadIds.add(thread.id);
    const missing: string[] = [];
    if (thread.parentThreadId && !linksById.has(thread.parentThreadId)) {
      missing.push(thread.parentThreadId);
    }
    if (
      thread.lifecycleOwnerThreadId &&
      !linksById.has(thread.lifecycleOwnerThreadId)
    ) {
      missing.push(thread.lifecycleOwnerThreadId);
    }
    if (recomputeBusySet()) {
      publishChange("thread.active", [thread.id]);
    }
    if (missing.length > 0) {
      void hydrateMissingAncestors(missing)
        .then((changed) => {
          if (changed) publishChange("thread.active.ancestors", [thread.id]);
        })
        .catch(() => {
          // Best-effort ancestor resolution; next sync or event reconciles.
        });
    }
  });

  bb.events.on("thread.idle", ({ thread }) => {
    rememberLinks(thread);
    activeThreadIds.delete(thread.id);
    const busyChanged = recomputeBusySet();

    if (isTrackable(thread, trackChildThreads)) {
      const answeredAt = Math.max(thread.latestAttentionAt || 0, Date.now());
      store.recordAnswer(thread.id, answeredAt, "completed");
      publishChange("thread.idle", [thread.id]);
    } else if (busyChanged) {
      publishChange("child.idle", [thread.id]);
    }
  });

  bb.events.on("thread.failed", ({ thread }) => {
    rememberLinks(thread);
    activeThreadIds.delete(thread.id);
    const busyChanged = recomputeBusySet();

    if (isTrackable(thread, trackChildThreads)) {
      const answeredAt = Math.max(thread.latestAttentionAt || 0, Date.now());
      store.recordAnswer(thread.id, answeredAt, "failed");
      publishChange("thread.failed", [thread.id]);
    } else if (busyChanged) {
      publishChange("child.failed", [thread.id]);
    }
  });

  bb.events.on("thread.archived", ({ thread }) => {
    activeThreadIds.delete(thread.id);
    const busyChanged = recomputeBusySet();
    const archived = store.markArchived(thread.id);
    if (archived || busyChanged) {
      publishChange("thread.archived", [thread.id]);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    activeThreadIds.delete(thread.id);
    linksById.delete(thread.id);
    const busyChanged = recomputeBusySet();
    const removed = store.remove(thread.id);
    if (removed || busyChanged) {
      publishChange("thread.deleted", [thread.id]);
    }
  });

  // One-shot startup reconciliation + initial 7-day backfill via background service.
  bb.background.service("startup-sync", {
    async start(signal) {
      try {
        await syncRunningThreads(signal);
        if (store.getMeta(INITIAL_BACKFILL_META_KEY) === null) {
          const res = await backfillRecentThreads(DEFAULT_BACKFILL_DAYS, signal);
          if (!signal.aborted) {
            store.setMeta(INITIAL_BACKFILL_META_KEY, String(Date.now()));
            bb.log.info(
              `initial backfill completed: added=${res.addedCount}, scanned=${res.scannedCount}`,
            );
          }
        }
        await reconcileTrackedThreads(signal);
      } catch (err) {
        if (!signal.aborted) {
          bb.log.warn(
            `startup sync failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  });

  bb.rpc.register(rpcContract, {
    list(input) {
      const records = store.list(input?.state);
      return {
        records,
        openCount: countUnbusyOpen(),
        staleHours,
        busyThreadIds: Array.from(cachedBusyThreadIds),
      };
    },
    by_thread_ids({ keys }) {
      return store.getByThreadIds(keys);
    },
    mark_done({ threadId }) {
      const record = store.markDone(threadId);
      publishChange("mark_done", [threadId]);
      return { record };
    },
    mark_many_done({ threadIds }) {
      const updatedCount = store.markManyDone(threadIds);
      if (updatedCount > 0) {
        publishChange("mark_many_done", threadIds);
      }
      return { updatedCount };
    },
    reopen({ threadId }) {
      const record = store.reopen(threadId);
      publishChange("reopen", [threadId]);
      return { record };
    },
    async backfill({ days }) {
      return backfillRecentThreads(days);
    },
  });

  function formatRecordLine(
    record: ThreadReviewRecord,
    title: string | null,
    now: number,
    busy: boolean,
  ): string {
    const stale = isRecordStale(record, staleHours, now);
    const badge = busy
      ? "[working]"
      : record.state === "done"
        ? "[done]"
        : stale
          ? "[stale]"
          : "[open]";
    const age = formatAgeShortRu(record.answeredAt, now);
    const label = title ? `  ${title}` : "";
    return `${badge} ${record.threadId}  (${age})${label}`;
  }

  bb.cli.register(
    defineCli({
      name: "thread-review",
      summary: "Отслеживание и закрытие тредов с ответом агента",
      commands: {
        list: cliCommand({
          summary: "Показать незавершённые треды (или все с --all)",
          options: {
            all: {
              type: "boolean",
              description: "Включить также завершённые и работающие треды",
            },
            json: {
              type: "boolean",
              description: "Вывести машиночитаемый JSON",
            },
          },
          async run(input, ctx) {
            const rawRecords = store.list(input.options.all ? undefined : "needs_close");
            const records = input.options.all
              ? rawRecords
              : rawRecords.filter((r) => !cachedBusyThreadIds.has(r.threadId));
            const now = Date.now();
            const titleById = new Map<string, string>();
            if (records.length > 0) {
              const ids = records.slice(0, 200).map((r) => r.threadId);
              const threads = await bb.sdk.threads.list({
                threadIds: ids,
                includeHidden: true,
                limit: 200,
                signal: ctx.signal,
              });
              for (const t of threads) {
                titleById.set(t.id, t.title ?? t.titleFallback ?? t.id);
              }
            }
            const enriched = records.map((r) => ({
              ...r,
              title: titleById.get(r.threadId) ?? null,
              stale: isRecordStale(r, staleHours, now),
              busy: cachedBusyThreadIds.has(r.threadId),
            }));
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ records: enriched, staleHours }) };
            }
            if (enriched.length === 0) {
              return {
                exitCode: 0,
                stdout: input.options.all
                  ? "Нет отслеживаемых тредов."
                  : "Все треды с ответами завершены.",
              };
            }
            return {
              exitCode: 0,
              stdout: enriched
                .map((r) => formatRecordLine(r, r.title, now, r.busy))
                .join("\n"),
            };
          },
        }),
        done: cliCommand({
          summary: "Отметить тред завершённым",
          positionals: [
            { name: "threadId", description: "ID треда (например thr_...)", required: false },
          ],
          options: {
            json: { type: "boolean", description: "Вывести JSON" },
          },
          async run(input, ctx) {
            const threadId = input.positionals.threadId ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("Не указан ID треда.", {
                code: "missing_thread_id",
                hint: "Передайте ID: `bb thread-review done <threadId>`",
              });
            }
            const record = store.markDone(threadId);
            publishChange("cli.done", [threadId]);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ record })
                : `Завершён: ${record.threadId}`,
            };
          },
        }),
        reopen: cliCommand({
          summary: "Вернуть тред в список незавершённых",
          positionals: [
            { name: "threadId", description: "ID треда", required: false },
          ],
          options: {
            json: { type: "boolean", description: "Вывести JSON" },
          },
          async run(input, ctx) {
            const threadId = input.positionals.threadId ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("Не указан ID треда.", {
                code: "missing_thread_id",
                hint: "Передайте ID: `bb thread-review reopen <threadId>`",
              });
            }
            const record = store.reopen(threadId);
            publishChange("cli.reopen", [threadId]);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ record })
                : `Возвращён в незавершённые: ${record.threadId}`,
            };
          },
        }),
        status: cliCommand({
          summary: "Проверить статус одного треда",
          positionals: [
            { name: "threadId", description: "ID треда", required: false },
          ],
          options: {
            json: { type: "boolean", description: "Вывести JSON" },
          },
          async run(input, ctx) {
            const threadId = input.positionals.threadId ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("Не указан ID треда.", {
                code: "missing_thread_id",
                hint: "Передайте ID: `bb thread-review status <threadId>`",
              });
            }
            const record = store.get(threadId);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  threadId,
                  record,
                  stale: record ? isRecordStale(record, staleHours) : false,
                  busy: cachedBusyThreadIds.has(threadId),
                }),
              };
            }
            if (!record) {
              return { exitCode: 0, stdout: `${threadId}: не отслеживается` };
            }
            return {
              exitCode: 0,
              stdout: formatRecordLine(
                record,
                null,
                Date.now(),
                cachedBusyThreadIds.has(threadId),
              ),
            };
          },
        }),
        backfill: cliCommand({
          summary: "Подтянуть активные треды с ответом за последние N дней",
          options: {
            days: {
              type: "integer",
              min: 1,
              max: 365,
              default: DEFAULT_BACKFILL_DAYS,
              description: "За сколько последних дней искать отвеченные треды (1–365)",
            },
            json: { type: "boolean", description: "Вывести JSON" },
          },
          async run(input, ctx) {
            const days = input.options.days ?? DEFAULT_BACKFILL_DAYS;
            const result = await backfillRecentThreads(days, ctx.signal);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Добавлено ${result.addedCount} незавершённых тредов (проверено ${result.scannedCount} за ${days} дн.).`,
            };
          },
        }),
      },
    }),
  );

  bb.onDispose(() => {
    bb.log.info("thread-review disposed");
  });
}
