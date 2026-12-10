# bb-plugin-code-mode

Code Mode is a headless BB plugin that registers `bb_run_code` for every agent provider. It runs managed JavaScript in QuickJS and exposes BB's dynamic tools plus a confined, read-only workspace. The package also exports the provider-independent engine for focused tests and other integrations.

The current package targets BB builds that provide `ctx.experimental_dynamicTools`. The pinned public SDK does not declare that API yet. `src/dynamic-tools.ts` isolates the runtime boundary, validates descriptors and results, and returns an upgrade error when the API is absent. BB core is not modified by this package.

## Registered agent tool

`bb_run_code` accepts exactly one field:

```json
{
  "code": "const paths = await workspace.glob(\"src/**/*.ts\"); return paths;"
}
```

The source runs inside an async function with top-level `await` and `return`. Registration includes managed usage instructions and concise timeline labels. Managed instructions prefer `bb_run_code` when direct work would need at least three file reads/searches or two independent host calls. One simple call or edit stays direct. `bb.agents.configure` selects `bb_run_code` and the `code-mode` skill without a provider allowlist.

Dynamic tools are available as `tools.name(args)` or `tools["name-with-dashes"](args)`. Each call goes through `ctx.experimental_dynamicTools.call({ name, arguments })`. Successful agent-tool results keep their original string or content shape, except JSON text content, which the runtime normalizes to a JSON value. Structured results can be destructured directly, for example `const { servers } = await tools.mcp_list_servers({});`. Results marked `isError` become catchable guest errors. Recursive `bb_run_code` discovery and calls are refused.

The plugin lists and validates dynamic tools at the start of every run. It caches the descriptors by thread and adds their names, descriptions, and JSON input schemas to managed instructions on later configuration passes. This reuses discovery already needed for execution instead of adding a discovery-only model call. Descriptor instructions are capped at 6000 characters and include an explicit truncation notice. Direct tool schemas remain the primary discovery source.

## Read-only BB API (`bb.*`)

Scripts also receive a read-only `bb` namespace backed by `bb.sdk` and the built-in `memory` plugin's `listMemories` RPC (cached once per `bb_run_code` call):

- `bb.context`: `{ threadId, projectId }` for the current thread.
- `bb.projects.list({ includePersonal? })`, `bb.projects.get(projectId)`.
- `bb.threads.list({ projectId?, archived?, includeHidden?, parentThreadId?, sourceThreadId?, hasParent?, sectionId?, limit?, offset?, threadIds?, updatedAfter? })`, `bb.threads.get(threadId)`, `bb.threads.search(query | { query, limitPerGroup? })`, `bb.threads.output(threadId)`, `bb.threads.log(threadId, { limit?, includeWork?, beforeAnchorId?, beforeAnchorSeq? })`, `bb.threads.events(threadId, { limit?, afterSeq?, beforeSeq?, order?, types? })`.
- `bb.memory.catalog(opts?)` / `bb.memory.list({ scope?, projectId?, allProjects?, limit?, includeDetails? })`, `bb.memory.search(query, opts?)`, `bb.memory.get(idOrName, opts?)`.

Writes (such as `bb memory add`/`update`) remain outside `bb_run_code`.

## Workspace access

Scripts can use:

- `workspace.list(path?)` to return immediate children `{ path, kind }[]`;
- `workspace.read(path)` to return UTF-8 text;
- `workspace.readMany(paths)` to read 1 to 100 files with bounded concurrency and return `{ path, content }[]`;
- `workspace.glob(pattern)` to return root-relative file paths;
- `workspace.grep({ pattern, path, include })` to search with a JavaScript regular expression.

Paths may be relative to the workspace or absolute paths inside it. SDK host-path helpers handle POSIX and Windows paths without using the server's path flavor. Every `bb_run_code` call resolves fresh context through `threads.get` and `environments.get`, checks project ownership, and passes the environment's `hostId` to `bb.sdk.files`. Reads also pass `rootPath` for host-side confinement.

Workspace limits per run:

| Resource | Limit |
| --- | ---: |
| Listed files | 2000 |
| Text per file | 256 KiB |
| Combined text reads | 1 MiB |
| Glob or grep pattern | 512 characters |
| Grep matches | 100 |
| Returned grep line | 2000 characters |

Glob and grep use `files.listPaths` and Minimatch against root-relative paths. A glob lists only its literal directory prefix before the first wildcard, so `src/**/*.ts` scans `src` rather than the workspace root. Patterns without a static directory, such as `*.md` and `**/*.md`, scan the root. Computed prefixes pass through the same workspace confinement checks as reads. Listings that hit the file cap fail with a request to narrow the query. Direct reads reject binary, oversized, escaping, and over-budget content with the path and reason. Grep reports binary and oversized files in `skipped`; other failures stop the run.

Grep returns `matches`, `skipped`, `filesScanned`, and `truncated`. Each match contains `path`, `lineNumber`, `column`, `line`, and `lineTruncated`. All SDK operations receive the run's abort signal.

## Engine API

```ts
import { executeCode } from "bb-plugin-code-mode";

const result = await executeCode({
  code: `
    const values = await Promise.all([
      tools.double({ value: 2 }),
      tools.double({ value: 3 }),
    ]);
    return values;
  `,
  tools: {
    double: async (args, { signal }) => {
      signal.throwIfAborted();
      const input = args as { value: number };
      return input.value * 2;
    },
  },
  limits: {
    timeoutMs: 2_000,
    maxConcurrentToolCalls: 4,
  },
});
```

A returned string is used directly. Other return values are JSON serialized, and an absent or `undefined` return produces an empty string. QuickJS exceptions are not implicit output. Guest `console.log`, `info`, `warn`, `error`, and `debug` calls are captured up to 4000 characters and included only when the run fails. The registered tool adds a short notice when output was truncated.

`CodeExecutionResult` contains `output`, `outputBytes`, `outputTokenEstimate`, `outputTruncated`, and `toolCalls`. The token estimate is `ceil(outputBytes / 4)`, not a provider-specific tokenizer.

Engine limits:

| Limit | Default |
| --- | ---: |
| `timeoutMs` | 30000 |
| `memoryLimitBytes` | 67108864 |
| `maxOutputBytes` | 32768 |
| `maxOutputTokens` | 8192 |
| `maxConcurrentToolCalls` | 6 |
| `maxToolCalls` | 200 |

Each call creates a fresh QuickJS runtime and context. The guest has JavaScript built-ins, `console`, `tools`, `bb`, and `workspace` only. It has no Node APIs, direct filesystem, network, `fetch`, or timers. Host adapters must honor cancellation where possible. The engine stops waiting on cancellation, but cannot undo adapter work that has already started.

`CodeModeError` has a stable `code`: `invalid_configuration`, `invalid_output`, `script`, `tool`, `timeout`, `cancelled`, or `memory_limit`. Unhandled tool failures also set `toolName`. The registered agent tool converts errors to agent-compatible `isError` content.

## Development

Use Node 22. The fake-host harness uses its optional `better-sqlite3` peer, so the package declares the test-only native dependency and allows its build through pnpm.

```sh
pnpm install
pnpm test
pnpm run build
pnpm run build:plugin
```

`pnpm test` includes engine tests, fake-host registration and workspace tests, and the public-SDK scan. `build` typechecks source and tests. `build:plugin` runs `bb plugin build` without installing or reloading the plugin.

A patched-BB live test still needs to verify the real `experimental_dynamicTools` contract, provider tool forwarding, remote-host file reads, managed-instruction refresh, and cancellation through an actual agent turn.
