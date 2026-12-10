import { describe, expect, it, vi } from "vitest";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";
import {
  codeModeTools,
  createDynamicToolBridge,
  normalizeDynamicToolResult,
  type DynamicToolDescriptor,
} from "../src/dynamic-tools.js";
import { executeCode } from "../src/engine.js";

function makeDescriptor(name: string): DynamicToolDescriptor {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: { type: "object" },
  };
}

function makeContext(options: {
  list?: () => unknown | Promise<unknown>;
  call?: (req: { name: string; arguments: unknown }) => unknown | Promise<unknown>;
}): PluginAgentToolContext {
  return {
    threadId: "thr_test",
    projectId: "proj_test",
    signal: new AbortController().signal,
    experimental_dynamicTools: {
      list: options.list ?? (async () => []),
      call: options.call ?? (async () => ""),
    },
  } as PluginAgentToolContext;
}

describe("dynamic tool result normalization", () => {
  it("normalizes content-text JSON object into a guest object so destructuring works", async () => {
    const descriptors = [makeDescriptor("mcp_list_servers")];
    const context = makeContext({
      list: async () => descriptors,
      call: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              servers: [
                { id: "bb-bridge", status: "connected" },
                { id: "docs", status: "disconnected" },
              ],
            }),
          },
        ],
      }),
    });
    const bridge = createDynamicToolBridge(context);
    const tools = codeModeTools(bridge, await bridge.list());

    const result = await executeCode({
      code: `
        const { servers } = await tools.mcp_list_servers({});
        return servers.map((s) => s.id);
      `,
      tools,
    });
    expect(JSON.parse(result.output)).toEqual(["bb-bridge", "docs"]);
  });

  it("normalizes content-text plain string to the same plain string", async () => {
    const context = makeContext({
      call: async () => ({
        content: [{ type: "text", text: "plain human-readable text" }],
      }),
    });
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("echo_text", {})).resolves.toBe(
      "plain human-readable text",
    );

    await expect(
      Promise.resolve(
        normalizeDynamicToolResult({
          content: [{ type: "text", text: "{not valid json" }],
        }),
      ),
    ).resolves.toBe("{not valid json");
  });

  it("normalizes top-level JSON string to the parsed JSON value", async () => {
    const context = makeContext({
      call: async () => '{"servers":[{"id":"alpha"}],"ok":true}',
    });
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("raw_json", {})).resolves.toEqual({
      servers: [{ id: "alpha" }],
      ok: true,
    });
  });

  it("keeps top-level plain string unchanged", async () => {
    const context = makeContext({
      call: async () => "unchanged plain string",
    });
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("raw_plain", {})).resolves.toBe(
      "unchanged plain string",
    );
    expect(normalizeDynamicToolResult("")).toBe("");
    expect(normalizeDynamicToolResult("   ")).toBe("   ");
  });

  it("keeps non-JSON object content and multi-part content unchanged", async () => {
    const multiPart = {
      content: [
        { type: "text" as const, text: "first part" },
        { type: "text" as const, text: "second part" },
      ],
    };
    const emptyContent = { content: [] };
    const plainObject = { customField: "value", count: 3 };

    const context = makeContext({
      call: async ({ name }) => {
        if (name === "multi") return multiPart;
        if (name === "empty") return emptyContent;
        return plainObject;
      },
    });
    const bridge = createDynamicToolBridge(context);

    await expect(bridge.call("multi", {})).resolves.toEqual(multiPart);
    await expect(bridge.call("empty", {})).resolves.toEqual(emptyContent);
    await expect(bridge.call("object", {})).resolves.toEqual(plainObject);
  });

  it("keeps image content unchanged", async () => {
    const imageResult = {
      content: [
        {
          type: "image" as const,
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
          mimeType: "image/png",
        },
      ],
    };
    const context = makeContext({
      call: async () => imageResult,
    });
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("screenshot", {})).resolves.toEqual(imageResult);
  });

  it("turns isError results into catchable guest errors", async () => {
    const descriptors = [makeDescriptor("failing_tool")];
    const context = makeContext({
      list: async () => descriptors,
      call: async () => ({
        content: [{ type: "text", text: "remote MCP server timed out" }],
        isError: true,
      }),
    });
    const bridge = createDynamicToolBridge(context);
    await expect(bridge.call("failing_tool", {})).rejects.toThrow(
      "remote MCP server timed out",
    );

    const result = await executeCode({
      code: `
        try {
          await tools.failing_tool({});
          return { caught: false };
        } catch (err) {
          return { caught: true, message: err.message };
        }
      `,
      tools: codeModeTools(bridge, descriptors),
    });
    expect(JSON.parse(result.output)).toEqual({
      caught: true,
      message: 'Tool "failing_tool" failed: remote MCP server timed out',
    });
  });

  it("preserves arbitrary JSON values, undefined, and avoids bigint precision loss", async () => {
    const arbitraryCases: Array<[string, unknown]> = [
      ["null", null],
      ["false", false],
      ["true", true],
      ["0", 0],
      ["-42.5", -42.5],
      ['""', ""],
      ['"hello"', "hello"],
      ['[1,"two",false,null,{"nested":true}]', [1, "two", false, null, { nested: true }]],
    ];
    for (const [serialized, expected] of arbitraryCases) {
      expect(
        normalizeDynamicToolResult({
          content: [{ type: "text", text: serialized }],
        }),
      ).toEqual(expected);
      expect(normalizeDynamicToolResult(serialized)).toEqual(expected);
    }

    // Unsafe integers (64-bit / bigint values beyond Number.MAX_SAFE_INTEGER) must not lose precision
    const unsafeIntString = "9007199254740993";
    const unsafeIntObjectJson = '{"id":9007199254740993,"name":"exact"}';
    expect(
      normalizeDynamicToolResult({
        content: [{ type: "text", text: unsafeIntString }],
      }),
    ).toBe(unsafeIntString);
    expect(
      normalizeDynamicToolResult({
        content: [{ type: "text", text: unsafeIntObjectJson }],
      }),
    ).toBe(unsafeIntObjectJson);

    // Verify undefined and primitive JSON values round-trip cleanly into QuickJS
    const execResult = await executeCode({
      code: `
        const u = await tools.returns_undefined({});
        const n = await tools.returns_null({});
        const f = await tools.returns_false({});
        const z = await tools.returns_zero({});
        const big = await tools.returns_bigint_text({});
        return {
          uType: typeof u,
          n,
          f,
          z,
          big,
        };
      `,
      tools: {
        returns_undefined: async () => undefined,
        returns_null: async () => normalizeDynamicToolResult({ content: [{ type: "text", text: "null" }] }),
        returns_false: async () => normalizeDynamicToolResult({ content: [{ type: "text", text: "false" }] }),
        returns_zero: async () => normalizeDynamicToolResult({ content: [{ type: "text", text: "0" }] }),
        returns_bigint_text: async () => normalizeDynamicToolResult({ content: [{ type: "text", text: unsafeIntString }] }),
      },
    });
    expect(JSON.parse(execResult.output)).toEqual({
      uType: "undefined",
      n: null,
      f: false,
      z: 0,
      big: "9007199254740993",
    });
  });

  it("preserves descriptor validation, duplicate rejection, malformed result rejection, and recursion guard", async () => {
    const invalidBridge = createDynamicToolBridge(
      makeContext({
        list: async () => [{ name: "invalid name with spaces", description: "x", inputSchema: {} }],
      }),
    );
    await expect(invalidBridge.list()).rejects.toThrow(/invalid descriptors/i);

    const duplicateBridge = createDynamicToolBridge(
      makeContext({
        list: async () => [makeDescriptor("dup"), makeDescriptor("dup")],
      }),
    );
    await expect(duplicateBridge.list()).rejects.toThrow(
      'Dynamic tool listing returned duplicate name "dup".',
    );

    const malformedBridge = createDynamicToolBridge(
      makeContext({
        call: async () => ({ content: [{ type: "text", text: 123 }] }),
      }),
    );
    await expect(malformedBridge.call("bad_tool", {})).rejects.toThrow(
      /Dynamic tool "bad_tool" returned an invalid result/,
    );

    const spyCall = vi.fn();
    const recursionBridge = createDynamicToolBridge(
      makeContext({ call: spyCall }),
    );
    await expect(recursionBridge.call("bb_run_code", {})).rejects.toThrow(
      "Recursive bb_run_code calls are not allowed.",
    );
    expect(spyCall).not.toHaveBeenCalled();

    const filtered = codeModeTools(recursionBridge, [
      makeDescriptor("allowed_tool"),
      makeDescriptor("bb_run_code"),
    ]);
    expect(Object.keys(filtered)).toEqual(["allowed_tool"]);
  });
});
