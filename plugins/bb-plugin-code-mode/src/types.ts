export interface CodeModeToolContext {
  readonly signal: AbortSignal;
  readonly toolName: string;
}

export type CodeModeTool = (
  args: unknown,
  context: CodeModeToolContext,
) => unknown | Promise<unknown>;

export interface WorkspaceGrepInput {
  readonly pattern: string;
  readonly path?: string;
  readonly include?: string;
}

export interface WorkspaceAdapter {
  readonly read: (path: string) => string | Promise<string>;
  readonly readMany?: (paths: string[]) => Promise<readonly { path: string; content: string }[]>;
  readonly list?: (path?: string) => Promise<readonly { path: string; kind: "file" | "directory" }[]>;
  readonly glob: (pattern: string) => string[] | Promise<string[]>;
  readonly grep: (input: WorkspaceGrepInput) => unknown | Promise<unknown>;
}

export interface BbApiAdapter {
  readonly context: {
    readonly threadId: string;
    readonly projectId: string;
  };
  readonly projects: {
    readonly list: (args?: unknown) => Promise<unknown>;
    readonly get: (args: unknown) => Promise<unknown>;
  };
  readonly threads: {
    readonly list: (args?: unknown) => Promise<unknown>;
    readonly get: (args: unknown) => Promise<unknown>;
    readonly search: (args: unknown) => Promise<unknown>;
    readonly output: (args: unknown) => Promise<unknown>;
    readonly log: (args: unknown, options?: unknown) => Promise<unknown>;
    readonly events: (args: unknown, options?: unknown) => Promise<unknown>;
  };
  readonly memory: {
    readonly list: (args?: unknown) => Promise<unknown>;
    readonly catalog: (args?: unknown) => Promise<unknown>;
    readonly search: (args: unknown, options?: unknown) => Promise<unknown>;
    readonly get: (args: unknown, options?: unknown) => Promise<unknown>;
  };
}

export interface CodeExecutionLimits {
  readonly timeoutMs: number;
  readonly memoryLimitBytes: number;
  readonly maxOutputBytes: number;
  readonly maxOutputTokens: number;
  readonly maxConcurrentToolCalls: number;
  readonly maxToolCalls: number;
}

export interface CodeExecutionRequest {
  readonly code: string;
  readonly tools?: Readonly<Record<string, CodeModeTool>>;
  readonly workspace?: WorkspaceAdapter;
  readonly bb?: BbApiAdapter;
  readonly signal?: AbortSignal;
  readonly limits?: Partial<CodeExecutionLimits>;
}

export interface CodeExecutionResult {
  readonly output: string;
  readonly outputBytes: number;
  readonly outputTokenEstimate: number;
  readonly outputTruncated: boolean;
  readonly toolCalls: number;
}
