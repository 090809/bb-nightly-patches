import {
  useSettings,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import {
  formatAgeShortRu,
  isRecordStale,
  type ThreadReviewRecord,
} from "../contract.js";
import { useBusyThreadIds } from "./use-busy-threads.js";
import { useMinuteTick, useReviewStore } from "./use-review-state.js";

export interface ReviewRowMetadataData {
  recordsById: ReadonlyMap<string, ThreadReviewRecord>;
  busyThreadIds: ReadonlySet<string>;
  staleHours: number;
  now: number;
  showRowMetadata: boolean;
}

export function useReviewRowMetadataData(): ReviewRowMetadataData {
  const { recordsById, staleHours } = useReviewStore();
  const busyThreadIds = useBusyThreadIds();
  const { values: settings } = useSettings();
  const now = useMinuteTick();
  return {
    recordsById,
    busyThreadIds,
    staleHours,
    now,
    showRowMetadata: settings?.showRowMetadata !== false,
  };
}

export function ReviewRowMetadata({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<ReviewRowMetadataData>) {
  if (!data.showRowMetadata) return null;
  if (thread.isArchived || thread.isHidden) return null;
  if (data.busyThreadIds.has(thread.id)) return null;
  if (thread.status !== "idle" && thread.status !== "error") return null;

  const record = data.recordsById.get(thread.id);
  if (!record || record.state !== "needs_close") return null;

  const age = formatAgeShortRu(record.answeredAt, data.now);

  if (thread.isUnread) {
    return (
      <span
        className="inline-flex items-center gap-1 truncate text-[11px] font-medium"
        style={{ color: "var(--success, #3fb950)" }}
        title={`Новый ответ агента (${age} назад)`}
      >
        <span>Новый ответ · {age}</span>
      </span>
    );
  }

  const stale = isRecordStale(record, data.staleHours, data.now);
  if (stale) {
    return (
      <span
        className="inline-flex items-center gap-1 truncate text-[11px] font-medium"
        style={{ color: "var(--destructive, #f85149)" }}
        title={`Тред прочитан, но не завершён уже ${age}`}
      >
        <span>Забыт · {age}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1 truncate text-[11px] font-medium"
      style={{ color: "var(--warning, #e3a024)" }}
      title={`Тред прочитан, но не отмечен завершённым (ответ ${age} назад)`}
    >
      <span>Не завершён · {age}</span>
    </span>
  );
}
