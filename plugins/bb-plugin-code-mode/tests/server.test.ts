import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import {
  createDynamicToolBridge,
  type DynamicToolDescriptor,
} from "../src/dynamic-tools.js";

const ROOT = "/remote/worktree";
const THREAD_ID = "thread-test";
const PROJECT_ID = "project-test";
const ENVIRONMENT_ID = "env-test";
const HOST_ID = "host-remote";
const encoder = new TextEncoder();

type VirtualFile = {
  readonly content: string;
  readonly contentEncoding?: "base64" | "utf8";
};
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;

function environment(projectId = PROJECT_ID): Environment {
  return {
    id: ENVIRONMENT_ID,
    projectId,
    hostId: HOST_ID,
    path: ROOT,
    name: "Remote test",
    createdAt: 1,
    updatedAt: 1,
    baseBranch: null,
    branchName: null,
    defaultBranch: null,
    environmentProviderId: null,
    environmentProviderInstanceKey: null,
    environmentProviderSelection: null,
    hostLifecycle: "active",
    isGitRepo: true,
    isWorktree: true,
    lifecycle: { phase: "active", retireAt: null, teardown: null },
    managed: true,
    mergeBaseBranch: null,
    status: "ready",
    workspaceProvisionType: "managed-worktree",
  };
}

function descriptor(name: string): DynamicToolDescriptor {
  return {
    name,
    description: `Description for ${name}`,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };
}

function resultText(result: Awaited<ReturnType<FakePluginHost["harness"]["behavior"]["callAgentTool"]>>): string {
  if (typeof result === "string") return result;
  return result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

interface LoadOptions {
  readonly descriptors?: readonly DynamicToolDescriptor[];
  readonly files?: Record<string, string | VirtualFile>;
  readonly dynamicCall?: (name: string, args: unknown) => unknown | Promise<unknown>;
  readonly threadProjectId?: string;
  readonly environmentProjectId?: string;
  readonly sdkOverrides?: {
    readonly projects?: Partial<BbPluginApi["sdk"]["projects"]>;
    readonly threads?: Partial<BbPluginApi["sdk"]["threads"]>;
    readonly plugins?: Partial<BbPluginApi["sdk"]["plugins"]>;
  };
}

const liveHosts: FakePluginHost[] = [];

async function loadPlugin(options: LoadOptions = {}) {
  const descriptors = options.descriptors ?? [];
  const files = options.files ?? {};
  const dynamicList = vi.fn(async (): Promise<unknown> => descriptors);
  const dynamicCall = vi.fn(async (call: { name: string; arguments: unknown }) => {
    return options.dynamicCall?.(call.name, call.arguments) ?? "unused";
  });
  const read = vi.fn(async (args: Parameters<BbPluginApi["sdk"]["files"]["read"]>[0]) => {
    const relative = args.path.startsWith(`${ROOT}/`) ? args.path.slice(ROOT.length + 1) : args.path;
    const value = files[relative];
    if (value === undefined) throw new Error(`ENOENT: ${args.path}`);
    const file = typeof value === "string" ? { content: value, contentEncoding: "utf8" as const } : value;
    return {
      path: args.path,
      content: file.content,
      contentEncoding: file.contentEncoding ?? "utf8",
      mimeType: "text/plain",
      sizeBytes: encoder.encode(file.content).length,
      modifiedAtMs: 1,
      sha256: `sha-${relative}`,
    };
  });
  const listPaths = vi.fn(async (args: Parameters<BbPluginApi["sdk"]["files"]["listPaths"]>[0]) => {
    const directory = args.path === ROOT ? "" : `${args.path.slice(ROOT.length + 1)}/`;
    const paths = Object.keys(files)
      .filter((path) => path.startsWith(directory))
      .map((path) => path.slice(directory.length))
      .map((path) => ({
        kind: "file" as const,
        name: path.split("/").at(-1) ?? path,
        path,
        positions: [],
        score: 0,
      }));
    const limit = args.limit ?? 500;
    return { paths: paths.slice(0, limit), truncated: paths.length > limit };
  });
  const host = createFakePluginHost({
    pluginId: "code-mode",
    agentSkillIds: ["code-mode"],
    sdk: {
      projects: options.sdkOverrides?.projects,
      threads: {
        get: async () => makeThreadResponse({
          id: THREAD_ID,
          projectId: options.threadProjectId ?? PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
        }),
        ...options.sdkOverrides?.threads,
      },
      environments: {
        get: async () => environment(options.environmentProjectId ?? PROJECT_ID),
      },
      files: { read, listPaths },
      plugins: options.sdkOverrides?.plugins,
    },
  });
  liveHosts.push(host);
  await plugin(host.bb);

  const run = (code: string, options: { signal?: AbortSignal; dynamic?: boolean } = {}) => {
    const context = {
      threadId: THREAD_ID,
      projectId: PROJECT_ID,
      signal: options.signal ?? new AbortController().signal,
      ...(options.dynamic === false ? {} : {
        experimental_dynamicTools: { list: dynamicList, call: dynamicCall },
      }),
    };
    const registration = host.harness.inspection.registrations.agentTools.find((tool) => tool.name === "bb_run_code");
    if (!registration) throw new Error("bb_run_code is not registered");
    return registration.execute({ code }, context);
  };
  return { ...host, read, listPaths, dynamicList, dynamicCall, run };
}

afterEach(async () => {
  await Promise.all(liveHosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

describe("bb_run_code registration", () => {
  it("registers strict input, managed instructions, presentation, and selection for every provider", async () => {
    const { harness } = await loadPlugin();
    const registration = harness.inspection.registrations.agentTools.find((tool) => tool.name === "bb_run_code");
    expect(registration).toMatchObject({
      description: expect.stringContaining("QuickJS"),
      presentation: {
        label: { pending: "Running Code Mode", completed: "Ran Code Mode" },
      },
    });
    expect(registration?.instructions).toContain("Promise.allSettled");
    expect(registration?.instructions).toContain("recursive bb_run_code");
    expect(registration?.instructions).toContain("Canonical example:");
    expect(registration?.instructions).toContain("workspace.readMany(paths)");
    expect(registration?.instructions).toContain("bb.projects.list");
    expect(registration?.instructions).toContain("bb.threads.list");
    expect(registration?.instructions).toContain("bb.memory.catalog");
    expect((registration?.instructions ?? "").length).toBeLessThanOrEqual(4096);

    for (const provider of ["claude", "codex", "pi"]) {
      const resolved = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ provider: { id: provider } }),
      );
      expect(resolved.tools.map((tool) => tool.name)).toEqual(["bb_run_code"]);
      expect(resolved.skills).toEqual(["code-mode"]);
    }

    await expect(harness.behavior.callAgentTool("bb_run_code", {
      code: "return 1",
      unexpected: true,
    })).rejects.toThrow(/unrecognized|unexpected/i);
  });

  it("reads multiple files through the remote workspace and filters them", async () => {
    const { run, read } = await loadPlugin({
      files: {
        "src/keep.ts": "export const KEEP = true;",
        "src/drop.ts": "export const KEEP = false;",
        "src/nested/also.ts": "export const KEEP = true;",
        "README.md": "KEEP",
      },
    });
    const result = await run(`
      const paths = await workspace.glob("src/**/*.ts");
      const files = await Promise.all(paths.map(async (path) => ({
        path,
        content: await workspace.read(path),
      })));
      return files.filter((file) => file.content.includes("true")).map((file) => file.path);
    `);

    expect(JSON.parse(resultText(result))).toEqual(["src/keep.ts", "src/nested/also.ts"]);
    expect(read).toHaveBeenCalledTimes(3);
    for (const call of read.mock.calls) {
      expect(call[0]).toMatchObject({ hostId: HOST_ID, rootPath: ROOT });
      expect(call[0].signal).toBeDefined();
    }
  });

  it("uses the workspace readMany adapter without guest boilerplate", async () => {
    const { run, read } = await loadPlugin({
      files: {
        "src/keep.ts": "export const KEEP = true;",
        "src/drop.ts": "export const KEEP = false;",
      },
    });
    const result = await run(`
      const documents = await workspace.readMany(["src/keep.ts", "src/drop.ts"]);
      return documents.filter((document) => document.content.includes("true"));
    `);
    expect(JSON.parse(resultText(result))).toEqual([
      { path: "src/keep.ts", content: "export const KEEP = true;" },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("lists only a glob's literal directory and returns root-relative matches above the root cap", async () => {
    const rootFiles = Object.fromEntries(
      Array.from({ length: 501 }, (_, index) => [`root-${index}.txt`, "root"]),
    );
    const { run, listPaths } = await loadPlugin({
      files: {
        ...rootFiles,
        "src/keep.ts": "keep",
        "src/nested/also.ts": "also",
        "src/drop.md": "drop",
      },
    });
    const result = await run(`return await workspace.glob("src/**/*.ts");`);

    expect(result).not.toMatchObject({ isError: true });
    expect(JSON.parse(resultText(result))).toEqual(["src/keep.ts", "src/nested/also.ts"]);
    expect(listPaths).toHaveBeenCalledOnce();
    expect(listPaths.mock.calls[0]?.[0].path).toBe(`${ROOT}/src`);
    expect(listPaths.mock.calls[0]?.[0].path).not.toBe(ROOT);
  });

  it("handles root, static-directory, and recursive glob patterns", async () => {
    const { run, listPaths } = await loadPlugin({
      files: {
        "src/a.ts": "a",
        "src/nested/b.ts": "b",
        "src/note.md": "note",
        "nodes/a.md": "a",
        "nodes/b.txt": "b",
        "nodes/nested/deep.md": "deep",
        "root.md": "root",
      },
    });
    const cases = [
      { pattern: "src/**/*.ts", directory: `${ROOT}/src`, expected: ["src/a.ts", "src/nested/b.ts"] },
      { pattern: "nodes/*.md", directory: `${ROOT}/nodes`, expected: ["nodes/a.md"] },
      { pattern: "*.md", directory: ROOT, expected: ["root.md"] },
      {
        pattern: "**/*.md",
        directory: ROOT,
        expected: ["nodes/a.md", "nodes/nested/deep.md", "root.md", "src/note.md"],
      },
    ];
    for (const testCase of cases) {
      const result = await run(`return await workspace.glob(${JSON.stringify(testCase.pattern)});`);
      expect(JSON.parse(resultText(result))).toEqual(testCase.expected);
      expect(listPaths.mock.calls.at(-1)?.[0].path).toBe(testCase.directory);
    }
  });

  it("supports bounded glob and grep with binary exclusion and match metadata", async () => {
    const { harness, run, listPaths } = await loadPlugin({
      files: {
        "src/a.ts": "nothing\nTODO: first",
        "src/b.ts": "FIXME: second",
        "src/image.ts": { content: "AA==", contentEncoding: "base64" },
        "docs/c.md": "TODO: outside",
      },
    });
    const result = await run(`
      return await workspace.grep({
        pattern: "TODO|FIXME",
        path: "src",
        include: "src/**/*.ts",
      });
    `);
    const output = JSON.parse(resultText(result));
    expect(output.matches).toEqual([
      { path: "src/a.ts", lineNumber: 2, column: 1, line: "TODO: first", lineTruncated: false },
      { path: "src/b.ts", lineNumber: 1, column: 1, line: "FIXME: second", lineTruncated: false },
    ]);
    expect(output.skipped).toEqual([
      { path: "src/image.ts", reason: "Workspace file src/image.ts is binary and was excluded." },
    ]);
    expect(listPaths.mock.calls[0]?.[0]).toMatchObject({
      hostId: HOST_ID,
      path: `${ROOT}/src`,
      limit: 2000,
      includeFiles: true,
      includeDirectories: false,
    });

    const listed = await run(`return await workspace.list();`);
    expect(JSON.parse(resultText(listed))).toEqual([
      { path: "docs", kind: "directory" },
      { path: "src", kind: "directory" },
    ]);

    const pkgGlob = await run(`return await workspace.glob("src/*/a.ts");`);
    expect(pkgGlob).not.toMatchObject({ isError: true });
    expect(listPaths.mock.calls[2]?.[0]).toMatchObject({
      path: `${ROOT}/src`,
      query: "a.ts",
    });

    const binary = await run(`return await workspace.grep({ pattern: "AA", path: "src" });`);
    expect(JSON.parse(resultText(binary)).skipped).toEqual([
      { path: "src/image.ts", reason: "Workspace file src/image.ts is binary and was excluded." },
    ]);
    expect(harness.inspection.sdk.callsTo("threads.get")).toHaveLength(4);
    expect(harness.inspection.sdk.callsTo("environments.get")).toHaveLength(4);
  });

  it("rejects path escapes before reading and rejects oversized content", async () => {
    const { run, read, listPaths } = await loadPlugin({
      files: { "big.ts": "x".repeat(256 * 1024 + 1) },
    });
    const escape = await run(`return await workspace.read("../outside.txt");`);
    expect(escape).toMatchObject({ isError: true });
    expect(resultText(escape)).toContain("Workspace path escapes");
    expect(read).not.toHaveBeenCalled();

    const oversized = await run(`return await workspace.read("big.ts");`);
    expect(oversized).toMatchObject({ isError: true });
    expect(resultText(oversized)).toContain("per-file limit is 262144");

    const globEscape = await run(`return await workspace.glob("../outside/**/*.ts");`);
    expect(globEscape).toMatchObject({ isError: true });
    expect(resultText(globEscape)).toContain("Workspace path escapes");
    expect(listPaths).not.toHaveBeenCalled();
  });

  it("bounds aggregate workspace reads and grep matches", async () => {
    const largeFiles = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [`large-${index}.txt`, "x".repeat(200 * 1024)]),
    );
    const large = await loadPlugin({ files: largeFiles });
    const total = await large.run(`
      const contents = [];
      for (let index = 0; index < 6; index += 1) {
        contents.push(await workspace.read("large-" + index + ".txt"));
      }
      return contents.length;
    `);
    expect(total).toMatchObject({ isError: true });
    expect(resultText(total)).toContain("1048576-byte total budget");

    const grep = await loadPlugin({
      files: { "matches.txt": Array.from({ length: 105 }, () => "TODO").join("\n") },
    });
    const limited = await grep.run(`return await workspace.grep({ pattern: "TODO" });`);
    const output = JSON.parse(resultText(limited));
    expect(output.matches).toHaveLength(100);
    expect(output.truncated).toBe(true);
  });

  it("rejects a tool context whose project does not own the thread workspace", async () => {
    const { run, read } = await loadPlugin({
      threadProjectId: "project-other",
      files: { "a.ts": "content" },
    });
    const result = await run(`return await workspace.read("a.ts");`);
    expect(result).toMatchObject({ isError: true });
    expect(resultText(result)).toContain("does not match the thread's project");
    expect(read).not.toHaveBeenCalled();
  });

  it("calls nested dynamic tools and adds validated discovery metadata to instructions", async () => {
    const descriptors = [descriptor("lookup-doc"), descriptor("bb_run_code")];
    const { harness, run, dynamicCall } = await loadPlugin({
      descriptors,
      dynamicCall: async (_name, args) => ({
        content: [{ type: "text", text: JSON.stringify(args) }],
      }),
    });
    const result = await run(`
      const nested = await tools["lookup-doc"]({ query: "sandbox" });
      return { nested, recursion: typeof tools.bb_run_code };
    `);
    expect(JSON.parse(resultText(result))).toEqual({
      nested: { query: "sandbox" },
      recursion: "undefined",
    });
    expect(dynamicCall).toHaveBeenCalledWith({ name: "lookup-doc", arguments: { query: "sandbox" } });

    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: THREAD_ID } }),
    );
    expect(resolved.instructions).toContain("lookup-doc");
    expect(resolved.instructions).toContain('"query"');
    expect(resolved.instructions).not.toContain("- bb_run_code:");
  });

  it("turns dynamic tool failures into actionable catchable errors", async () => {
    const { run } = await loadPlugin({
      descriptors: [descriptor("explode"), descriptor("malformed")],
      dynamicCall: async (name) => name === "malformed"
        ? { content: [{ type: "text", text: 7 }] }
        : {
            content: [{ type: "text", text: "permission denied" }],
            isError: true,
          },
    });
    const result = await run(`return await tools.explode({ query: "x" });`);
    expect(result).toMatchObject({ isError: true });
    expect(resultText(result)).toContain('Tool "explode" failed');
    expect(resultText(result)).toContain("permission denied");

    const malformed = await run(`return await tools.malformed({ query: "x" });`);
    expect(malformed).toMatchObject({ isError: true });
    expect(resultText(malformed)).toContain('Dynamic tool "malformed" returned an invalid result');
  });

  it("rejects recursive calls at the dynamic adapter boundary", async () => {
    const call = vi.fn();
    const context = {
      threadId: THREAD_ID,
      projectId: PROJECT_ID,
      signal: new AbortController().signal,
      experimental_dynamicTools: {
        list: async () => [],
        call,
      },
    };
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("bb_run_code", { code: "return 1" })).rejects.toThrow(
      "Recursive bb_run_code calls are not allowed",
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("cancels execution while a nested dynamic tool is pending", async () => {
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { run } = await loadPlugin({
      descriptors: [descriptor("slow")],
      dynamicCall: async () => {
        markStarted();
        return new Promise(() => {});
      },
    });
    const controller = new AbortController();
    const pending = run(`return await tools.slow({ query: "wait" });`, { signal: controller.signal });
    await started;
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ isError: true });
    expect(resultText(result)).toContain("cancelled: Code execution was cancelled");
  });

  it("reports unavailable and malformed dynamic-tool SDKs without reading files", async () => {
    const unavailable = await loadPlugin();
    const missing = await unavailable.run(`return 1;`, { dynamic: false });
    expect(missing).toMatchObject({ isError: true });
    expect(resultText(missing)).toContain("does not provide ctx.experimental_dynamicTools");
    expect(unavailable.read).not.toHaveBeenCalled();

    unavailable.dynamicList.mockResolvedValueOnce([{ name: "broken" }]);
    const malformed = await unavailable.run(`return 1;`);
    expect(malformed).toMatchObject({ isError: true });
    expect(resultText(malformed)).toContain("invalid descriptors");
    expect(unavailable.read).not.toHaveBeenCalled();
  });

  it("reads BB projects, threads, outputs, logs, and events through bb.*", async () => {
    const projectList = vi.fn(async () => [
      { id: "proj_a", name: "alpha", kind: "standard" },
      { id: "proj_personal", name: "Personal", kind: "personal" },
    ]) as unknown as BbPluginApi["sdk"]["projects"]["list"];
    const projectGet = vi.fn(async ({ projectId }: { projectId: string }) => ({
      id: projectId,
      name: "alpha",
    })) as unknown as BbPluginApi["sdk"]["projects"]["get"];
    const threadList = vi.fn(async () => [
      makeThreadResponse({ id: "thr_new", projectId: "proj_a", updatedAt: 2_000 }),
      makeThreadResponse({ id: "thr_old", projectId: "proj_a", updatedAt: 500 }),
    ]) as unknown as BbPluginApi["sdk"]["threads"]["list"];
    const threadOutput = vi.fn(async ({ threadId }: { threadId: string }) => ({
      output: `Final reply for ${threadId}`,
    })) as unknown as BbPluginApi["sdk"]["threads"]["output"];
    const threadTimeline = vi.fn(async ({ threadId }: { threadId: string }) => ({
      maxSeq: 12,
      rows: [
        {
          id: "row-1",
          kind: "conversation",
          role: "user",
          initiator: "user",
          text: "Investigate bug",
          createdAt: 100,
          startedAt: 100,
          sourceSeqStart: 1,
          sourceSeqEnd: 1,
          threadId,
          turnId: "turn-1",
        },
        {
          id: "row-turn",
          kind: "turn",
          turnId: "turn-1",
          status: "completed",
          summaryCount: 1,
          createdAt: 101,
          startedAt: 101,
          completedAt: 120,
          sourceSeqStart: 2,
          sourceSeqEnd: 5,
          threadId,
          children: [
            {
              id: "row-work",
              kind: "work",
              workKind: "command",
              status: "completed",
              command: "pnpm test",
              summary: "All tests passed",
              createdAt: 105,
              startedAt: 105,
              sourceSeqStart: 3,
              sourceSeqEnd: 3,
              threadId,
              turnId: "turn-1",
            },
          ],
        },
        {
          id: "row-2",
          kind: "conversation",
          role: "assistant",
          text: "Fixed root cause",
          createdAt: 120,
          startedAt: 120,
          sourceSeqStart: 6,
          sourceSeqEnd: 6,
          threadId,
          turnId: "turn-1",
        },
      ],
      timelinePage: {
        historySnapshot: "snap",
        olderCursor: { anchorId: "row-0", anchorSeq: 0 },
        olderRowsSourceSeqEnd: null,
        returnedSegmentCount: 1,
      },
    })) as unknown as BbPluginApi["sdk"]["threads"]["timeline"];
    const threadSearch = vi.fn(async ({ query }: { query: string }) => ({
      query,
      matches: [{ id: "thr_new" }],
    })) as unknown as BbPluginApi["sdk"]["threads"]["search"];
    const eventsList = vi.fn(async () => [
      { id: "ev-1", seq: 1, type: "turn/started" },
    ]) as unknown as BbPluginApi["sdk"]["threads"]["events"]["list"];

    const { run } = await loadPlugin({
      sdkOverrides: {
        projects: { list: projectList, get: projectGet },
        threads: {
          list: threadList,
          output: threadOutput,
          timeline: threadTimeline,
          search: threadSearch,
          events: {
            list: eventsList,
            wait: vi.fn() as unknown as BbPluginApi["sdk"]["threads"]["events"]["wait"],
          },
        },
      },
    });

    const result = await run(`
      const [projects, oneProject, recent, out, log, logWithWork, searched, events] = await Promise.all([
        bb.projects.list({ includePersonal: true }),
        bb.projects.get("proj_a"),
        bb.threads.list({ updatedAfter: 1000 }),
        bb.threads.output("thr_new"),
        bb.threads.log("thr_new", { limit: 15 }),
        bb.threads.log({ threadId: "thr_new", includeWork: true }),
        bb.threads.search("bug"),
        bb.threads.events("thr_new", { limit: 10, order: "desc" }),
      ]);
      return {
        context: bb.context,
        projectCount: projects.length,
        oneProjectName: oneProject.name,
        recentIds: recent.map((t) => t.id),
        out,
        messages: log.messages,
        olderCursor: log.olderCursor,
        work: logWithWork.work,
        searched,
        events,
      };
    `);

    expect(result).not.toMatchObject({ isError: true });
    expect(JSON.parse(resultText(result))).toEqual({
      context: { threadId: THREAD_ID, projectId: PROJECT_ID },
      projectCount: 2,
      oneProjectName: "alpha",
      recentIds: ["thr_new"],
      out: { threadId: "thr_new", output: "Final reply for thr_new" },
      messages: [
        { role: "user", text: "Investigate bug", createdAt: 100, seq: 1, turnId: "turn-1" },
        { role: "assistant", text: "Fixed root cause", createdAt: 120, seq: 6, turnId: "turn-1" },
      ],
      olderCursor: { anchorId: "row-0", anchorSeq: 0 },
      work: [
        {
          workKind: "command",
          status: "completed",
          title: "pnpm test",
          summary: "All tests passed",
          createdAt: 105,
          seq: 3,
          turnId: "turn-1",
        },
      ],
      searched: { query: "bug", matches: [{ id: "thr_new" }] },
      events: [{ id: "ev-1", seq: 1, type: "turn/started" }],
    });
    expect(projectList).toHaveBeenCalledWith(expect.objectContaining({ includePersonal: true }));
    expect(threadTimeline).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thr_new", segmentLimit: "15", summaryOnly: "true" }),
    );
  });

  it("reads, searches, and caches BB memories via memory plugin RPC", async () => {
    const memories = [
      {
        id: "mem_proj_current",
        scope: "project",
        projectId: PROJECT_ID,
        name: "rpp-constraints",
        summary: "RPP sendfile chunk and cache invariants",
        details: "Full details about 256 KiB sendfile chunk and ENOSPC backoff.",
        kind: "fact",
        tags: ["rpp", "cache"],
        importance: 80,
        pinned: true,
        sourceThreadId: "thr_1",
        writeReason: "Verified in code",
        version: 4,
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: "mem_proj_other",
        scope: "project",
        projectId: "proj_other",
        name: "other-project-fact",
        summary: "Release manual image patch",
        details: "Manual Deployment/app patch details.",
        kind: "fact",
        tags: ["release"],
        importance: 70,
        pinned: false,
        sourceThreadId: "thr_2",
        writeReason: "Observed",
        version: 1,
        createdAt: 150,
        updatedAt: 250,
      },
      {
        id: "mem_global",
        scope: "global",
        projectId: null,
        name: "avoid-python",
        summary: "Prefer Go and Rust for project codebases",
        details: "Ad-hoc python is fine.",
        kind: "preference",
        tags: ["go", "rust"],
        importance: 60,
        pinned: false,
        sourceThreadId: null,
        writeReason: "User preference",
        version: 2,
        createdAt: 50,
        updatedAt: 100,
      },
    ];
    const callRpc = vi.fn(async () => ({ memories })) as unknown as BbPluginApi["sdk"]["plugins"]["callRpc"];
    const { run } = await loadPlugin({
      sdkOverrides: { plugins: { callRpc } },
    });

    const result = await run(`
      const scopedCatalog = await bb.memory.catalog();
      const allCatalog = await bb.memory.list({ allProjects: true });
      const searchHit = await bb.memory.search("sendfile ENOSPC", { allProjects: true });
      const byCrossProjectId = await bb.memory.get("mem_proj_other");
      const byName = await bb.memory.get("avoid-python");
      const missing = await bb.memory.get("mem_does_not_exist");
      return {
        scopedIds: scopedCatalog.memories.map((m) => m.id),
        scopedHasDetails: "details" in scopedCatalog.memories[0],
        allTotal: allCatalog.total,
        searchIds: searchHit.memories.map((m) => m.id),
        crossProjectName: byCrossProjectId?.name ?? null,
        crossProjectDetails: byCrossProjectId?.details ?? null,
        byNameId: byName?.id ?? null,
        missing,
      };
    `);

    expect(result).not.toMatchObject({ isError: true });
    expect(JSON.parse(resultText(result))).toEqual({
      scopedIds: ["mem_proj_current", "mem_global"],
      scopedHasDetails: false,
      allTotal: 3,
      searchIds: ["mem_proj_current"],
      crossProjectName: "other-project-fact",
      crossProjectDetails: "Manual Deployment/app patch details.",
      byNameId: "mem_global",
      missing: null,
    });
    expect(callRpc).toHaveBeenCalledTimes(1);
    expect(callRpc).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "memory", method: "listMemories", input: null }),
    );
  });

  it("reports a clear error when the memory plugin RPC is unavailable", async () => {
    const callRpc = vi.fn(async () => {
      throw new Error("plugin memory is disabled");
    }) as unknown as BbPluginApi["sdk"]["plugins"]["callRpc"];
    const { run } = await loadPlugin({
      sdkOverrides: { plugins: { callRpc } },
    });
    const result = await run(`return await bb.memory.catalog();`);
    expect(result).toMatchObject({ isError: true });
    expect(resultText(result)).toContain("Memory plugin RPC unavailable");
  });
});
