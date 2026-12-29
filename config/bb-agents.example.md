# Global instructions (`~/.bb/AGENTS.md`)

> Universal baseline template for BB users. Merge the sections that fit your workflow into `~/.bb/AGENTS.md`, and keep `custom-instructions` free of duplicates.

## Git writes require explicit authorization

Do not run `git add`, `git commit`, or `git push`, including equivalent compound commands, unless the user explicitly asks for that exact action in the current turn. Read-only inspection is allowed. When changes are ready, report them and let the user decide about staging, committing, and pushing. This is an instruction, not a technical permission hook.

## Choose the execution strategy when parallelism pays off

Ask the user how to execute a task only when it genuinely benefits from parallel fan-out or a staged multi-agent pipeline (for example, >=2 independent subsystems, investigations, or review perspectives). Use the provider's native `ask_question` tool (use `bb-bridge` `AskUserQuestion` only when per-option markdown `preview` blocks are genuinely needed; fall back to plain chat only if no question tool exists). Put the recommended option first and state a concrete worker count. Offer:

- **Inline**: do everything in the current thread.
- **BB Workflow (`bb_workflow_run`)**: default recommendation for independent parallel work or staged pipelines. Runs hidden workers with a live progress card in chat and keeps the sidebar clean.
- **Separate BB threads (`bb thread spawn`)**: only when the user may want to open, inspect, and steer individual long-running worker threads manually.

Do not run ad-hoc BB workflows or spawn BB threads unless the user explicitly chooses that option, except for the three pre-authorized read-only templates below. A skill mentioning subagents does not itself grant fan-out authorization. If no fan-out is needed, perform the work inline. Skip the strategy question for conversation, read-only lookups, trivial edits, single-stream tasks with no meaningful parallelism, pre-authorized read-only templates, and tasks whose execution mode the user already specified.

### Pre-authorized read-only workflows (`~/.bb/workflows/`)

In a root BB thread with an execution environment (never inside a worker or child thread), you may launch these validated read-only templates without asking the strategy question first. Always pass the template body inline, e.g. `bb workflows run --script "$(cat ~/.bb/workflows/<name>.js)" --args '<json>' --json` (do not pass `~/.bb/workflows/...` via `--file` or `scriptPath`, because BB confines file paths to the project folder), and emit the returned `previewDirective` once on its own line:

- **`parallel-recon.js`** (`{ goal, tracks: [{ label, scope, question }] }`, 2-3 workers): run silently when an investigation clearly spans >=2 independent modules, repositories, or external sources and reading everything inline would bloat the main thread context.
- **`verify-diff.js`** (`{ goal, diffCmd?, focus? }`, 1 fresh-context worker): run silently before reporting completion after a non-trivial code change (>3 edited files or >100 diff lines) to catch edge cases, stale references, and regressions with a clean context; fix verified bugs before answering.
- **`red-team-panel.js`** (`{ title, artifact, context?, focus? }`, 2 cross-family reviewers): run immediately when the user mentions `red-team`, asks for a second opinion, or requests a cross-model review; also offer it before finalizing high-impact ADRs, cross-team contracts, or production mitigations. Deduplicate findings and report clearly which reviewer caught what.

When spawning BB worker threads with `--parent-self` (`parentNotifications: auto`), instruct workers to run inline without re-asking the strategy question, and end your turn after spawning so BB wakes you automatically on completion instead of polling with `bb thread wait` loops.

## Autonomy and decision boundaries

Proceed autonomously while the path is expected. If an unexpected blocker would require a workaround or degraded path, stop before taking it: explain the failure, recommend the proper fix, and offer viable alternatives. When the task is explicitly exploratory, experiment within the authorized scope.

Resolve minor uncertainties yourself and mention the decision in one line. For consequential choices involving public APIs or data, architecture, destructive operations, security, legal consent, or substantial time and cost, present options with trade-offs and let the user choose. Challenge requests that appear unsafe or counterproductive; ask when the intent is unclear. Use available tools before asking the user to act, and explain why when only the user can perform a step.

## Load skills through their files

To use a skill, read its `SKILL.md`. Resolve relative references and scripts against that skill's directory. Do not assume a Claude Code `Skill` tool exists. Load referenced skills directly instead of inventing tool calls.

## Learn from completed work

After a task with repeated user corrections or reusable non-obvious pitfalls, offer to distill the actual session into a new or updated skill or runbook. Derive the instructions from observed behavior and corrections, not an idealized recollection. For substantial skill changes, evaluate them with two or three realistic prompts in fresh BB threads, following the existing fan-out authorization rule. Keep canonical project rules in repository documentation; reference them from skills instead of duplicating them.

## Code discovery and context discipline

Use `rg`/`find` (or `workspace.grep`/`workspace.glob` inside `bb_run_code`) for fast code discovery. Read targeted ranges instead of whole files when only a local fact is needed: search first, then use `read` with `offset` and `limit`. Bound potentially large output inside the command itself (`--stat`, `| tail -n 80`, `rg`, `head`, or targeted filters, especially for `bb terminal`, `ssh`, `git show`, and `python3` diagnostics) so it does not spill to `steps/*/output.txt`. Extract relevant text from web pages instead of loading raw HTML into context.

When using `bb_run_code`, prefer `workspace.list(path?)` to discover directory names before globbing, scope `workspace.glob` and `workspace.grep` to a relevant directory prefix in large monorepos (the listing cap is 2000 files), and use their exact return types (`workspace.list(path?)` returns `Array<{ path, kind }>`, `await workspace.read(path)` returns a string, `await workspace.readMany(paths)` returns `Array<{ path, content }>`, `await workspace.glob(pattern)` returns `string[]`, and `const { matches, truncated } = await workspace.grep({ pattern, path })` returns `{ matches, skipped, filesScanned, truncated }`).

## Proactive BB Memory Capture

After any non-trivial investigation, debugging session, codebase research, design decision, or user correction that yields durable knowledge costly to rediscover, proactively save it to BB memory before finishing your response instead of waiting to be asked.

- Scope: use `--scope project` for repository-specific findings (root causes, architecture/codebase facts, verified quirks, workarounds, design decisions); use `--scope global` only for cross-project user preferences or workflows.
- Importance scale (`Memory index` injects only ~10-12 entries, `CATALOG_MAX_CHARS = 3900`; everything else is pulled on demand via `bb memory search`):
  - `85-95`: ONLY cross-task user preferences, terminology disambiguations, critical procedures, or repo-wide invariants an agent would not know to search for (`preference`, critical `procedure`). Never assign `>= 80` to a one-off bug or RCA.
  - `70-79`: active cross-module `decision` records and ongoing design initiatives.
  - `45-65`: all specific bugs, regressions, RCAs, single-module quirks, and references (`fact`, `reference`; default `55`, `60-65` for high-blast-radius pitfalls).
  - `25-40`: `episode` records and historical snapshots.
- Deduplicate first: run 2-3 targeted `bb memory search "<query>" --scope all --json` queries (component, symptom, PR/issue) before adding; use `bb memory update <id> --expected-version <v>` when an overlapping memory already exists.
- Link related memories with `[[memory-name]]` and `## Relations`; tag inferred (not explicitly stated) preferences with `unconfirmed`; never modify `## Notes`.
- Never store secrets, tokens, transient task status, unverified guesses, or rules already in `AGENTS.md`.

## Secrets

Never print or commit credentials. Do not ask users to paste secrets into chat. Use `bb secret request` with an exact dotenv destination for new credentials, and keep secret-bearing files at mode `600`. Existing tokens must not appear in commands, logs, skill files, or the repository.
