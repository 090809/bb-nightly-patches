import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  DEFAULT_STALE_HOURS,
  REVIEW_STATE_CHANGED,
  type ThreadReviewRecord,
  type rpcContract,
} from "../contract.js";

export interface ReviewStoreSnapshot {
  records: readonly ThreadReviewRecord[];
  recordsById: ReadonlyMap<string, ThreadReviewRecord>;
  serverBusyThreadIds: ReadonlySet<string>;
  openCount: number;
  staleHours: number;
  isLoading: boolean;
  error: string | null;
}

let snapshot: ReviewStoreSnapshot = {
  records: [],
  recordsById: new Map(),
  serverBusyThreadIds: new Set(),
  openCount: 0,
  staleHours: DEFAULT_STALE_HOURS,
  isLoading: true,
  error: null,
};

let inflight: Promise<void> | null = null;
let loadedOnce = false;
const storeListeners = new Set<() => void>();

function emit() {
  for (const listener of storeListeners) {
    listener();
  }
}

function setRecords(
  records: ThreadReviewRecord[],
  staleHours: number,
  serverBusyThreadIds: ReadonlySet<string> = snapshot.serverBusyThreadIds,
) {
  const map = new Map<string, ThreadReviewRecord>();
  let openCount = 0;
  for (const record of records) {
    map.set(record.threadId, record);
    if (record.state === "needs_close" && !serverBusyThreadIds.has(record.threadId)) {
      openCount += 1;
    }
  }
  snapshot = {
    records,
    recordsById: map,
    serverBusyThreadIds,
    openCount,
    staleHours,
    isLoading: false,
    error: null,
  };
  loadedOnce = true;
  emit();
}

export function applyOptimisticRecord(record: ThreadReviewRecord) {
  const next = new Map(snapshot.recordsById);
  next.set(record.threadId, record);
  const sorted = Array.from(next.values()).sort(
    (a, b) => b.answeredAt - a.answeredAt,
  );
  setRecords(sorted, snapshot.staleHours);
}

export function applyOptimisticManyDone(threadIds: readonly string[], now = Date.now()) {
  const next = new Map(snapshot.recordsById);
  for (const threadId of threadIds) {
    const existing = next.get(threadId);
    next.set(threadId, {
      threadId,
      state: "done",
      answeredAt: existing?.answeredAt ?? now,
      doneAt: now,
      lastOutcome: existing?.lastOutcome ?? "manual",
      updatedAt: now,
    });
  }
  const sorted = Array.from(next.values()).sort(
    (a, b) => b.answeredAt - a.answeredAt,
  );
  setRecords(sorted, snapshot.staleHours);
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getSnapshot(): ReviewStoreSnapshot {
  return snapshot;
}

export function useReviewStore() {
  const rpc = useRpc<typeof rpcContract>();
  const state = useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot);
  const connectionState = useRealtimeConnectionState();
  const prevConnRef = useRef(connectionState);

  const refetch = useCallback(() => {
    if (inflight) return inflight;
    inflight = rpc
      .call("list", {})
      .then((res) => {
        setRecords(res.records, res.staleHours, new Set(res.busyThreadIds));
      })
      .catch((cause) => {
        snapshot = {
          ...snapshot,
          isLoading: false,
          error: cause instanceof Error ? cause.message : String(cause),
        };
        emit();
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }, [rpc]);

  useEffect(() => {
    if (!loadedOnce) {
      void refetch();
    }
  }, [refetch]);

  useRealtime(REVIEW_STATE_CHANGED, () => {
    void refetch();
  });

  useEffect(() => {
    const prev = prevConnRef.current;
    prevConnRef.current = connectionState;
    if (prev !== "connected" && connectionState === "connected" && loadedOnce) {
      void refetch();
    }
  }, [connectionState, refetch]);

  return {
    ...state,
    rpc,
    refetch,
  };
}

// Shared 60s ticker so relative ages and stale highlights update smoothly without per-row timers.
let tickNow = Date.now();
let tickTimer: ReturnType<typeof setInterval> | null = null;
const tickListeners = new Set<() => void>();

function subscribeMinuteTick(listener: () => void): () => void {
  tickListeners.add(listener);
  if (tickTimer === null) {
    tickNow = Date.now();
    tickTimer = setInterval(() => {
      tickNow = Date.now();
      for (const l of tickListeners) l();
    }, 60_000);
  }
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0 && tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

export function useMinuteTick(): number {
  return useSyncExternalStore(
    subscribeMinuteTick,
    () => tickNow,
    () => tickNow,
  );
}

export function useReviewSettings() {
  return {
    DEFAULT_STALE_HOURS,
  };
}
