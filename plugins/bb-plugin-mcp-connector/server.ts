import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isStdioServer, parseServers, serverTargetSummary, type ServerConfig } from "./src/config.js";
import { SdkMcpDriver } from "./src/driver.js";
import { ConnectorError, McpManager } from "./src/manager.js";
import { errorMessage, filterToolPage, formatToolPage, jsonText, toAgentResult } from "./src/result.js";
import { SerializedOAuthStore } from "./src/store.js";

const TOOL_NAMES = ["mcp_list_servers", "mcp_list_tools", "mcp_call_tool"] as const;

function cliFailure(error: unknown): never {
  if (error instanceof PluginCliError) throw error;
  if (error instanceof ConnectorError) {
    throw new PluginCliError(error.message, {
      code: error.code,
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    });
  }
  throw new PluginCliError(errorMessage(error), { code: "mcp_error" });
}

async function cliAction(action: () => Promise<PluginCliResult>): Promise<PluginCliResult> {
  try {
    return await action();
  } catch (error) {
    cliFailure(error);
  }
}

function output(json: boolean, value: unknown, text: string): PluginCliResult {
  return { exitCode: 0, stdout: `${json ? JSON.stringify(value, null, 2) : text}\n` };
}

async function agentAction<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw new Error(errorMessage(error));
  }
}

function parseCallArguments(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PluginCliError("--args must be valid JSON", { code: "invalid_arguments" });
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PluginCliError("--args must be a JSON object", { code: "invalid_arguments" });
  }
  return value as Record<string, unknown>;
}

function parseKeyValuePairs(
  entries: readonly string[] | undefined,
  flagName: string,
): Record<string, string> | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new PluginCliError(`${flagName} must use KEY=VALUE format`, { code: "invalid_arguments" });
    }
    const key = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1);
    if (key === "") {
      throw new PluginCliError(`${flagName} key cannot be empty`, { code: "invalid_arguments" });
    }
    result[key] = value;
  }
  return result;
}

function oauthPage(status: number, title: string, detail: string): Response {
  const escape = (value: string) => value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title></head><body style="font-family:system-ui;max-width:42rem;margin:15vh auto;padding:0 1.5rem"><h1>${escape(title)}</h1><p>${escape(detail)}</p></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "cache-control": "no-store",
      },
    },
  );
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    servers: {
      type: "string",
      label: "MCP servers (JSON)",
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, context) => {
        try {
          parseServers(value);
        } catch (error) {
          context.addIssue({ code: "custom", message: errorMessage(error) });
        }
      }),
      default: "[]",
    },
    oauthState: {
      type: "string",
      label: "OAuth state (managed by MCP Connector)",
      secret: true,
    },
  });

  const oauthStore = new SerializedOAuthStore(
    async () => (await settings.get()).oauthState,
    async (value) => await settings.experimental_set({ oauthState: value }),
  );
  const manager = new McpManager(
    {
      load: async () => parseServers((await settings.get()).servers),
      save: async (servers: ServerConfig[]) => {
        await settings.experimental_set({ servers: JSON.stringify(servers, null, 2) });
      },
    },
    oauthStore,
    new SdkMcpDriver(),
    () => `${bb.server.loopbackBaseUrl}/api/v1/plugins/mcp-connector/http/oauth/callback`,
  );
  await manager.initialize();

  settings.onChange((next, previous) => {
    if (next.servers === previous.servers) return;
    void manager.replaceServers(parseServers(next.servers)).catch((error) => {
      bb.log.error(`Could not apply MCP server settings: ${errorMessage(error)}`);
    });
  });

  bb.http.route("GET", "/oauth/callback", async (context) => {
    const url = new URL(context.req.url);
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (url.searchParams.has("error")) {
      return oauthPage(400, "Authorization was not completed", "Return to BB and start MCP Connector login again.");
    }
    if (state === null || code === null) {
      return oauthPage(400, "Invalid OAuth callback", "Return to BB and start MCP Connector login again.");
    }
    try {
      const serverId = await manager.completeLogin(state, code);
      return oauthPage(200, "MCP server connected", `${serverId} is authorized. You can close this page and return to BB.`);
    } catch (error) {
      bb.log.warn(`OAuth callback failed: ${errorMessage(error)}`);
      return oauthPage(400, "Authorization failed", "Return to BB and start MCP Connector login again.");
    }
  }, { auth: "none" });

  const jsonOption = { type: "boolean", description: "Print machine-readable JSON" } as const;
  bb.cli.register(defineCli({
    name: "mcp-connector",
    summary: "Connect HTTP and stdio MCP servers to BB agents",
    description: "Manage Streamable HTTP and stdio MCP servers, OAuth sign-in, and tool calls shared by every BB provider.",
    commands: {
      list: cliCommand({
        summary: "List configured MCP servers and connection state",
        options: { json: jsonOption },
        async run({ options }) {
          return await cliAction(async () => {
            const servers = await manager.listServers();
            const text = servers.length === 0
              ? "No MCP servers. Add one with bb mcp-connector add <id> --url <https-url> or -- <command> [args...]."
              : servers.map((server) => `${server.id}\t${server.connection}\t${serverTargetSummary(server)}`).join("\n");
            return output(options.json, { servers }, text);
          });
        },
      }),
      add: cliCommand({
        summary: "Add a Streamable HTTP or stdio MCP server",
        positionals: [{ name: "id", description: "Lowercase server id", required: true }],
        passthrough: true,
        options: {
          url: { type: "string", description: "HTTPS MCP endpoint; HTTP is loopback-only" },
          header: { type: "string", repeatable: true, description: "HTTP header in NAME=VALUE format (prefix value with ! to run a shell command)" },
          command: { type: "string", description: "Stdio executable path or command (or pass after --)" },
          arg: { type: "string", repeatable: true, description: "Stdio command argument (or pass after --)" },
          env: { type: "string", repeatable: true, description: "Stdio environment variable in KEY=VALUE format" },
          cwd: { type: "string", description: "Stdio working directory" },
          description: { type: "string", description: "What this MCP server offers" },
          json: jsonOption,
        },
        async run({ positionals, options, passthrough }) {
          return await cliAction(async () => {
            let command = options.command;
            let args = options.arg && options.arg.length > 0 ? [...options.arg] : undefined;
            if (passthrough.length > 0) {
              if (command !== undefined) {
                args = [...(args ?? []), ...passthrough];
              } else {
                command = passthrough[0];
                if (passthrough.length > 1 || (args && args.length > 0)) {
                  args = [...(args ?? []), ...passthrough.slice(1)];
                }
              }
            }
            const headers = parseKeyValuePairs(options.header, "--header");
            const env = parseKeyValuePairs(options.env, "--env");
            const server = await manager.addServer({
              id: positionals.id,
              ...(options.url === undefined ? {} : { url: options.url }),
              ...(headers === undefined ? {} : { headers }),
              ...(command === undefined ? {} : { command }),
              ...(args === undefined ? {} : { args }),
              ...(env === undefined ? {} : { env }),
              ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
              ...(options.description === undefined ? {} : { description: options.description }),
            });
            const nextStep = isStdioServer(server)
              ? `Added ${server.id} (stdio). Run bb mcp-connector tools ${server.id} to verify.`
              : `Added ${server.id}. Run bb mcp-connector login ${server.id}.`;
            return output(options.json, server, nextStep);
          });
        },
      }),
      remove: cliCommand({
        summary: "Remove an MCP server and its saved OAuth state",
        positionals: [{ name: "id", description: "Server id", required: true }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return await cliAction(async () => {
            await manager.removeServer(positionals.id);
            return output(options.json, { removed: positionals.id }, `Removed ${positionals.id}.`);
          });
        },
      }),
      login: cliCommand({
        summary: "Connect to an MCP server, starting OAuth when needed",
        positionals: [{ name: "id", description: "Server id", required: true }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return await cliAction(async () => {
            const result = await manager.beginLogin(positionals.id);
            const text = result.status === "connected"
              ? `${positionals.id} is connected.`
              : `Open this URL in your browser to authorize ${positionals.id}:\n${result.authorizationUrl}\nThe sign-in link expires in 10 minutes.`;
            return output(options.json, result, text);
          });
        },
      }),
      logout: cliCommand({
        summary: "Disconnect an MCP server and delete its saved tokens",
        positionals: [{ name: "id", description: "Server id", required: true }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return await cliAction(async () => {
            await manager.logout(positionals.id);
            return output(options.json, { loggedOut: positionals.id }, `Logged out of ${positionals.id}.`);
          });
        },
      }),
      tools: cliCommand({
        summary: "List tools advertised by an MCP server",
        positionals: [{ name: "id", description: "Server id", required: true }],
        options: {
          cursor: { type: "string", description: "Pagination cursor returned by the server" },
          query: { type: "string", description: "Case-insensitive substring filter on tool name, title, or description" },
          name: { type: "string", repeatable: true, split: ",", description: "Exact tool name to include (repeatable or comma-separated)" },
          compact: { type: "boolean", description: "Omit inputSchema and outputSchema from --json output" },
          json: jsonOption,
        },
        async run({ positionals, options }, context) {
          return await cliAction(async () => {
            const rawPage = await manager.listTools(positionals.id, options.cursor, context.signal);
            const page = filterToolPage(rawPage, {
              query: options.query,
              names: options.name,
              includeSchema: !options.compact,
            });
            const text = page.tools.map((tool) => `${tool.name}\t${tool.description ?? ""}`).join("\n");
            return output(options.json, page, text || "No matching tools.");
          });
        },
      }),
      call: cliCommand({
        summary: "Call an MCP tool with a JSON object of arguments",
        positionals: [
          { name: "id", description: "Server id", required: true },
          { name: "tool", description: "Exact MCP tool name", required: true },
        ],
        options: {
          args: { type: "string", default: "{}", description: "JSON object of tool arguments" },
          json: jsonOption,
        },
        async run({ positionals, options }, context) {
          return await cliAction(async () => {
            const result = await manager.callTool(
              positionals.id,
              positionals.tool,
              parseCallArguments(options.args),
              context.signal,
            );
            return output(options.json, result, jsonText(result));
          });
        },
      }),
    },
  }));

  bb.agents.registerTool({
    name: "mcp_list_servers",
    description: "List remote MCP servers configured in BB, their availability, and connection state. Works across BB agent providers.",
    presentation: { label: { pending: "Listing MCP servers", completed: "Listed MCP servers" } },
    parameters: z.object({}).strict(),
    async execute() {
      return await agentAction(async () => jsonText({ servers: await manager.listServers() }));
    },
  });

  bb.agents.registerTool({
    name: "mcp_list_tools",
    description: "List tools and input schemas from a configured MCP server. Supports optional query/names filtering and includeSchema=false for a compact catalog. Always returns valid JSON.",
    presentation: { label: { pending: "Listing remote MCP tools", completed: "Listed remote MCP tools" } },
    parameters: z.object({
      server: z.string().min(1).describe("Configured MCP server id"),
      cursor: z.string().optional().describe("Optional nextCursor from an earlier response"),
      query: z.string().optional().describe("Optional case-insensitive substring filter on tool name, title, or description"),
      names: z.array(z.string().min(1)).optional().describe("Optional exact tool names to include"),
      includeSchema: z.boolean().optional().describe("Include inputSchema and outputSchema (default true). Set false for a compact catalog of names, descriptions, and annotations."),
    }).strict(),
    async execute({ server, cursor, query, names, includeSchema }, context) {
      return await agentAction(async () => {
        const page = await manager.listTools(server, cursor, context.signal);
        return formatToolPage(page, { query, names, includeSchema });
      });
    },
  });

  bb.agents.registerTool({
    name: "mcp_call_tool",
    description: "Call a tool on a configured MCP server. Inspect its schema with mcp_list_tools first. Remote tools can send messages or change external state.",
    instructions: "Use MCP read and search tools when relevant. Call tools that send messages or change external state only when the user's current message explicitly requests that specific action. Do not retry a failed state-changing call unless the user asks.",
    presentation: { label: { pending: "Calling remote MCP tool", completed: "Called remote MCP tool" } },
    parameters: z.object({
      server: z.string().min(1).describe("Configured MCP server id"),
      tool: z.string().min(1).describe("Exact tool name returned by mcp_list_tools"),
      arguments: z.record(z.string(), z.unknown()).describe("Arguments matching the remote tool input schema"),
    }).strict(),
    async execute({ server, tool, arguments: args }, context) {
      return await agentAction(async () => {
        const result = await manager.callTool(server, tool, args, context.signal);
        return toAgentResult(result);
      });
    },
  });

  bb.agents.configure(() => ({
    tools: [...TOOL_NAMES],
    skills: ["mcp-connector"],
  }));

  bb.onDispose(async () => {
    await manager.dispose();
  });
}
