---
name: thread-review
description: "Track BB threads that received an agent reply until the user explicitly marks them done; inspect open/stale threads or close/reopen them via `bb thread-review`."
---

# Thread Review

Tracks root threads where an agent finished a turn (`thread.idle` / `thread.failed`) and keeps them marked as `needs_close` even after the user opens and reads the thread. A thread leaves the open list only when explicitly marked done, archived, or deleted. A subsequent agent reply automatically re-marks a done thread as `needs_close`.

## CLI commands

```sh
bb thread-review list [--all] [--json]
bb thread-review done [threadId] [--json]
bb thread-review reopen [threadId] [--json]
bb thread-review status [threadId] [--json]
bb thread-review backfill [--days <1-365>] [--json]
```

- `done`, `reopen`, and `status` default to the current `BB_THREAD_ID` when `threadId` is omitted.
- `backfill` seeds non-archived answered threads from the last N days (default 7) without overwriting threads already marked `done`.

## Settings

Configure via BB Settings → Plugins → Thread Review or `bb plugin config thread-review set <key> <value>`:

- `staleHours` (number, default `24`): hours before an unclosed read reply highlights as stale.
- `trackChildThreads` (boolean, default `false`): also track nested child threads.
- `showRowIcon` (boolean, default `true`): show the amber/red status glyph in the native sidebar row.
- `showRowMetadata` (boolean, default `true`): show status and answer age on the second metadata line under thread titles (requires `bb thread-list prefs set showRowMetadata true`).
