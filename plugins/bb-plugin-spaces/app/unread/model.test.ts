import { describe, expect, it } from "vitest";
import { makeSidebarThread } from "./fixtures";
import { selectUnreadThreads } from "./model";

describe("selectUnreadThreads", () => {
  it("keeps only unread idle and error threads, including children", () => {
    const threads = [
      makeSidebarThread({ id: "thr_idle", isUnread: true }),
      makeSidebarThread({
        id: "thr_error",
        status: "error",
        isUnread: true,
      }),
      makeSidebarThread({
        id: "thr_child",
        parentThreadId: "thr_idle",
        isUnread: true,
      }),
      makeSidebarThread({
        id: "thr_active",
        status: "active",
        isUnread: true,
      }),
      makeSidebarThread({ id: "thr_read", isUnread: false }),
      makeSidebarThread({
        id: "thr_archived",
        isArchived: true,
        archivedAt: 20,
        isUnread: true,
      }),
      makeSidebarThread({
        id: "thr_hidden",
        isHidden: true,
        isUnread: true,
      }),
      makeSidebarThread({
        id: "thr_confirmation",
        status: "active",
        hasPendingInteraction: true,
        isUnread: false,
      }),
    ];

    expect(
      new Set(selectUnreadThreads(threads).map((thread) => thread.id)),
    ).toEqual(
      new Set(["thr_idle", "thr_error", "thr_child", "thr_confirmation"]),
    );
  });

  it("sorts by attention time and falls back to update time", () => {
    const threads = [
      makeSidebarThread({
        id: "thr_old",
        isUnread: true,
        latestAttentionAt: 10,
        updatedAt: 10,
      }),
      makeSidebarThread({
        id: "thr_fallback",
        isUnread: true,
        latestAttentionAt: null as unknown as number,
        updatedAt: 50,
      }),
      makeSidebarThread({
        id: "thr_new",
        isUnread: true,
        latestAttentionAt: 100,
        updatedAt: 1,
      }),
    ];

    expect(selectUnreadThreads(threads).map((thread) => thread.id)).toEqual([
      "thr_new",
      "thr_fallback",
      "thr_old",
    ]);
  });

  it("does not mutate the SDK thread array", () => {
    const threads = [
      makeSidebarThread({ id: "thr_old", isUnread: true, latestAttentionAt: 1 }),
      makeSidebarThread({ id: "thr_new", isUnread: true, latestAttentionAt: 2 }),
    ];
    const originalOrder = threads.map((thread) => thread.id);

    selectUnreadThreads(threads);

    expect(threads.map((thread) => thread.id)).toEqual(originalOrder);
  });
});
