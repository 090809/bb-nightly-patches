import { describe, expect, it, vi } from "vitest";
import { CodeModeError, executeCode } from "../src/index.js";

describe("executeCode", () => {
  it("reads multiple workspace files in parallel and filters their contents", async () => {
    const files = new Map([
      ["src/keep.ts", "export const enabled = true;"],
      ["src/drop.ts", "export const enabled = false;"],
      ["src/other.ts", "export const enabled = true;"],
    ]);
    const read = vi.fn(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`Missing ${path}`);
      return content;
    });
    const result = await executeCode({
      code: `
        const paths = await workspace.glob("src/**/*.ts");
        const files = await Promise.all(paths.map(async (path) => ({
          path,
          content: await workspace.read(path),
        })));
        return files
          .filter((file) => file.content.includes("true"))
          .map((file) => file.path);
      `,
      workspace: {
        read,
        glob: async () => [...files.keys()],
        grep: async () => {
          throw new Error("not used");
        },
      },
    });

    expect(JSON.parse(result.output)).toEqual(["src/keep.ts", "src/other.ts"]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.toolCalls).toBe(4);
    expect(result.outputTruncated).toBe(false);
  });

  it("offers bounded multi-file reads and error-only console diagnostics", async () => {
    const readMany = vi.fn(async (paths: string[]) =>
      paths.map((path) => ({ path, content: `enabled=${path === "src/keep.ts"}` })),
    );
    const result = await executeCode({
      code: `
        const docs = await workspace.readMany(["src/keep.ts", "src/drop.ts"]);
        return docs.filter((doc) => doc.content.endsWith("true"));
      `,
      workspace: {
        read: async () => { throw new Error("not used"); },
        readMany,
        glob: async () => [],
        grep: async () => { throw new Error("not used"); },
      },
    });
    expect(JSON.parse(result.output)).toEqual([
      { path: "src/keep.ts", content: "enabled=true" },
    ]);
    expect(readMany).toHaveBeenCalledWith(["src/keep.ts", "src/drop.ts"]);
    expect(result.toolCalls).toBe(1);

    const success = await executeCode({ code: `console.log("hidden", 42); return "ok";` });
    expect(success.output).toBe("ok");
    expect(success.output).not.toContain("hidden");

    const failure = executeCode({
      code: `console.log("servers", { count: 1 }); return missingFunction();`,
    });
    await expect(failure).rejects.toSatisfy((error: unknown) =>
      error instanceof CodeModeError &&
      error.message.includes("servers {\"count\":1}") &&
      error.message.includes("available only on error")
    );
  });

  it("bounds parallel tool calls and supports Promise.all and Promise.allSettled", async () => {
    let active = 0;
    let maximumActive = 0;
    const work = vi.fn(async (args: unknown) => {
      const input = args as { id: number; fail?: boolean };
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      if (input.fail) throw new Error(`failed ${input.id}`);
      return input.id * 2;
    });
    const result = await executeCode({
      code: `
        const settled = await Promise.allSettled([
          tools.work({ id: 1 }),
          tools.work({ id: 2, fail: true }),
          tools.work({ id: 3 }),
          tools.work({ id: 4 }),
        ]);
        const parallel = await Promise.all([
          tools.work({ id: 5 }),
          tools.work({ id: 6 }),
          tools.work({ id: 7 }),
        ]);
        return {
          settled: settled.map((entry) => entry.status === "fulfilled"
            ? entry.value
            : entry.reason.message),
          parallel,
        };
      `,
      tools: { work },
      limits: { maxConcurrentToolCalls: 2 },
    });

    expect(maximumActive).toBe(2);
    expect(work).toHaveBeenCalledTimes(7);
    expect(JSON.parse(result.output)).toEqual({
      settled: [2, 'Tool "work" failed: failed 2', 6, 8],
      parallel: [10, 12, 14],
    });
  });

  it("limits output by UTF-8 bytes and estimated tokens", async () => {
    const bytes = await executeCode({
      code: `return "😀abcdef";`,
      limits: { maxOutputBytes: 7, maxOutputTokens: 100 },
    });
    expect(bytes).toMatchObject({
      output: "😀abc",
      outputBytes: 7,
      outputTokenEstimate: 2,
      outputTruncated: true,
    });

    const tokens = await executeCode({
      code: `return "abcdefgh";`,
      limits: { maxOutputBytes: 100, maxOutputTokens: 1 },
    });
    expect(tokens).toMatchObject({
      output: "abcd",
      outputBytes: 4,
      outputTokenEstimate: 1,
      outputTruncated: true,
    });
  });

  it("times out synchronous infinite execution", async () => {
    const execution = executeCode({
      code: `while (true) {}`,
      limits: { timeoutMs: 30 },
    });
    await expect(execution).rejects.toMatchObject({
      name: "CodeModeError",
      code: "timeout",
    });
  });

  it("cancels an in-flight tool call with the caller signal", async () => {
    const controller = new AbortController();
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const wait = vi.fn((_args: unknown, { signal }: { signal: AbortSignal }) => {
      markStarted();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    });
    const execution = executeCode({
      code: `return await tools.wait({});`,
      tools: { wait },
      signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(execution).rejects.toMatchObject({ code: "cancelled" });
    expect(wait).toHaveBeenCalledOnce();
  });

  it("returns an actionable error naming a failed tool", async () => {
    const execution = executeCode({
      code: `return await tools.explode({ id: 7 });`,
      tools: {
        explode: async () => {
          throw new Error("invalid document id");
        },
      },
    });
    await expect(execution).rejects.toMatchObject({
      name: "CodeModeError",
      code: "tool",
      toolName: "explode",
      message: 'Tool "explode" failed: invalid document id',
    });
  });

  it("denies recursive bb_run_code registration", async () => {
    const recursion = vi.fn();
    const execution = executeCode({
      code: `return await tools.bb_run_code({ code: "return 1" });`,
      tools: { bb_run_code: recursion },
    });
    await expect(execution).rejects.toMatchObject({
      code: "invalid_configuration",
      message: expect.stringContaining("recursive code execution is not allowed"),
    });
    expect(recursion).not.toHaveBeenCalled();
  });

  it("denies direct filesystem access and exposes no Node APIs or timers", async () => {
    const filesystem = executeCode({
      code: `const fs = require("node:fs"); return fs.readFileSync("/etc/passwd", "utf8");`,
    });
    await expect(filesystem).rejects.toMatchObject({
      code: "script",
      message: expect.stringContaining("require"),
    });

    const capabilities = await executeCode({
      code: `return {
        process: typeof process,
        require: typeof require,
        setTimeout: typeof setTimeout,
        setInterval: typeof setInterval,
        fetch: typeof fetch,
        bb_run_code: typeof bb_run_code,
      };`,
    });
    expect(JSON.parse(capabilities.output)).toEqual({
      process: "undefined",
      require: "undefined",
      setTimeout: "undefined",
      setInterval: "undefined",
      fetch: "undefined",
      bb_run_code: "undefined",
    });
  });

  it("returns only explicit output and enforces the VM memory limit", async () => {
    const empty = await executeCode({ code: `"implicit"; const value = 42;` });
    expect(empty.output).toBe("");

    const allocation = executeCode({
      code: `return "memory".repeat(16 * 1024 * 1024);`,
      limits: { memoryLimitBytes: 4 * 1024 * 1024, timeoutMs: 1_000 },
    });
    await expect(allocation).rejects.toMatchObject({ code: "memory_limit" });
  });

  it("exposes the read-only bb namespace with context, 1-or-2 arg calls, and error attribution", async () => {
    const log = vi.fn(async (first: unknown, second?: unknown) => ({ first, second }));
    const result = await executeCode({
      code: `
        const twoArg = await bb.threads.log("thr_1", { limit: 10 });
        const oneArg = await bb.threads.log({ threadId: "thr_2", limit: 5 });
        const projects = await bb.projects.list({ includePersonal: true });
        return { ctx: bb.context, twoArg, oneArg, projects };
      `,
      bb: {
        context: { threadId: "thr_self", projectId: "proj_self" },
        projects: {
          list: async () => [{ id: "proj_self" }],
          get: async () => null,
        },
        threads: {
          list: async () => [],
          get: async () => null,
          search: async () => ({}),
          output: async () => {
            throw new Error("missing thread");
          },
          log,
          events: async () => [],
        },
        memory: {
          list: async () => ({ memories: [], total: 0 }),
          catalog: async () => ({ memories: [], total: 0 }),
          search: async () => ({ memories: [] }),
          get: async () => null,
        },
      },
    });
    expect(JSON.parse(result.output)).toEqual({
      ctx: { threadId: "thr_self", projectId: "proj_self" },
      twoArg: { first: "thr_1", second: { limit: 10 } },
      oneArg: { first: { threadId: "thr_2", limit: 5 } },
      projects: [{ id: "proj_self" }],
    });
    expect(result.toolCalls).toBe(3);

    const failed = executeCode({
      code: `return await bb.threads.output("thr_missing");`,
      bb: {
        context: { threadId: "thr_self", projectId: "proj_self" },
        projects: { list: async () => [], get: async () => null },
        threads: {
          list: async () => [],
          get: async () => null,
          search: async () => ({}),
          output: async () => {
            throw new Error("thread not found");
          },
          log: async () => ({}),
          events: async () => [],
        },
        memory: {
          list: async () => ({}),
          catalog: async () => ({}),
          search: async () => ({}),
          get: async () => null,
        },
      },
    });
    await expect(failed).rejects.toMatchObject({
      code: "tool",
      toolName: "bb.threads.output",
      message: 'Tool "bb.threads.output" failed: thread not found',
    });
  });

  it("reports script exceptions with their QuickJS stack", async () => {
    const execution = executeCode({ code: `return missingFunction();` });
    await expect(execution).rejects.toSatisfy((error: unknown) => {
      return error instanceof CodeModeError &&
        error.code === "script" &&
        error.message.includes("missingFunction") &&
        error.message.includes("code-mode.js");
    });
  });
});
