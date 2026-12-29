# BB MCP Connector

MCP Connector connects remote Model Context Protocol servers to BB itself. Agents can use the same connection through Pi, Codex, Claude Code, and other BB providers instead of relying on each provider's MCP configuration.

The plugin exposes three native BB tools:

- `mcp_list_servers` shows configured servers and their connection state.
- `mcp_list_tools` reads remote tool names, schemas, annotations, and pagination cursors.
- `mcp_call_tool` invokes a remote tool and returns text, images, or structured content.

## Install

Requirements: BB 0.49 or newer and Node.js with npm.

```sh
npx -y npm@11.6.2 install
bb plugin install .
```

For development:

```sh
npx -y npm@11.6.2 install
npm test
npm run typecheck
bb plugin build
bb plugin install . --yes
```

The explicit npm version also works on machines whose default npm is too old for the current dependency tree.

## Connect Loop

```sh
bb mcp-connector add loop \
  --url https://chat.example.com/plugins/ru.loop.plugin.ai/mcp-server/mcp \
  --description "Loop corporate chat and collaboration"
bb mcp-connector login loop
```

`login` prints an authorization URL. Open it in the system browser and approve access. The OAuth callback returns to the local BB server, stores the tokens in BB's secret settings, and connects to Loop. The sign-in link expires after 10 minutes.

Check the connection and read the advertised tools:

```sh
bb mcp-connector list
bb mcp-connector tools loop --json
```

Call a tool from the shell when needed:

```sh
bb mcp-connector call loop get_me --args '{}' --json
```

Use the exact tool name from `tools loop` for other calls.

## CLI

```text
bb mcp-connector list [--json]
bb mcp-connector add <id> --url <url> [--header <NAME=VALUE>]... [--description <text>] [--json]
bb mcp-connector add <id> [--env <KEY=VALUE>]... [--cwd <dir>] [--description <text>] [--json] -- <command> [args...]
bb mcp-connector remove <id> [--json]
bb mcp-connector login <id> [--json]
bb mcp-connector logout <id> [--json]
bb mcp-connector tools <id> [--cursor <cursor>] [--json]
bb mcp-connector call <id> <tool> [--args <json-object>] [--json]
```

Server definitions are also editable in BB's plugin settings as a JSON array. Plain HTTP is accepted only for loopback servers. Remote servers must use HTTPS. Header values beginning with `!` execute a shell command at connection time and use its stdout as the header value.

## Agent workflow

An agent first calls `mcp_list_servers`, then `mcp_list_tools` for the relevant server. It passes the exact remote name and an object matching that tool's input schema to `mcp_call_tool`.

The plugin instructs agents not to send messages or change external state unless the user's current request explicitly asks for that action. Failed calls are not retried automatically because a state-changing tool may already have run.

## Storage and security

- Server URLs and descriptions are ordinary BB plugin settings.
- OAuth client registrations, discovery state, PKCE verifiers, access tokens, and refresh tokens are stored in one secret BB setting. BB keeps secret settings in a mode `0600` file.
- OAuth callbacks use a random state value and expire after 10 minutes.
- Logs and errors redact bearer tokens and common token fields.
- Agent text output is capped at 64,000 characters. Individual images are capped at 4 MB.
- Removing a server closes its session and deletes its saved OAuth state. Logout keeps the dynamic client registration but deletes tokens.

## Current scope

This release supports Streamable HTTP MCP servers (with optional OAuth or custom headers) and local stdio MCP servers (`command`, `args`, `env`, `cwd`). It does not yet support legacy SSE-only endpoints, resources, prompts, or sampling. Those features need separate handling and tests.

## Development

```sh
npm test
npm run typecheck
bb plugin types --check
bb plugin build
```

The code separates configuration validation, OAuth persistence, the MCP SDK driver, connection management, and result conversion. Unit tests use fake drivers and stores. The live check uses `bb mcp-connector` against a real MCP endpoint.
