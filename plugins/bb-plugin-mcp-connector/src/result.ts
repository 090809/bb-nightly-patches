export const DEFAULT_AGENT_TEXT_MAX_CHARS = 512_000;
export const DEFAULT_TOOL_LIST_MAX_CHARS = 512_000;

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/((?:access|refresh)_token["'\s:=]+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
    .slice(0, 2000);
}

export function jsonText(value: unknown, maxLength = DEFAULT_AGENT_TEXT_MAX_CHARS): string {
  if (maxLength <= 0) return "";
  let pretty: string;
  let compact: string;
  try {
    pretty = JSON.stringify(value, null, 2) ?? "null";
    if (pretty.length <= maxLength) return pretty;
    compact = JSON.stringify(value) ?? "null";
  } catch {
    compact = String(value);
  }
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength)}\n… [truncated ${compact.length - maxLength} characters]`;
}

export interface ToolListEntry {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  [key: string]: unknown;
}

export interface ToolListPageLike {
  tools: readonly ToolListEntry[];
  nextCursor?: string;
}

export interface ToolListFilterOptions {
  query?: string;
  names?: readonly string[];
  includeSchema?: boolean;
}

export interface FormattedToolPage {
  tools: ToolListEntry[];
  nextCursor?: string;
  truncated?: true;
  totalTools?: number;
  omittedTools?: string[];
  omittedCount?: number;
}

function stripToolSchemas(tool: ToolListEntry): ToolListEntry {
  const copy: ToolListEntry = { ...tool };
  delete copy.inputSchema;
  delete copy.outputSchema;
  return copy;
}

export function filterToolPage(
  page: ToolListPageLike,
  options: ToolListFilterOptions = {},
): { tools: ToolListEntry[]; nextCursor?: string } {
  let tools: ToolListEntry[] = [...page.tools];

  if (options.names !== undefined && options.names.length > 0) {
    const allowed = new Set(options.names);
    tools = tools.filter((tool) => allowed.has(tool.name));
  }

  const needle = options.query?.trim().toLowerCase() ?? "";
  if (needle !== "") {
    tools = tools.filter((tool) => {
      const haystack = [tool.name, tool.title, tool.description]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }

  if (options.includeSchema === false) {
    tools = tools.map(stripToolSchemas);
  }

  return {
    tools,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

/**
 * Formats an MCP tools page as compact, always-valid JSON.
 * When the serialized payload exceeds maxChars, whole trailing tools are omitted
 * rather than slicing raw JSON text mid-string.
 */
export function formatToolPage(
  page: ToolListPageLike,
  options: ToolListFilterOptions = {},
  maxChars = DEFAULT_TOOL_LIST_MAX_CHARS,
): string {
  const filtered = filterToolPage(page, options);
  const fullPayload: FormattedToolPage = {
    tools: filtered.tools,
    ...(filtered.nextCursor === undefined ? {} : { nextCursor: filtered.nextCursor }),
  };
  const fullJson = JSON.stringify(fullPayload);
  if (fullJson.length <= maxChars) return fullJson;

  const totalTools = filtered.tools.length;
  const cursorPart = filtered.nextCursor === undefined ? {} : { nextCursor: filtered.nextCursor };
  const toolSizes = filtered.tools.map((tool) => JSON.stringify(tool).length);
  const nameSizes = filtered.tools.map((tool) => JSON.stringify(tool.name).length);

  const baseOverhead = JSON.stringify({
    tools: [],
    ...cursorPart,
    truncated: true,
    totalTools,
    omittedTools: [],
  }).length;

  let includedChars = 0;
  let omittedChars = nameSizes.reduce((sum, size) => sum + size, 0);
  let bestCount = -1;

  for (let count = 0; count < totalTools; count += 1) {
    if (count > 0) {
      includedChars += toolSizes[count - 1]!;
      omittedChars -= nameSizes[count - 1]!;
    }
    const omittedCount = totalTools - count;
    const includedCommas = count > 1 ? count - 1 : 0;
    const omittedCommas = omittedCount > 1 ? omittedCount - 1 : 0;
    const candidateSize = baseOverhead + includedChars + includedCommas + omittedChars + omittedCommas;
    if (candidateSize <= maxChars) {
      bestCount = count;
    } else if (count > 0) {
      break;
    }
  }

  if (bestCount >= 0) {
    return JSON.stringify({
      tools: filtered.tools.slice(0, bestCount),
      ...cursorPart,
      truncated: true,
      totalTools,
      omittedTools: filtered.tools.slice(bestCount).map((tool) => tool.name),
    });
  }

  // Even zero tools + all omitted names exceeded maxChars; keep valid JSON by trimming omittedTools.
  const baseWithCount = JSON.stringify({
    tools: [],
    ...cursorPart,
    truncated: true,
    totalTools,
    omittedTools: [],
    omittedCount: totalTools,
  }).length;

  if (baseWithCount <= maxChars) {
    const omittedTools: string[] = [];
    let used = baseWithCount;
    for (let i = 0; i < totalTools; i += 1) {
      const addition = nameSizes[i]! + (omittedTools.length > 0 ? 1 : 0);
      if (used + addition > maxChars) break;
      omittedTools.push(filtered.tools[i]!.name);
      used += addition;
    }
    return JSON.stringify({
      tools: [],
      ...cursorPart,
      truncated: true,
      totalTools,
      omittedTools,
      omittedCount: totalTools,
    });
  }

  return JSON.stringify({
    tools: [],
    ...cursorPart,
    truncated: true,
    totalTools,
    omittedCount: totalTools,
  });
}

export type ConnectorAgentResult = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

/** Preserves MCP text/images and serializes content BB native tools cannot represent. */
export function toAgentResult(
  result: unknown,
  maxTextLength = DEFAULT_AGENT_TEXT_MAX_CHARS,
): ConnectorAgentResult {
  const output: ConnectorAgentResult["content"] = [];
  let textLength = 0;

  const addText = (value: string) => {
    if (value === "" || textLength >= maxTextLength) return;
    const remaining = maxTextLength - textLength;
    if (value.length <= remaining) {
      output.push({ type: "text", text: value });
      textLength += value.length;
      return;
    }
    const omitted = value.length - remaining;
    output.push({
      type: "text",
      text: `${value.slice(0, remaining)}\n… [truncated ${omitted} characters]`,
    });
    textLength = maxTextLength;
  };

  const addJson = (prefix: string, value: unknown) => {
    if (textLength >= maxTextLength) return;
    const remaining = maxTextLength - textLength;
    if (remaining <= prefix.length) return;
    const formatted = jsonText(value, remaining - prefix.length);
    const text = `${prefix}${formatted}`;
    output.push({ type: "text", text });
    textLength = Math.min(maxTextLength, textLength + text.length);
  };

  if (result !== null && typeof result === "object") {
    const candidate = result as {
      content?: unknown;
      structuredContent?: unknown;
      isError?: unknown;
      toolResult?: unknown;
    };
    if (Array.isArray(candidate.content)) {
      for (const part of candidate.content) {
        if (part === null || typeof part !== "object") {
          addText(String(part));
          continue;
        }
        const item = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
        if (item.type === "text" && typeof item.text === "string") {
          addText(item.text);
        } else if (
          item.type === "image" &&
          typeof item.data === "string" &&
          typeof item.mimeType === "string" &&
          item.data.length <= 4_000_000
        ) {
          output.push({ type: "image", data: item.data, mimeType: item.mimeType });
        } else if (item.type === "image") {
          addText("[Image omitted: missing metadata or larger than 4 MB]");
        } else {
          addJson("", part);
        }
      }
    }
    if (candidate.structuredContent !== undefined) {
      addJson("Structured content:\n", candidate.structuredContent);
    }
    if (!("content" in candidate) && "toolResult" in candidate) {
      addJson("", candidate.toolResult);
    }
    if (output.length === 0) addText("Tool completed with no content.");
    return {
      content: output,
      ...(candidate.isError === true ? { isError: true } : {}),
    };
  }

  if (typeof result === "string") {
    addText(result);
  } else {
    addJson("", result);
  }
  return { content: output };
}
