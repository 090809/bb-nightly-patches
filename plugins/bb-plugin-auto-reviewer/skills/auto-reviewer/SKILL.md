---
name: auto-reviewer
description: "Configure, test, and inspect the Universal Auto Reviewer plugin that evaluates agent approvals across all BB providers (Claude Code, Codex, ACP, Pi)."
---

# Universal Auto Reviewer

Use `bb auto-review` to configure the universal two-stage approval reviewer (deterministic safety rules + selectable LLM judge model from any available BB provider), modeled after Claude Code CLI Auto Mode.

## Commands

- `bb auto-review status [--json]` — Show enabled state, escalation style, steer feedback toggle, strict git writes toggle, configured and resolved judge provider/model, and timeout.
- `bb auto-review models [--provider <id>] [--json]` — List available BB providers and models usable as the judge.
- `bb auto-review config [--enable | --disable] [--escalation-style claude-code|card] [--steer-feedback true|false] [--provider <id>] [--model <id>] [--reasoning none|low|medium|high] [--timeout-ms <ms>] [--strict-git-writes true|false] [--apply-to-accept-edits true|false] [--custom-rules <text>] [--json]` — Update reviewer configuration.
- `bb auto-review log [--limit <n>] [--clear] [--json]` — View or clear recent auto-approval decisions.
- `bb auto-review test --command <cmd> [--cwd <path>] [--goal <text>] [--json]` — Dry-run a command through deterministic rules and the configured LLM judge.

## Claude Code CLI-style Behavior (`escalationStyle: "claude-code"`, default)

- **Autonomous deny (`deny`)**: Clearly harmful, off-task, or unnecessary risky actions are denied directly with an explanation so the agent adjusts without interrupting the user.
- **Suggest user bypass (`deny_suggest_bypass`)**: Potentially legitimate actions crossing a safety boundary (git writes, destructive commands, external mutations, sensitive/outside-workspace writes) without explicit user confirmation are blocked with clear instructions telling the model to explain *what* it wants to run, *why* it is needed, and *why* the reviewer blocked it, and ask the user to explicitly confirm a one-time bypass.
- **User bypass honor**: When the user explicitly confirms the action in the latest chat turn, the reviewer inspects recent conversation context and allows the retry (`allow_once`).
- **Universal feedback delivery**: Claude Code and Pi receive the denial reason natively inside `tool_result`; Codex and ACP agents also receive it via `steer-if-active` when `sendSteerFeedbackOnDeny` is enabled.
- **Safety invariants**: `plan` and `permission_grant` always show native BB cards; `extraDenyPatterns` are unconditional hard denies; LLM timeout/error fails safe to `ask_user`; judge threads are read-only and cannot invoke tools.
