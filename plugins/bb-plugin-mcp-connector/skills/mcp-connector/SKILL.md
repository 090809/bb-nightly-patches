---
name: mcp-connector
description: Use HTTP and stdio MCP servers configured in BB when a task needs an external service that is not exposed directly by the current provider. Discover servers and tools, then call them through the provider-independent mcp_* tools.
---

# MCP Connector

Use `mcp_list_servers` to find configured server ids. Use `mcp_list_tools` with one id to inspect exact tool names, input schemas, annotations, and pagination cursors. Pass those names and schemas to `mcp_call_tool`.

For large MCP servers (e.g. `loop`), keep discovery compact:
- Use `{"server":"loop","includeSchema":false}` to browse tool names and descriptions first, or pass `query` / `names` (e.g. `{"server":"loop","query":"post"}` or `{"server":"loop","names":["read_post","create_post"]}`) to fetch only the relevant schemas.
- `mcp_list_tools` always returns valid JSON (even if an oversized catalog must be truncated on whole-tool boundaries).
- The CLI supports the same filters: `bb mcp-connector tools <id> [--query <text>] [--name <tool>] [--compact] [--json]`.

Read-only discovery does not need extra confirmation. Before a tool sends a message or changes external state, the user's current message must explicitly request that action. Do not retry a failed state-changing call automatically because the remote side may already have applied it.

If an HTTP server requires authorization, tell the user to run `bb mcp-connector login <server-id>`. The command returns a browser URL and finishes through BB's OAuth callback. Stdio servers spawn their configured local command automatically on first use.

Example discovery sequence:

1. `mcp_list_servers` with `{}`.
2. `mcp_list_tools` with `{"server":"loop","includeSchema":false}` or `{"server":"loop","query":"post"}`.
3. `mcp_call_tool` with `{"server":"loop","tool":"<exact-name>","arguments":{...}}`.
