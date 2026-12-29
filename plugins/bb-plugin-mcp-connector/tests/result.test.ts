import { describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_TEXT_MAX_CHARS,
  filterToolPage,
  formatToolPage,
  jsonText,
  toAgentResult,
} from "../src/result.js";

describe("toAgentResult", () => {
  it("preserves text and images", () => {
    expect(toAgentResult({
      content: [
        { type: "text", text: "hello" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    })).toEqual({
      content: [
        { type: "text", text: "hello" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    });
  });

  it("keeps structured content and the MCP error flag", () => {
    expect(toAgentResult({ content: [], structuredContent: { count: 2 }, isError: true })).toEqual({
      content: [{ type: "text", text: "Structured content:\n{\n  \"count\": 2\n}" }],
      isError: true,
    });
  });

  it("preserves medium-large MCP payloads above the old 64 KB cap", () => {
    const payload = "x".repeat(120_000);
    const result = toAgentResult({ content: [{ type: "text", text: payload }] });
    expect(result.content).toEqual([{ type: "text", text: payload }]);
  });

  it("bounds text exceeding the cap and reports omitted characters", () => {
    const result = toAgentResult({
      content: [{ type: "text", text: "x".repeat(DEFAULT_AGENT_TEXT_MAX_CHARS + 500) }],
    });
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("[truncated 500 characters]"),
    });
  });

  it("does not double-truncate oversized structuredContent", () => {
    const result = toAgentResult(
      { content: [], structuredContent: { data: "a".repeat(200) } },
      80,
    );
    expect(result.content).toHaveLength(1);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text.match(/\[truncated/g)).toHaveLength(1);
  });
});

describe("jsonText", () => {
  it("falls back to compact JSON before truncating", () => {
    const value = { a: 1, b: 2, c: 3, nested: { d: 4, e: 5 } };
    const prettyLen = JSON.stringify(value, null, 2).length;
    const compact = JSON.stringify(value);
    expect(prettyLen).toBeGreaterThan(compact.length);
    const formatted = jsonText(value, compact.length + 2);
    expect(formatted).toBe(compact);
    expect(JSON.parse(formatted)).toEqual(value);
  });

  it("marks truncated JSON", () => {
    expect(jsonText({ value: "x".repeat(100) }, 50)).toContain("[truncated");
  });
});

describe("filterToolPage and formatToolPage", () => {
  const samplePage = {
    tools: [
      {
        name: "read_post",
        title: "Read Post",
        description: "Fetch a single Loop post by ID",
        inputSchema: { type: "object", properties: { post_id: { type: "string" } } },
        outputSchema: { type: "object", properties: { id: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: "create_post",
        description: "Publish a message in a channel",
        inputSchema: { type: "object", properties: { channel_id: { type: "string" } } },
      },
      {
        name: "list_users",
        description: "List workspace users",
        inputSchema: { type: "object", properties: { page: { type: "number" } } },
      },
    ],
    nextCursor: "cursor-2",
  };

  it("filters by query across name, title, and description", () => {
    const result = filterToolPage(samplePage, { query: "POST" });
    expect(result.tools.map((t) => t.name)).toEqual(["read_post", "create_post"]);
    expect(result.nextCursor).toBe("cursor-2");
  });

  it("filters by exact names", () => {
    const result = filterToolPage(samplePage, { names: ["list_users", "read_post"] });
    expect(result.tools.map((t) => t.name)).toEqual(["read_post", "list_users"]);
  });

  it("strips inputSchema and outputSchema when includeSchema is false without mutating input", () => {
    const result = filterToolPage(samplePage, { includeSchema: false });
    expect(result.tools[0]).toEqual({
      name: "read_post",
      title: "Read Post",
      description: "Fetch a single Loop post by ID",
      annotations: { readOnlyHint: true },
    });
    expect(samplePage.tools[0]?.inputSchema).toBeDefined();
  });

  it("keeps large catalogs above 64 KB as complete, valid compact JSON", () => {
    const largePage = {
      tools: Array.from({ length: 50 }, (_, i) => ({
        name: `tool_${i}`,
        description: `Description for tool ${i}: ${"d".repeat(500)}`,
        inputSchema: {
          type: "object",
          properties: {
            argA: { type: "string", description: "x".repeat(600) },
            argB: { type: "number", description: "y".repeat(600) },
          },
        },
      })),
    };
    const prettySize = JSON.stringify(largePage, null, 2).length;
    expect(prettySize).toBeGreaterThan(90_000);
    const formatted = formatToolPage(largePage);
    const parsed = JSON.parse(formatted) as { tools: unknown[]; truncated?: boolean };
    expect(parsed.tools).toHaveLength(50);
    expect(parsed.truncated).toBeUndefined();
  });

  it("truncates on whole-tool boundaries and always returns valid JSON", () => {
    const page = {
      tools: Array.from({ length: 6 }, (_, i) => ({
        name: `tool_${i}`,
        description: "a".repeat(80),
        inputSchema: { type: "object", properties: { p: { type: "string" } } },
      })),
      nextCursor: "next-1",
    };
    const formatted = formatToolPage(page, {}, 450);
    expect(formatted.length).toBeLessThanOrEqual(450);
    const parsed = JSON.parse(formatted) as {
      tools: Array<{ name: string }>;
      nextCursor?: string;
      truncated?: boolean;
      totalTools?: number;
      omittedTools?: string[];
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalTools).toBe(6);
    expect(parsed.nextCursor).toBe("next-1");
    expect(parsed.tools.length).toBeGreaterThan(0);
    expect(parsed.tools.length).toBeLessThan(6);
    expect(parsed.omittedTools).toEqual(
      page.tools.slice(parsed.tools.length).map((t) => t.name),
    );
  });

  it("still returns valid JSON when budget is smaller than a single tool or omittedTools list", () => {
    const page = {
      tools: Array.from({ length: 20 }, (_, i) => ({
        name: `very_long_tool_name_${i}`,
        description: "z".repeat(300),
      })),
    };
    for (const budget of [120, 60]) {
      const formatted = formatToolPage(page, {}, budget);
      const parsed = JSON.parse(formatted) as {
        tools: unknown[];
        truncated?: boolean;
        totalTools?: number;
        omittedCount?: number;
      };
      expect(parsed.tools).toEqual([]);
      expect(parsed.truncated).toBe(true);
      expect(parsed.totalTools).toBe(20);
      expect(parsed.omittedCount).toBe(20);
    }
  });
});
