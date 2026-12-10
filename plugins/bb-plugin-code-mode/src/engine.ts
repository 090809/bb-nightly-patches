import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from "quickjs-emscripten";
import { CodeModeError, errorMessage, ToolInvocationError } from "./errors.js";
import { makeOutput } from "./output.js";
import type {
  BbApiAdapter,
  CodeExecutionLimits,
  CodeExecutionRequest,
  CodeExecutionResult,
  CodeModeTool,
  WorkspaceAdapter,
  WorkspaceGrepInput,
} from "./types.js";

const DEFAULT_LIMITS: CodeExecutionLimits = {
  timeoutMs: 30_000,
  memoryLimitBytes: 64 * 1024 * 1024,
  maxOutputBytes: 32 * 1024,
  maxOutputTokens: 8_192,
  maxConcurrentToolCalls: 6,
  maxToolCalls: 200,
};

type ToolOperation = (args: unknown) => Promise<unknown>;
type Waiter = { readonly resolve: () => void; readonly reject: (error: Error) => void };

function abortError(signal: AbortSignal): CodeModeError {
  if (signal.reason instanceof CodeModeError) return signal.reason;
  return new CodeModeError("cancelled", "Code execution was cancelled.");
}

function raceWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([operation, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

class ToolScheduler {
  private active = 0;
  private total = 0;
  private readonly waiters: Waiter[] = [];
  private readonly onAbort = () => {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(abortError(this.signal));
  };

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxTotal: number,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener("abort", this.onAbort);
  }

  get calls(): number {
    return this.total;
  }

  async run(name: string, tool: CodeModeTool, args: unknown): Promise<unknown> {
    if (this.signal.aborted) throw abortError(this.signal);
    this.total += 1;
    if (this.total > this.maxTotal) {
      throw new ToolInvocationError(name, new Error(`Tool call limit of ${this.maxTotal} exceeded.`));
    }
    await this.acquire();
    try {
      const operation = Promise.resolve().then(() => tool(args, { signal: this.signal, toolName: name }));
      return await raceWithSignal(operation, this.signal);
    } finally {
      this.release();
    }
  }

  dispose(): void {
    this.signal.removeEventListener("abort", this.onAbort);
    this.onAbort();
  }

  private acquire(): Promise<void> {
    if (this.signal.aborted) return Promise.reject(abortError(this.signal));
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({
        resolve: () => {
          this.active += 1;
          resolve();
        },
        reject,
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const waiter = this.waiters.shift();
    if (!waiter) return;
    if (this.signal.aborted) waiter.reject(abortError(this.signal));
    else waiter.resolve();
  }
}

function resolveLimits(overrides: Partial<CodeExecutionLimits> | undefined): CodeExecutionLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new CodeModeError(
        "invalid_configuration",
        `Execution limit ${name} must be a positive safe integer.`,
      );
    }
  }
  if (limits.memoryLimitBytes < 1024 * 1024) {
    throw new CodeModeError("invalid_configuration", "memoryLimitBytes must be at least 1048576.");
  }
  return limits;
}

function validateToolName(name: string): void {
  if (!/^[A-Za-z0-9_$][A-Za-z0-9_$-]*$/.test(name) || ["__proto__", "prototype", "constructor"].includes(name)) {
    throw new CodeModeError("invalid_configuration", `Invalid tool name "${name}".`);
  }
  if (name.toLowerCase() === "bb_run_code") {
    throw new CodeModeError(
      "invalid_configuration",
      "Tool bb_run_code is reserved; recursive code execution is not allowed.",
    );
  }
}

function validateTools(tools: Readonly<Record<string, CodeModeTool>>): void {
  for (const [name, tool] of Object.entries(tools)) {
    validateToolName(name);
    if (typeof tool !== "function") {
      throw new CodeModeError("invalid_configuration", `Tool "${name}" must be a function.`);
    }
  }
}

function validateWorkspace(workspace: WorkspaceAdapter): void {
  for (const method of ["read", "glob", "grep"] as const) {
    if (typeof workspace[method] !== "function") {
      throw new CodeModeError(
        "invalid_configuration",
        `Workspace adapter must implement ${method}.`,
      );
    }
  }
}

function validateBb(bb: BbApiAdapter): void {
  if (
    typeof bb.context !== "object" ||
    bb.context === null ||
    typeof bb.context.threadId !== "string" ||
    typeof bb.context.projectId !== "string"
  ) {
    throw new CodeModeError("invalid_configuration", "BB adapter must provide context.threadId and context.projectId.");
  }
  const sections = [
    ["projects", ["list", "get"]],
    ["threads", ["list", "get", "search", "output", "log", "events"]],
    ["memory", ["list", "catalog", "search", "get"]],
  ] as const;
  for (const [sectionName, methods] of sections) {
    const section = bb[sectionName] as Record<string, unknown> | undefined;
    if (typeof section !== "object" || section === null) {
      throw new CodeModeError("invalid_configuration", `BB adapter must provide ${sectionName}.`);
    }
    for (const method of methods) {
      if (typeof section[method] !== "function") {
        throw new CodeModeError("invalid_configuration", `BB adapter must implement ${sectionName}.${method}.`);
      }
    }
  }
}

function readStringArgument(value: unknown, operation: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`workspace.${operation} expects a non-empty string argument.`);
  }
  return value;
}

function readGrepArgument(value: unknown): WorkspaceGrepInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("workspace.grep expects an object with a pattern string.");
  }
  const pattern = Reflect.get(value, "pattern");
  const path = Reflect.get(value, "path");
  const include = Reflect.get(value, "include");
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new TypeError("workspace.grep expects a non-empty pattern string.");
  }
  if (path !== undefined && typeof path !== "string") {
    throw new TypeError("workspace.grep path must be a string when provided.");
  }
  if (include !== undefined && typeof include !== "string") {
    throw new TypeError("workspace.grep include must be a string when provided.");
  }
  return { pattern, path, include };
}

function readManyArgument(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    throw new TypeError("workspace.readMany expects an array of 1 to 100 paths.");
  }
  for (const path of value) readStringArgument(path, "readMany");
  return [...new Set(value)];
}

function readOptionalPathArgument(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("workspace.list expects an optional path string.");
  }
  return value.length === 0 ? undefined : value;
}

function workspaceTools(workspace: WorkspaceAdapter): Readonly<Record<string, CodeModeTool>> {
  const tools: Record<string, CodeModeTool> = {
    read: (args) => workspace.read(readStringArgument(args, "read")),
    glob: (args) => workspace.glob(readStringArgument(args, "glob")),
    grep: (args) => workspace.grep(readGrepArgument(args)),
  };
  if (workspace.readMany) {
    tools.readMany = (args) => workspace.readMany!(readManyArgument(args));
  }
  if (workspace.list) {
    tools.list = (args) => workspace.list!(readOptionalPathArgument(args));
  }
  return tools;
}

function readToolArgument(context: QuickJSContext, handles: QuickJSHandle[]): unknown {
  if (handles.length > 1) {
    throw new TypeError("Host tools accept exactly one argument.");
  }
  if (handles.length === 0) return undefined;
  const value: unknown = context.dump(handles[0]);
  return value;
}

function readBbArguments(context: QuickJSContext, handles: QuickJSHandle[]): [unknown, unknown] {
  if (handles.length > 2) {
    throw new TypeError("BB host methods accept at most two arguments.");
  }
  const first: unknown = handles.length >= 1 ? context.dump(handles[0]) : undefined;
  const second: unknown = handles.length >= 2 ? context.dump(handles[1]) : undefined;
  return [first, second];
}

function marshalToolResult(context: QuickJSContext, value: unknown): QuickJSHandle {
  if (value === undefined) return context.undefined;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return context.undefined;
  const json = context.getProp(context.global, "JSON");
  const parse = context.getProp(json, "parse");
  const input = context.newString(serialized);
  try {
    const result = context.callFunction(parse, json, input);
    if (result.error) {
      const dumped: unknown = context.dump(result.error);
      result.error.dispose();
      throw new TypeError(`Tool result could not be parsed in QuickJS: ${errorMessage(dumped)}`);
    }
    return result.value;
  } finally {
    input.dispose();
    parse.dispose();
    json.dispose();
  }
}

interface GuestConsoleCapture {
  output: string;
}

function installConsole(context: QuickJSContext, capture: GuestConsoleCapture): void {
  const consoleObject = context.newObject();
  try {
    for (const method of ["log", "info", "warn", "error", "debug"]) {
      const fn = context.newFunction(method, (...handles) => {
        if (capture.output.length >= 4_000) return context.undefined;
        const line = handles.map((handle) => {
          const value: unknown = context.dump(handle);
          if (typeof value === "string") return value;
          try {
            return JSON.stringify(value) ?? String(value);
          } catch {
            return String(value);
          }
        }).join(" ");
        capture.output = `${capture.output}${capture.output ? "\n" : ""}${line}`.slice(0, 4_000);
        return context.undefined;
      });
      try {
        context.setProp(consoleObject, method, fn);
      } finally {
        fn.dispose();
      }
    }
    context.setProp(context.global, "console", consoleObject);
  } finally {
    consoleObject.dispose();
  }
}

function errorProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return Reflect.get(value, key);
}

function vmError(context: QuickJSContext, handle: QuickJSHandle): CodeModeError {
  const dumped: unknown = context.dump(handle);
  handle.dispose();
  const nameValue = errorProperty(dumped, "name");
  const messageValue = errorProperty(dumped, "message");
  const stackValue = errorProperty(dumped, "stack");
  const name = typeof nameValue === "string" ? nameValue : "Error";
  const message = typeof messageValue === "string" ? messageValue : errorMessage(dumped);

  if (name === "CodeModeToolError") {
    const match = /^Tool "([^"]+)" failed:/.exec(message);
    return new CodeModeError("tool", message, match?.[1], { cause: dumped });
  }
  if (/out of memory/i.test(message)) {
    return new CodeModeError(
      "memory_limit",
      "QuickJS exhausted its configured memory limit. Reduce allocations or raise memoryLimitBytes.",
      undefined,
      { cause: dumped },
    );
  }
  const summary = `${name}: ${message}`;
  const detail = typeof stackValue === "string" && stackValue.length > 0
    ? `${summary}\n${stackValue}`
    : summary;
  return new CodeModeError("script", `Script failed: ${detail}`, undefined, { cause: dumped });
}

function normalizeHostError(error: unknown): CodeModeError {
  if (error instanceof CodeModeError) return error;
  if (/out of memory/i.test(errorMessage(error))) {
    return new CodeModeError(
      "memory_limit",
      "QuickJS exhausted its configured memory limit. Reduce allocations or raise memoryLimitBytes.",
      undefined,
      { cause: error },
    );
  }
  return new CodeModeError("script", `Code execution failed: ${errorMessage(error)}`, undefined, {
    cause: error,
  });
}

export async function executeCode(request: CodeExecutionRequest): Promise<CodeExecutionResult> {
  if (typeof request.code !== "string") {
    throw new CodeModeError("invalid_configuration", "Code must be a JavaScript string.");
  }
  const limits = resolveLimits(request.limits);
  const tools = request.tools ?? {};
  validateTools(tools);
  if (request.workspace) validateWorkspace(request.workspace);
  if (request.bb) validateBb(request.bb);
  if (request.signal?.aborted) {
    throw new CodeModeError("cancelled", "Code execution was cancelled.");
  }

  const controller = new AbortController();
  const scheduler = new ToolScheduler(
    limits.maxConcurrentToolCalls,
    limits.maxToolCalls,
    controller.signal,
  );
  const deadline = Date.now() + limits.timeoutMs;
  const terminate = (kind: "timeout" | "cancelled") => {
    if (controller.signal.aborted) return;
    const error = kind === "timeout"
      ? new CodeModeError("timeout", `Code execution timed out after ${limits.timeoutMs} ms.`)
      : new CodeModeError("cancelled", "Code execution was cancelled.");
    controller.abort(error);
  };
  const onExternalAbort = () => terminate("cancelled");
  request.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => terminate("timeout"), limits.timeoutMs);
  const guestConsole: GuestConsoleCapture = { output: "" };

  try {
    const quickjs = await raceWithSignal(getQuickJS(), controller.signal);
    const runtime = quickjs.newRuntime();
    let context: QuickJSContext | undefined;
    try {
      runtime.setMemoryLimit(limits.memoryLimitBytes);
      runtime.setInterruptHandler(() => {
        if (controller.signal.aborted) return true;
        if (Date.now() >= deadline) {
          terminate("timeout");
          return true;
        }
        return false;
      });
      context = runtime.newContext();
      return await executeInContext(
        context,
        runtime,
        request,
        tools,
        scheduler,
        limits,
        controller.signal,
        guestConsole,
      );
    } finally {
      context?.dispose();
      runtime.dispose();
    }
  } catch (error) {
    const normalized = controller.signal.aborted
      ? abortError(controller.signal)
      : normalizeHostError(error);
    if (guestConsole.output) {
      throw new CodeModeError(
        normalized.code,
        `${normalized.message}\n\nConsole output (available only on error):\n${guestConsole.output}`,
        normalized.toolName,
        { cause: normalized },
      );
    }
    throw normalized;
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onExternalAbort);
    if (!controller.signal.aborted) terminate("cancelled");
    scheduler.dispose();
  }
}

async function executeInContext(
  context: QuickJSContext,
  runtime: QuickJSRuntime,
  request: CodeExecutionRequest,
  tools: Readonly<Record<string, CodeModeTool>>,
  scheduler: ToolScheduler,
  limits: CodeExecutionLimits,
  signal: AbortSignal,
  guestConsole: GuestConsoleCapture,
): Promise<CodeExecutionResult> {
  let rejectJobFailure: (error: CodeModeError) => void = () => {};
  const jobFailure = new Promise<never>((_, reject) => {
    rejectJobFailure = reject;
  });
  const drainJobs = () => {
    if (!runtime.alive) return;
    try {
      const result = runtime.executePendingJobs();
      if (result.error) rejectJobFailure(vmError(context, result.error));
    } catch (error) {
      rejectJobFailure(normalizeHostError(error));
    }
  };

  const invoke = async (name: string, tool: CodeModeTool, args: unknown): Promise<unknown> => {
    try {
      return await scheduler.run(name, tool, args);
    } catch (error) {
      if (error instanceof CodeModeError || error instanceof ToolInvocationError) throw error;
      throw new ToolInvocationError(name, error);
    }
  };

  const rejectDeferred = (deferred: QuickJSDeferredPromise, error: unknown) => {
    if (!context.alive) return;
    try {
      const name = error instanceof Error ? error.name : "Error";
      const handle = context.newError({ name, message: errorMessage(error) });
      try {
        deferred.reject(handle);
      } finally {
        handle.dispose();
      }
    } catch (settlementError) {
      rejectJobFailure(normalizeHostError(settlementError));
    }
  };

  const resolveDeferred = (
    deferred: QuickJSDeferredPromise,
    name: string,
    value: unknown,
  ) => {
    if (!context.alive) return;
    let handle: QuickJSHandle | undefined;
    try {
      handle = marshalToolResult(context, value);
      deferred.resolve(handle);
    } catch (error) {
      rejectDeferred(deferred, new ToolInvocationError(name, error));
    } finally {
      handle?.dispose();
    }
  };

  const installNamespace = (
    namespace: string,
    operations: Readonly<Record<string, ToolOperation>>,
  ) => {
    const object = context.newObject();
    try {
      for (const [name, operation] of Object.entries(operations)) {
        const fn = context.newFunction(name, (...handles) => {
          const args = readToolArgument(context, handles);
          const deferred = context.newPromise();
          deferred.settled.then(() => {
            drainJobs();
            deferred.dispose();
          });
          void operation(args).then(
            (value) => resolveDeferred(deferred, name, value),
            (error) => rejectDeferred(deferred, error),
          );
          return deferred.handle;
        });
        try {
          context.setProp(object, name, fn);
        } finally {
          fn.dispose();
        }
      }
      context.setProp(context.global, namespace, object);
    } finally {
      object.dispose();
    }
  };

  installConsole(context, guestConsole);

  installNamespace(
    "tools",
    Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        (args: unknown) => invoke(name, tool, args),
      ]),
    ),
  );
  if (request.workspace) {
    const adapted = workspaceTools(request.workspace);
    installNamespace(
      "workspace",
      Object.fromEntries(
        Object.entries(adapted).map(([name, tool]) => [
          name,
          (args: unknown) => invoke(`workspace.${name}`, tool, args),
        ]),
      ),
    );
  }
  if (request.bb) {
    const bbAdapter = request.bb;
    const bbObject = context.newObject();
    try {
      const ctxHandle = marshalToolResult(context, {
        threadId: bbAdapter.context.threadId,
        projectId: bbAdapter.context.projectId,
      });
      try {
        context.setProp(bbObject, "context", ctxHandle);
      } finally {
        ctxHandle.dispose();
      }

      const installSubNamespace = (
        subName: string,
        operations: Readonly<Record<string, (first: unknown, second: unknown) => Promise<unknown>>>,
      ) => {
        const subObject = context.newObject();
        try {
          for (const [opName, operation] of Object.entries(operations)) {
            const fullName = `bb.${subName}.${opName}`;
            const fn = context.newFunction(opName, (...handles) => {
              const [first, second] = readBbArguments(context, handles);
              const deferred = context.newPromise();
              deferred.settled.then(() => {
                drainJobs();
                deferred.dispose();
              });
              void invoke(fullName, () => operation(first, second), undefined).then(
                (value) => resolveDeferred(deferred, fullName, value),
                (error) => rejectDeferred(deferred, error),
              );
              return deferred.handle;
            });
            try {
              context.setProp(subObject, opName, fn);
            } finally {
              fn.dispose();
            }
          }
          context.setProp(bbObject, subName, subObject);
        } finally {
          subObject.dispose();
        }
      };

      installSubNamespace("projects", {
        list: (args) => bbAdapter.projects.list(args),
        get: (args) => bbAdapter.projects.get(args),
      });
      installSubNamespace("threads", {
        list: (args) => bbAdapter.threads.list(args),
        get: (args) => bbAdapter.threads.get(args),
        search: (args) => bbAdapter.threads.search(args),
        output: (args) => bbAdapter.threads.output(args),
        log: (args, opts) => bbAdapter.threads.log(args, opts),
        events: (args, opts) => bbAdapter.threads.events(args, opts),
      });
      installSubNamespace("memory", {
        list: (args) => bbAdapter.memory.list(args),
        catalog: (args) => bbAdapter.memory.catalog(args),
        search: (args, opts) => bbAdapter.memory.search(args, opts),
        get: (args, opts) => bbAdapter.memory.get(args, opts),
      });
      context.setProp(context.global, "bb", bbObject);
    } finally {
      bbObject.dispose();
    }
  }

  const evaluation = context.evalCode(
    `(async function codeModeEntry() {\n"use strict";\n${request.code}\n})()`,
    "code-mode.js",
    { type: "global" },
  );
  if (evaluation.error) throw vmError(context, evaluation.error);
  const promiseHandle = evaluation.value;
  try {
    const resolvedPromise = context.resolvePromise(promiseHandle);
    drainJobs();
    const resolution = await raceWithSignal(
      Promise.race([resolvedPromise, jobFailure]),
      signal,
    );
    if (resolution.error) throw vmError(context, resolution.error);
    try {
      const valueType = context.typeof(resolution.value);
      const value: unknown = context.dump(resolution.value);
      return makeOutput(value, valueType, limits, scheduler.calls);
    } finally {
      resolution.value.dispose();
    }
  } finally {
    promiseHandle.dispose();
  }
}

