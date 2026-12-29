# bb-plugin-btw

Standalone BB plugin that brings Claude Code's `/btw` experience to **all BB providers** (Claude Code, Codex, Google Antigravity, Kimi Code, Pi, ACP) — specifically designed to inspect **live, in-progress turns** without interrupting the agent or polluting the main thread's context.

## Features

- **Live in-progress visibility**: unlike Side chat or thread forks (which roll back to the last completed turn checkpoint), BTW reads live timeline rows, in-flight command stdout/stderr tails, active tool calls, streaming deltas, pending approvals/questions, running background tasks, and active child threads.
- **Zero extra API keys**: answers through a hidden BB worker thread using your already-authenticated BB providers (configurable in Settings → Installed plugins → BTW, or defaulting to the inspected thread's provider).
- **Side panel tab**: always one click away in the right panel (**BTW** tab), with an instant live status bar, one-click status presets, copy/re-ask controls, and persistent per-thread `/btw` history.
- **Composer integration**:
  - Press `Cmd+Shift+B` / `Ctrl+Shift+B` to toggle the BTW panel (or immediately submit a `/btw <question>` typed in the composer without touching the main thread).
  - Use the Send menu → **Ask /btw** or `+` menu → **Ask /btw…**.
- **CLI**: `bb btw ask`, `bb btw status`, `bb btw history`, `bb btw clear`.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm test
bb plugin build
bb plugin install .
```
