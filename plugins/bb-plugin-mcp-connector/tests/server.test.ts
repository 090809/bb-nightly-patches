import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";

describe("BB plugin wiring", () => {
  it("registers all native tools for every provider", async () => {
    const tools = new Map<string, unknown>();
    let configure: (() => { tools: string[]; skills: string[] }) | undefined;
    let cli: { run(argv: string[], context: unknown): Promise<{ stdout?: string }> } | undefined;
    let dispose: (() => Promise<void>) | undefined;
    const settings = {
      get: vi.fn().mockResolvedValue({ servers: "[]", oauthState: undefined }),
      experimental_set: vi.fn().mockResolvedValue({}),
      onChange: vi.fn(),
    };
    const bb = {
      settings: { define: vi.fn(() => settings) },
      server: { loopbackBaseUrl: "http://127.0.0.1:38886" },
      http: { route: vi.fn() },
      cli: { register: vi.fn((registration) => { cli = registration; }) },
      agents: {
        registerTool: vi.fn((tool) => { tools.set(tool.name, tool); }),
        configure: vi.fn((callback) => { configure = callback; }),
      },
      onDispose: vi.fn((callback) => { dispose = callback; }),
      log: { error: vi.fn(), warn: vi.fn() },
    };
    await plugin(bb as unknown as BbPluginApi);

    expect([...tools.keys()].sort()).toEqual(["mcp_call_tool", "mcp_list_servers", "mcp_list_tools"]);
    expect(configure?.()).toEqual({
      tools: ["mcp_list_servers", "mcp_list_tools", "mcp_call_tool"],
      skills: ["mcp-connector"],
    });
    expect(cli).toBeDefined();
    const result = await cli!.run(["list", "--json"], {});
    expect(JSON.parse(result.stdout ?? "")).toEqual({ servers: [] });

    const addedStdio = await cli!.run([
      "add",
      "router",
      "--env",
      "ROUTER_HOST=192.0.2.1",
      "--description",
      "Example router",
      "--json",
      "--",
      "/Users/tester/mcp/router/run.sh",
      "--flag",
    ], {});
    expect(JSON.parse(addedStdio.stdout ?? "")).toEqual({
      id: "router",
      command: "/Users/tester/mcp/router/run.sh",
      args: ["--flag"],
      env: { ROUTER_HOST: "192.0.2.1" },
      description: "Example router",
      enabled: true,
    });
    await dispose?.();
  });
});
