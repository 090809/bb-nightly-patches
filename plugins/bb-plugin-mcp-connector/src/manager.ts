import {
  isSameServerConfig,
  parseServers,
  serverConfigSchema,
  type ServerConfig,
  type ServerConfigInput,
} from "./config.js";
import { ConnectorOAuthProvider } from "./oauth.js";
import type { McpCallResult, McpConnection, McpDriver, McpToolPage } from "./driver.js";
import type { ConfigStore, OAuthStore } from "./store.js";

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export interface ServerStatus {
  id: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  description?: string;
  enabled: boolean;
  connection: "connected" | "connecting" | "authorization-pending" | "disconnected";
  hasTokens: boolean;
}

export type LoginResult =
  | { status: "connected"; serverId: string }
  | { status: "authorization_required"; serverId: string; authorizationUrl: string };

interface PendingLogin {
  serverId: string;
  state: string;
  authorizationUrl: string;
  expiresAt: number;
  finish(code: string): Promise<McpConnection>;
}

export class McpManager {
  private servers: ServerConfig[] = [];
  private readonly sessions = new Map<string, McpConnection>();
  private readonly connecting = new Map<string, Promise<McpConnection>>();
  private readonly pendingLogins = new Map<string, PendingLogin>();
  private readonly states = new Map<string, string>();
  private disposing = false;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly oauthStore: OAuthStore,
    private readonly driver: McpDriver,
    private readonly callbackUrl: () => string,
  ) {}

  async initialize(): Promise<void> {
    this.disposing = false;
    this.servers = await this.configStore.load();
  }

  async replaceServers(input: ServerConfigInput[]): Promise<void> {
    const next = parseServers(input);
    const previous = new Map(this.servers.map((server) => [server.id, server]));
    this.servers = next;
    const byId = new Map(next.map((server) => [server.id, server]));
    const ids = new Set([...this.sessions.keys(), ...this.pendingLogins.keys()]);
    await Promise.all(
      [...ids].map(async (id) => {
        const server = byId.get(id);
        const before = previous.get(id);
        const unchanged = server !== undefined && before !== undefined &&
          server.enabled && isSameServerConfig(before, server);
        if (unchanged) return;
        await this.closeServer(id);
      }),
    );
  }

  async addServer(input: ServerConfigInput): Promise<ServerConfig> {
    const parsed = serverConfigSchema.parse(input);
    if (this.servers.some((server) => server.id === parsed.id)) {
      throw new ConnectorError(`MCP server ${parsed.id} already exists`, "already_exists");
    }
    const next = [...this.servers, parsed];
    await this.configStore.save(next);
    this.servers = next;
    return parsed;
  }

  async removeServer(serverId: string): Promise<void> {
    this.requireServer(serverId);
    const next = this.servers.filter((server) => server.id !== serverId);
    await this.configStore.save(next);
    this.servers = next;
    await this.closeServer(serverId);
    await this.oauthStore.clear(serverId);
  }

  async listServers(): Promise<ServerStatus[]> {
    return await Promise.all(
      this.servers.map(async (server) => ({
        ...server,
        connection: this.sessions.has(server.id)
          ? "connected"
          : this.connecting.has(server.id)
            ? "connecting"
            : this.pendingLogins.has(server.id)
              ? "authorization-pending"
              : "disconnected",
        hasTokens: await this.oauthStore.hasTokens(server.id),
      })),
    );
  }

  async beginLogin(serverId: string): Promise<LoginResult> {
    const server = this.requireServer(serverId);
    await this.closeServer(serverId);
    let authorizationUrl: string | undefined;
    let state: string | undefined;
    const provider = new ConnectorOAuthProvider(
      serverId,
      this.oauthStore,
      this.callbackUrl(),
      (url) => {
        authorizationUrl = url.toString();
      },
      (value) => {
        state = value;
        this.states.set(value, serverId);
      },
    );
    try {
      const flow = await this.driver.beginLogin(server, provider);
      if (flow.connection !== undefined) {
        this.sessions.set(serverId, flow.connection);
        if (state !== undefined) this.states.delete(state);
        return { status: "connected", serverId };
      }
      if (!flow.authorizationRequired || authorizationUrl === undefined || state === undefined) {
        throw new Error("MCP authorization did not produce a complete sign-in request");
      }
      this.pendingLogins.set(serverId, {
        serverId,
        state,
        authorizationUrl,
        expiresAt: Date.now() + 10 * 60_000,
        finish: flow.finish,
      });
      return {
        status: "authorization_required",
        serverId,
        authorizationUrl,
      };
    } catch (error) {
      if (state !== undefined) this.states.delete(state);
      throw error;
    }
  }

  async completeLogin(state: string, code: string): Promise<string> {
    const serverId = this.states.get(state);
    if (serverId === undefined) {
      throw new ConnectorError("Unknown or expired OAuth state", "invalid_oauth_state", "Start login again");
    }
    const pending = this.pendingLogins.get(serverId);
    this.states.delete(state);
    this.pendingLogins.delete(serverId);
    if (pending === undefined || pending.state !== state || pending.expiresAt < Date.now()) {
      throw new ConnectorError("OAuth sign-in expired", "invalid_oauth_state", "Start login again");
    }
    if (code.trim() === "") {
      throw new ConnectorError("OAuth callback did not include an authorization code", "invalid_oauth_callback");
    }
    const connection = await pending.finish(code);
    this.sessions.set(serverId, connection);
    return serverId;
  }

  async logout(serverId: string): Promise<void> {
    this.requireServer(serverId);
    await this.closeServer(serverId);
    await this.oauthStore.update(serverId, (session) => {
      const next = { ...session };
      delete next.tokens;
      delete next.codeVerifier;
      return next;
    });
  }

  async listTools(serverId: string, cursor: string | undefined, signal?: AbortSignal): Promise<McpToolPage> {
    const connection = await this.ensureConnection(serverId);
    try {
      return await connection.listTools(cursor, signal);
    } catch (error) {
      await this.dropSession(serverId, connection);
      throw this.operationError(serverId, error);
    }
  }

  async callTool(
    serverId: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    const connection = await this.ensureConnection(serverId);
    try {
      // Do not retry calls automatically: the remote tool may have changed state.
      return await connection.callTool(name, args, signal);
    } catch (error) {
      await this.dropSession(serverId, connection);
      throw this.operationError(serverId, error);
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const ids = new Set([...this.sessions.keys(), ...this.pendingLogins.keys()]);
    await Promise.all([...ids].map((id) => this.closeServer(id)));
  }

  private operationError(serverId: string, error: unknown): unknown {
    if (error instanceof Error && error.name === "UnauthorizedError") {
      return new ConnectorError(
        `MCP server ${serverId} needs authorization`,
        "authorization_required",
        `Run bb mcp-connector login ${serverId}`,
      );
    }
    return error;
  }

  private requireServer(serverId: string): ServerConfig {
    const server = this.servers.find((candidate) => candidate.id === serverId);
    if (server === undefined) {
      throw new ConnectorError(
        `No MCP server named ${serverId}`,
        "not_found",
        "Run bb mcp-connector list to see configured servers",
      );
    }
    if (!server.enabled) {
      throw new ConnectorError(`MCP server ${serverId} is disabled`, "disabled");
    }
    return server;
  }

  private async ensureConnection(serverId: string): Promise<McpConnection> {
    const existing = this.sessions.get(serverId);
    if (existing !== undefined) return existing;
    const pending = this.connecting.get(serverId);
    if (pending !== undefined) return await pending;
    const server = this.requireServer(serverId);
    const provider = new ConnectorOAuthProvider(
      serverId,
      this.oauthStore,
      this.callbackUrl(),
      () => undefined,
      () => undefined,
    );
    const operation = this.driver.open(server, provider);
    this.connecting.set(serverId, operation);
    try {
      const connection = await operation;
      const current = this.servers.find((candidate) => candidate.id === serverId);
      if (this.disposing || current === undefined || !current.enabled || !isSameServerConfig(current, server)) {
        await connection.close().catch(() => undefined);
        throw new ConnectorError("MCP connection closed because its configuration changed", "connection_stale");
      }
      this.sessions.set(serverId, connection);
      return connection;
    } catch (error) {
      if (error instanceof Error && error.name === "UnauthorizedError") {
        throw new ConnectorError(
          `MCP server ${serverId} needs authorization`,
          "authorization_required",
          `Run bb mcp-connector login ${serverId}`,
        );
      }
      throw error;
    } finally {
      this.connecting.delete(serverId);
    }
  }

  private async dropSession(serverId: string, connection: McpConnection): Promise<void> {
    if (this.sessions.get(serverId) !== connection) return;
    this.sessions.delete(serverId);
    await connection.close().catch(() => undefined);
  }

  private async closeServer(serverId: string): Promise<void> {
    const pending = this.pendingLogins.get(serverId);
    if (pending !== undefined) this.states.delete(pending.state);
    this.pendingLogins.delete(serverId);
    const session = this.sessions.get(serverId);
    this.sessions.delete(serverId);
    if (session !== undefined) await session.close().catch(() => undefined);
  }
}
