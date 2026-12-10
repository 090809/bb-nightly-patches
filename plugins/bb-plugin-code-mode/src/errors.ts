export type CodeModeErrorCode =
  | "invalid_configuration"
  | "invalid_output"
  | "script"
  | "tool"
  | "timeout"
  | "cancelled"
  | "memory_limit";

export class CodeModeError extends Error {
  override readonly name = "CodeModeError";

  constructor(
    readonly code: CodeModeErrorCode,
    message: string,
    readonly toolName?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class ToolInvocationError extends Error {
  override readonly name = "CodeModeToolError";

  constructor(readonly toolName: string, cause: unknown) {
    super(`Tool "${toolName}" failed: ${errorMessage(cause)}`, { cause });
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}
