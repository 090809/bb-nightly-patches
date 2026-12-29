import { describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../src/config.js";
import type { LoginFlow, McpCallResult, McpConnection, McpDriver } from "../src/driver.js";
import { McpManager } from "../src/manager.js";
import type { ConfigStore } from "../src/store.js";
import { MemoryOAuthStore } from "./helpers.js";

const loop: ServerConfig = { id: "loop", url: "https://loop.example.com/mcp", enabled: true };

class MemoryConfigStore implements ConfigStore {
  constructor(public servers: ServerConfig[]) {}
  async load(): Promise<ServerConfig[]> { return this.servers; }
  async save(servers: ServerConfig[]): Promise<void> { this.servers = servers; }
}

class FakeConnection implements McpConnection {
  closed = false;
  calls = 0;
  failCall = false;

  async listTools(cursor: string | undefined) {
    return {
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" as const } }],
      ...(cursor === undefined ? { nextCursor: "next" } : {}),
    };
  }

  async callTool(): Promise<McpCallResult> {
    this.calls += 1;
    if (this.failCall) throw new Error("connection lost after send");
    return { content: [{ type: "text", text: "ok" }] };
  }

  async close(): Promise<void> { this.closed = true; }
}

class FakeDriver implements McpDriver {
  opens = 0;
  readonly connections: FakeConnection[] = [];
  openDelay = 0;

  async open(): Promise<FakeConnection> {
    this.opens += 1;
    if (this.openDelay > 0) await new Promise((resolve) => setTimeout(resolve, this.openDelay));
    const connection = new FakeConnection();
    this.connections.push(connection);
    return connection;
  }

  async beginLogin(): Promise<LoginFlow> {
    throw new Error("not needed");
  }
}

async function setup(driver: McpDriver = new FakeDriver()) {
  const config = new MemoryConfigStore([loop]);
  const oauth = new MemoryOAuthStore();
  const manager = new McpManager(config, oauth, driver, () => "http://127.0.0.1:38886/callback");
  await manager.initialize();
  return { config, oauth, manager };
}

describe("McpManager", () => {
  it("shares one connection between concurrent discoveries", async () => {
    const driver = new FakeDriver();
    driver.openDelay = 5;
    const { manager } = await setup(driver);
    const [first, second] = await Promise.all([
      manager.listTools("loop", undefined),
      manager.listTools("loop", "next"),
    ]);
    expect(driver.opens).toBe(1);
    expect(first.nextCursor).toBe("next");
    expect(second.tools[0]?.name).toBe("search");
  });

  it("does not retry a state-changing call after a transport failure", async () => {
    const driver = new FakeDriver();
    const { manager } = await setup(driver);
    await manager.listTools("loop", undefined);
    driver.connections[0]!.failCall = true;
    await expect(manager.callTool("loop", "send", {})).rejects.toThrow("connection lost");
    expect(driver.opens).toBe(1);
    expect(driver.connections[0]!.calls).toBe(1);
    expect((await manager.listServers())[0]?.connection).toBe("disconnected");
  });

  it("closes a connection that finishes after plugin disposal", async () => {
    const driver = new FakeDriver();
    driver.openDelay = 10;
    const { manager } = await setup(driver);
    const pending = manager.listTools("loop", undefined);
    await manager.dispose();
    await expect(pending).rejects.toThrow(/configuration changed/);
    expect(driver.connections[0]!.closed).toBe(true);
  });

  it("closes a session when the server URL changes", async () => {
    const driver = new FakeDriver();
    const { manager } = await setup(driver);
    await manager.listTools("loop", undefined);
    await manager.replaceServers([{ ...loop, url: "https://new.example.com/mcp" }]);
    expect(driver.connections[0]!.closed).toBe(true);
    expect((await manager.listServers())[0]?.url).toBe("https://new.example.com/mcp");
  });

  it("completes OAuth only with the expected state", async () => {
    const connection = new FakeConnection();
    const driver: McpDriver = {
      open: vi.fn(),
      beginLogin: async (_server, provider) => {
        const state = provider.state();
        await provider.redirectToAuthorization(new URL(`https://login.example.com/authorize?state=${state}`));
        return {
          authorizationRequired: true,
          finish: async (code) => {
            expect(code).toBe("code");
            await provider.saveTokens({ access_token: "secret", token_type: "Bearer" });
            return connection;
          },
        };
      },
    };
    const { manager } = await setup(driver);
    const login = await manager.beginLogin("loop");
    expect(login.status).toBe("authorization_required");
    await expect(manager.completeLogin("wrong", "code")).rejects.toThrow(/Unknown or expired/);
    const state = providerState(login);
    await expect(manager.completeLogin(state, "code")).resolves.toBe("loop");
    expect((await manager.listServers())[0]).toMatchObject({ connection: "connected", hasTokens: true });
  });

  it("removes configuration and OAuth state together", async () => {
    const driver = new FakeDriver();
    const { manager, oauth } = await setup(driver);
    await oauth.update("loop", (session) => ({ ...session, tokens: { access_token: "secret", token_type: "Bearer" } }));
    await manager.removeServer("loop");
    expect(await manager.listServers()).toEqual([]);
    expect(await oauth.read("loop")).toEqual({});
  });
});

function providerState(login: { status: string; authorizationUrl?: string }): string {
  if (login.authorizationUrl === undefined) throw new Error("missing authorization URL");
  return new URL(login.authorizationUrl).searchParams.get("state") ?? "";
}
