import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { computeBusyThreadIds, setsEqual, type ThreadLinkNode } from "../busy.ts";
import { formatAgeShortRu, isRecordStale } from "../contract.ts";
import { createThreadReviewStore } from "../store.ts";

function makeStore() {
  const db = new Database(":memory:");
  return createThreadReviewStore(db, (database, statements) => {
    for (const sql of statements) database.exec(sql);
  });
}

test("recordAnswer transitions new and done threads to needs_close", () => {
  const store = makeStore();
  const r1 = store.recordAnswer("thr_1", 1_000, "completed", 1_000);
  assert.equal(r1.state, "needs_close");
  assert.equal(store.countOpen(), 1);

  const done = store.markDone("thr_1", 2_000);
  assert.equal(done.state, "done");
  assert.equal(done.doneAt, 2_000);
  assert.equal(store.countOpen(), 0);

  // A new agent reply must re-open a previously completed thread.
  const r2 = store.recordAnswer("thr_1", 3_000, "failed", 3_000);
  assert.equal(r2.state, "needs_close");
  assert.equal(r2.doneAt, null);
  assert.equal(r2.lastOutcome, "failed");
  assert.equal(store.countOpen(), 1);
});

test("seedOpenIfAbsent does not overwrite existing done threads", () => {
  const store = makeStore();
  store.markDone("thr_done", 5_000);

  const seededDone = store.seedOpenIfAbsent("thr_done", 4_000, "completed", 6_000);
  assert.equal(seededDone, false);
  assert.equal(store.get("thr_done")?.state, "done");

  const seededNew = store.seedOpenIfAbsent("thr_new", 4_500, "completed", 6_000);
  assert.equal(seededNew, true);
  assert.equal(store.get("thr_new")?.state, "needs_close");
  assert.equal(store.get("thr_new")?.answeredAt, 4_500);
});

test("archive closes open threads and remove deletes rows", () => {
  const store = makeStore();
  store.recordAnswer("thr_a", 1_000, "completed", 1_000);
  store.recordAnswer("thr_b", 2_000, "completed", 2_000);

  assert.equal(store.markArchived("thr_a", 3_000), true);
  assert.equal(store.markArchived("thr_a", 4_000), false);
  assert.equal(store.get("thr_a")?.state, "done");

  assert.equal(store.remove("thr_b"), true);
  assert.equal(store.get("thr_b"), null);
  assert.equal(store.countOpen(), 0);
});

test("getByThreadIds returns nulls for untracked ids and markManyDone closes batch", () => {
  const store = makeStore();
  store.recordAnswer("thr_1", 1_000, "completed", 1_000);
  store.recordAnswer("thr_2", 2_000, "completed", 2_000);

  const map = store.getByThreadIds(["thr_1", "thr_missing", "thr_2"]);
  assert.equal(map.thr_1?.state, "needs_close");
  assert.equal(map.thr_2?.state, "needs_close");
  assert.equal(map.thr_missing, null);

  const updated = store.markManyDone(["thr_1", "thr_2", "thr_1"], 5_000);
  assert.equal(updated, 2);
  assert.equal(store.countOpen(), 0);
});

test("reopen puts a done thread back into needs_close preserving answeredAt", () => {
  const store = makeStore();
  store.recordAnswer("thr_1", 10_000, "completed", 10_000);
  store.markDone("thr_1", 20_000);
  const reopened = store.reopen("thr_1", 30_000);
  assert.equal(reopened.state, "needs_close");
  assert.equal(reopened.answeredAt, 10_000);
  assert.equal(reopened.doneAt, null);
});

test("isRecordStale and formatAgeShortRu behave accurately", () => {
  const now = 100 * 3_600_000;
  assert.equal(
    isRecordStale({ state: "needs_close", answeredAt: now - 23 * 3_600_000 }, 24, now),
    false,
  );
  assert.equal(
    isRecordStale({ state: "needs_close", answeredAt: now - 24 * 3_600_000 }, 24, now),
    true,
  );
  assert.equal(
    isRecordStale({ state: "done", answeredAt: now - 48 * 3_600_000 }, 24, now),
    false,
  );

  assert.equal(formatAgeShortRu(now - 20_000, now), "сейчас");
  assert.equal(formatAgeShortRu(now - 12 * 60_000, now), "12м");
  assert.equal(formatAgeShortRu(now - 3 * 3_600_000, now), "3ч");
  assert.equal(formatAgeShortRu(now - 2 * 86_400_000, now), "2д");
});

test("computeBusyThreadIds propagates hidden workflow workers and nested subthreads to root", () => {
  const links = new Map<string, ThreadLinkNode>([
    ["thr_root", { id: "thr_root", parentThreadId: null, lifecycleOwnerThreadId: null }],
    [
      "thr_wf_worker",
      {
        id: "thr_wf_worker",
        parentThreadId: null,
        lifecycleOwnerThreadId: "thr_root",
      },
    ],
    [
      "thr_child",
      { id: "thr_child", parentThreadId: "thr_root", lifecycleOwnerThreadId: null },
    ],
    [
      "thr_grandchild",
      { id: "thr_grandchild", parentThreadId: "thr_child", lifecycleOwnerThreadId: null },
    ],
    ["thr_other", { id: "thr_other", parentThreadId: null, lifecycleOwnerThreadId: null }],
  ]);

  // Workflow worker active -> idle root must be marked busy.
  const wfBusy = computeBusyThreadIds(["thr_wf_worker"], links);
  assert.equal(wfBusy.has("thr_wf_worker"), true);
  assert.equal(wfBusy.has("thr_root"), true);
  assert.equal(wfBusy.has("thr_other"), false);

  // Grandchild active -> both child and root must be marked busy.
  const nestedBusy = computeBusyThreadIds(["thr_grandchild"], links);
  assert.equal(nestedBusy.has("thr_grandchild"), true);
  assert.equal(nestedBusy.has("thr_child"), true);
  assert.equal(nestedBusy.has("thr_root"), true);

  // Cycle safety
  const cyclic = new Map<string, ThreadLinkNode>([
    ["a", { id: "a", parentThreadId: "b", lifecycleOwnerThreadId: null }],
    ["b", { id: "b", parentThreadId: "a", lifecycleOwnerThreadId: null }],
  ]);
  const cycBusy = computeBusyThreadIds(["a"], cyclic);
  assert.equal(setsEqual(cycBusy, new Set(["a", "b"])), true);
});
