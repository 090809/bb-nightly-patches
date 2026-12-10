---
name: code-mode
description: Use bb_run_code for managed JavaScript with BB dynamic tools, read-only BB projects/threads/memory access (bb.*), and read-only workspace access, including parallel calls, filtering, aggregation, glob, grep, limits, and cancellation.
---

# Code Mode

Call `bb_run_code` with a strict `{ "code": string }` input. Source runs as an async function with top-level `await` and `return`. Return concise text or JSON-compatible data; only that return value becomes script output.

Prefer `bb_run_code` over repeated native file reads, searches, or `bb` CLI loops when a task needs 3+ file reads/searches, 2+ independent host calls, or reading/filtering multiple BB projects, threads, or memories. Even when a prompt lists `bb project`/`bb thread`/`bb memory` CLI commands for discovery or reading, prefer the read-only `bb.*` API inside `bb_run_code` to fetch, filter, and aggregate in parallel without `/tmp` files; keep writes (such as `bb memory add`/`update`) via CLI.

## Dynamic tools (`tools.*`)

Use `tools.name(args)` for discovered dynamic tools and `tools["name-with-dashes"](args)` when needed. Direct tool schemas are the primary discovery source. Managed instructions add discovered descriptions and input schemas after the first discovery pass. Host calls return promises. Use `Promise.all` for independent calls and `Promise.allSettled` when partial failure is acceptable. Treat dynamic results marked as errors as catchable JavaScript errors.

Dynamic results with JSON text content arrive as JSON values, so destructure them directly:

```js
const { servers } = await tools.mcp_list_servers({});
return servers.map((server) => ({
  id: server.id ?? null,
  connection: server.connection ?? null,
}));
```

## Read-only BB API (`bb.*`)

Use `bb.*` for fast, bounded, read-only BB inspection across projects, threads, and memories:

- `bb.context` — `{ threadId, projectId }` for the current thread (no `await` needed).
- `bb.projects.list({ includePersonal? })` — lists BB projects; `bb.projects.get(projectId)` reads one project.
- `bb.threads.list({ projectId?, archived?, includeHidden?, parentThreadId?, sourceThreadId?, hasParent?, sectionId?, limit?, offset?, threadIds?, updatedAfter? })` — lists threads (`updatedAfter` accepts epoch ms or an ISO date string).
- `bb.threads.get(threadId)` — reads thread metadata.
- `bb.threads.search(query | { query, limitPerGroup? })` — searches threads.
- `bb.threads.output(threadId)` — returns `{ threadId, output }` (last assistant text or `null`).
- `bb.threads.log(threadId, { limit?, includeWork?, beforeAnchorId?, beforeAnchorSeq? })` (or `{ threadId, ... }`) — returns `{ threadId, messages, work?, maxSeq, olderCursor }` with compact conversation messages (`role`, `text`, `createdAt`, `seq`, `turnId`). Default `limit` is 30 (max 100).
- `bb.threads.events(threadId, { limit?, afterSeq?, beforeSeq?, order?, types? })` (or `{ threadId, ... }`) — returns raw thread events (default `limit` 100, max 200).
- `bb.memory.catalog(opts?)` / `bb.memory.list({ scope?, projectId?, allProjects?, limit?, includeDetails? })` — lists memories (`scope`: `"all" | "project" | "global"`, default `"all"`; pass `allProjects: true` to inspect across all projects). Returns `{ scope, memories, total }` with summaries by default (`includeDetails: true` includes full `details`).
- `bb.memory.search(query, opts?)` (or `{ query, scope?, projectId?, allProjects?, limit?, includeDetails? }`) — searches memory names, tags, summaries, and details. Returns `{ query, scope, memories }`.
- `bb.memory.get(idOrName, opts?)` (or `{ idOrName | id | name, scope?, projectId?, allProjects? }`) — returns one complete memory record or `null`.

All `bb.memory.*` calls share a single cached read per `bb_run_code` run.

Inspect recent threads across all projects alongside existing memories in one call:

```js
const cutoff = Date.now() - 24 * 60 * 60 * 1000;
const [projects, recent, mems] = await Promise.all([
  bb.projects.list({ includePersonal: true }),
  bb.threads.list({ updatedAfter: cutoff }),
  bb.memory.catalog({ scope: "all", allProjects: true, limit: 500 }),
]);
const candidates = recent.filter((t) => t.id !== bb.context.threadId);
const outputs = await Promise.all(candidates.map((t) => bb.threads.output(t.id)));
return {
  projectCount: projects.length,
  memoryCount: mems.total,
  candidates: candidates.map((t, i) => ({
    id: t.id,
    projectId: t.projectId,
    title: t.title ?? t.titleFallback ?? null,
    outputPreview: outputs[i].output?.slice(0, 400) ?? null,
  })),
};
```

## Read-only workspace access (`workspace.*`)

Use workspace helpers for files:

- `workspace.list(path?)` returns immediate children `{ path, kind: "file" | "directory" }[]` in the root or given directory.
- `workspace.read(path)` returns UTF-8 text.
- `workspace.readMany(paths)` reads 1 to 100 paths with bounded concurrency and returns `{ path, content }[]`.
- `workspace.glob(pattern)` returns root-relative paths.
- `workspace.grep({ pattern, path, include })` returns match metadata (`{ matches, skipped, filesScanned, truncated }`) and skipped binary or oversized files. `pattern` is a JavaScript regular expression, `path` limits the directory, and `include` is a glob.

Read a set of workspace files in parallel, filter them, and return only matches with their evidence:

```js
const paths = await workspace.glob("src/**/*.ts");
const files = await workspace.readMany(paths);
return files.flatMap(({ path, content }) => {
  const evidence = content.split("\n").filter((line) => line.includes("TODO"));
  return evidence.length === 0 ? [] : [{ path, evidence }];
});
```

Return only matching entries and the evidence for them. Use `null` for an absent value instead of guessing.

## Boundaries and limits

Paths stay inside the current thread's workspace. Workspace and `bb.*` access are read-only and work across remote hosts. Do not attempt Node, direct filesystem, network, timer, or recursive `bb_run_code` access; those capabilities are absent or refused.

Prefer a bounded set of files and a small returned result. Default engine limits are 30s timeout, 6 concurrent host calls, 200 host calls, and 32 KiB / 8192 estimated tokens output. Workspace listings cap at 2000 files (excluding `node_modules`, `.git`, `dist`, `build`, `.turbo`, `.next`, `coverage`), text reads at 256 KiB per file and 1 MiB per run, and grep at 100 matches. When a listing or budget cap is reached during `grep`, it returns partial matches with `truncated: true`. Narrow the path or include glob when `truncated` is true. Output can also be truncated by the engine's byte or estimated-token budget.

Read returned error messages before retrying. They distinguish script, tool, timeout, cancellation, memory, configuration, and output failures. `console.log`, `info`, `warn`, `error`, and `debug` are captured up to 4000 characters and included only when the run fails. Cancellation aborts the current run and its host SDK calls.

For contributor contracts and verification commands, read the plugin's `README.md`.
