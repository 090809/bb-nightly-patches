import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ConnectorOAuthProvider } from "./oauth.js";
import { isStdioServer, type ServerConfig } from "./config.js";

const execFileAsync = promisify(execFile);

export type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
export type McpCallResult = Awaited<ReturnType<Client["callTool"]>>;

export interface McpToolPage {
  tools: McpTool[];
  nextCursor?: string;
}

export interface McpConnection {
  listTools(cursor: string | undefined, signal?: AbortSignal): Promise<McpToolPage>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface LoginFlow {
  connection?: McpConnection;
  authorizationRequired: boolean;
  finish(code: string): Promise<McpConnection>;
}

export interface McpDriver {
  open(server: ServerConfig, provider: ConnectorOAuthProvider): Promise<McpConnection>;
  beginLogin(server: ServerConfig, provider: ConnectorOAuthProvider): Promise<LoginFlow>;
}

export async function resolveDynamicHeaders(
  headers: Record<string, string> | undefined,
): Promise<Record<string, string> | undefined> {
  if (headers === undefined) return undefined;
  const entries = Object.entries(headers);
  if (entries.length === 0) return undefined;
  const resolved: Record<string, string> = {};
  for (const [name, rawValue] of entries) {
    if (rawValue.startsWith("!")) {
      const command = rawValue.slice(1).trim();
      if (command === "") {
        throw new Error(`Header ${name} command cannot be empty`);
      }
      const { stdout } = await execFileAsync("/bin/sh", ["-c", command], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      });
      resolved[name] = stdout.replace(/[\r\n]+$/, "");
    } else {
      resolved[name] = rawValue;
    }
  }
  return resolved;
}

class SdkConnection implements McpConnection {
  constructor(
    private readonly client: Client,
    private readonly getStderrTail?: () => string,
  ) {}

  private augmentError(error: unknown): unknown {
    const tail = this.getStderrTail?.().trim();
    if (!tail || !(error instanceof Error) || error.message.includes(tail)) {
      return error;
    }
    const wrapped = new Error(`${error.message} (${tail})`);
    wrapped.name = error.name;
    return wrapped;
  }

  async listTools(cursor: string | undefined, signal?: AbortSignal): Promise<McpToolPage> {
    try {
      return await this.client.listTools(cursor === undefined ? undefined : { cursor }, {
        signal,
        timeout: 30_000,
      });
    } catch (error) {
      throw this.augmentError(error);
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    try {
      return await this.client.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout: 120_000,
        maxTotalTimeout: 120_000,
      });
    } catch (error) {
      throw this.augmentError(error);
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export class SdkMcpDriver implements McpDriver {
  private async httpTransport(
    server: ServerConfig & { url: string },
    provider: ConnectorOAuthProvider,
  ): Promise<StreamableHTTPClientTransport> {
    const headers = await resolveDynamicHeaders(server.headers);
    return new StreamableHTTPClientTransport(new URL(server.url), {
      authProvider: provider,
      ...(headers === undefined ? {} : { requestInit: { headers } }),
    });
  }

  private stdioTransport(server: ServerConfig & { command: string }): {
    transport: StdioClientTransport;
    getStderrTail: () => string;
  } {
    let stderrTail = "";
    const transport = new StdioClientTransport({
      command: server.command,
      ...(server.args === undefined ? {} : { args: server.args }),
      ...(server.env === undefined ? {} : { env: server.env }),
      ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    return {
      transport,
      getStderrTail: () => stderrTail,
    };
  }

  private client(): Client {
    return new Client(
      { name: "bb-mcp-connector", version: "0.1.0" },
      { capabilities: {} },
    );
  }

  private async connectClient(
    transport: Transport,
    getStderrTail?: () => string,
  ): Promise<McpConnection> {
    const client = this.client();
    try {
      await client.connect(transport);
      return new SdkConnection(client, getStderrTail);
    } catch (error) {
      await client.close().catch(() => undefined);
      const tail = getStderrTail?.().trim();
      if (tail && error instanceof Error && !error.message.includes(tail)) {
        const wrapped = new Error(`${error.message}: ${tail}`);
        wrapped.name = error.name;
        throw wrapped;
      }
      throw error;
    }
  }

  async open(server: ServerConfig, provider: ConnectorOAuthProvider): Promise<McpConnection> {
    if (isStdioServer(server)) {
      const { transport, getStderrTail } = this.stdioTransport(server);
      return await this.connectClient(transport, getStderrTail);
    }
    if (server.url === undefined) {
      throw new Error(`MCP server ${server.id} has neither url nor command`);
    }
    const transport = await this.httpTransport({ ...server, url: server.url }, provider);
    return await this.connectClient(transport);
  }

  async beginLogin(server: ServerConfig, provider: ConnectorOAuthProvider): Promise<LoginFlow> {
    if (isStdioServer(server)) {
      const connection = await this.open(server, provider);
      return {
        connection,
        authorizationRequired: false,
        finish: async () => {
          throw new Error("Stdio MCP servers do not use OAuth login");
        },
      };
    }
    if (server.url === undefined) {
      throw new Error(`MCP server ${server.id} has neither url nor command`);
    }
    const transport = await this.httpTransport({ ...server, url: server.url }, provider);
    const client = this.client();
    try {
      await client.connect(transport);
      return {
        connection: new SdkConnection(client),
        authorizationRequired: false,
        finish: async () => {
          throw new Error("This MCP server is already connected");
        },
      };
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) {
        await client.close().catch(() => undefined);
        throw error;
      }
    }
    return {
      authorizationRequired: true,
      finish: async (code: string) => {
        await transport.finishAuth(code);
        await transport.close().catch(() => undefined);
        return await this.open(server, provider);
      },
    };
  }
}
