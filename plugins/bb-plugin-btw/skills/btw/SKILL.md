---
name: btw
description: Ask ephemeral /btw side questions about a BB thread's live in-progress state without interrupting the running turn or polluting its context.
---

# BTW (`bb btw`)

Inspect what a running or idle BB thread is doing right now without steering it, interrupting its active turn, or adding messages to its conversation context. Unlike thread forks or Side chat (which fork from the last completed checkpoint), BTW reads live timeline rows, streaming events, active commands/tools, pending approvals, background tasks, and child threads.

## CLI commands

- `bb btw ask [question] [--thread <id>] [--provider <id>] [--model <id>] [--fresh] [--json]`
  Ask a side question against the target thread's live snapshot. Omitting `question` summarizes current live progress, active operations, files changed, and any blockers or errors.
- `bb btw status [--thread <id>] [--json]`
  Print an instant live activity summary (status, elapsed turn time, running tools/commands, pending approvals, background tasks, active child threads) with no LLM call.
- `bb btw history [--thread <id>] [--limit <n>] [--json]`
  Show saved `/btw` questions and answers for the thread (up to 50).
- `bb btw clear [--thread <id>] [--json]`
  Clear `/btw` history and stop any warm hidden worker thread for that thread.

If `--thread` is omitted, `bb btw` uses the current thread context (`ctx.threadId`).

## UI shortcuts

- Open the **BTW** tab in any thread's right side panel.
- Press `Cmd+Shift+B` / `Ctrl+Shift+B` to toggle the BTW tab (or immediately send a `/btw ...` draft from the composer without touching the main thread).
- Use the composer's Send menu -> **Ask /btw** or `+` menu -> **Ask /btw…**.

## Settings

Configure via **Settings -> Installed plugins -> BTW** or `bb plugin config btw set <key> <value>`:

- `providerId` (string, default `""`): override BB provider ID; blank uses the inspected thread's provider.
- `model` (string, default `""`): override model ID; blank uses the provider default (or the source thread's model when staying on the same provider).
- `reasoningLevel` (`"" | "low" | "medium" | "high"`, default `"low"`).
- `keepWarmSession` (boolean, default `true`): reuse a hidden `/btw` worker per source thread for faster follow-ups; idle workers are archived and stopped automatically after 15 minutes.
- `timeoutSeconds` (integer `10..300`, default `60`).
