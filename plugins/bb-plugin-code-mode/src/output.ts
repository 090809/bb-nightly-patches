import { CodeModeError } from "./errors.js";
import type { CodeExecutionLimits, CodeExecutionResult } from "./types.js";

const encoder = new TextEncoder();

export function makeOutput(
  value: unknown,
  valueType: string,
  limits: CodeExecutionLimits,
  toolCalls: number,
): CodeExecutionResult {
  if (valueType === "function" || valueType === "symbol" || valueType === "bigint") {
    throw new CodeModeError(
      "invalid_output",
      `Script returned unsupported ${valueType}; return a string or JSON-compatible value.`,
    );
  }

  let output: string;
  if (value === undefined) {
    output = "";
  } else if (typeof value === "string" && valueType === "string") {
    output = value;
  } else {
    try {
      output = JSON.stringify(value) ?? "";
    } catch (error) {
      throw new CodeModeError(
        "invalid_output",
        "Script output must be JSON-compatible and must not contain cycles or BigInt values.",
        undefined,
        { cause: error },
      );
    }
  }

  const budgetBytes = Math.min(limits.maxOutputBytes, limits.maxOutputTokens * 4);
  let bytes = 0;
  let end = 0;
  for (const character of output) {
    const characterBytes = encoder.encode(character).length;
    if (bytes + characterBytes > budgetBytes) break;
    bytes += characterBytes;
    end += character.length;
  }

  const truncatedOutput = output.slice(0, end);
  return {
    output: truncatedOutput,
    outputBytes: bytes,
    outputTokenEstimate: Math.ceil(bytes / 4),
    outputTruncated: end < output.length,
    toolCalls,
  };
}
