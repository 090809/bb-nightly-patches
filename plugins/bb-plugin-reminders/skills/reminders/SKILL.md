---
name: reminders
description: "Schedule, list, snooze, or cancel lightweight one-shot delayed push notifications or delayed thread wake-ups in BB without creating a full automation."
---

# Reminders

Use Reminders for lightweight one-shot delayed reminders — either notifying the human user via push notification, waking up and re-prompting a thread so the agent runs later, or both.

## Choosing the right `action` (CRITICAL)

- **`notify` (default)** — sends a push notification to the user ONLY (mobile, desktop, web). Clicking the notification opens the linked thread, **it NEVER wakes up the agent or posts a message into the thread**. Never promise that you (the agent) will check CI, launch a pipeline, or follow up later when scheduling an `action: "notify"` reminder.
- **`wake`** — wakes up and re-prompts the linked thread when due (sending `[bb reminder due:<id>]` + title/body with `mode: "steer-if-active"`), so the agent runs automatically to check CI, launch e2e, inspect progress, etc. Requires a linked thread (attaches the current thread by default).
- **`both`** — sends the push notification to the user AND wakes up/re-prompts the linked thread when due.

For recurring schedules (`--cron`) or spawning a brand-new thread/script, use `bb automation` instead.

## Prefer native agent tools

Use the registered tools directly when available (they work in every sandbox without needing loopback CLI access):

- `reminder_create` — schedule a one-shot reminder (`title`, optional `body`, either `in` like `"20m"`/`"1h30m"` or `at` like `"18:30"`/`"tomorrow 10:00"`/ISO-8601, optional `action`: `"notify"` | `"wake"` | `"both"`, attaches the current thread by default unless `attachCurrentThread: false`).
- `reminder_list` — list `pending`, `history`, or `all` reminders (optionally filtered by `threadId`).
- `reminder_snooze` — reschedule a pending, fired, or failed reminder (`id`, optional `in`/`at`; defaults to `defaultSnoozeMinutes`).
- `reminder_cancel` — cancel a pending reminder by `id`.

## CLI (`bb remind`)

```sh
bb remind add "Check production deploy" --in 20m [--body "..."] [--thread <id> | --no-thread] [--json]
bb remind add "Check CI and start e2e" --in 10m --wake [--body "Inspect build_fe:mr and trigger e2e"] [--json]
bb remind add "Check deploy" --in 15m --action both [--json]
bb remind add "Standup" --at "tomorrow 10:00" [--json]
bb remind list [--status pending|history|all] [--thread <id>] [--limit 50] [--json]
bb remind show <id> [--json]
bb remind snooze <id> [--in 15m | --at 18:30] [--json]
bb remind cancel <id> [--json]
bb remind fire <id> [--json]
bb remind delete <id> [--json]
```

## Notes

- Inside a BB thread, `bb remind add` attaches `ctx.threadId` automatically unless `--no-thread` is passed.
- If a reminder was due while BB was offline, it is delivered immediately on startup.
- For `action: "notify"`, if the linked thread was deleted before the reminder fired, delivery falls back to a standalone push notification rather than dropping the reminder.
- For `action: "wake"`, if the linked thread was deleted or archived, the reminder is marked `failed` with a clear error message.
- Transient push-notification delivery errors are retried automatically before failing.
- Settings (`bb plugin config reminders set ...`): `defaultSnoozeMinutes` (default `15`), `historyRetentionDays` (default `30`).
