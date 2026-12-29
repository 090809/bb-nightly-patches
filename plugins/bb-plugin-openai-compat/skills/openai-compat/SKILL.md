---
name: openai-compat
description: "Configure, inspect, and troubleshoot the local OpenAI-compatible HTTP API bridge (bb-plugin-openai-compat) that exposes BB models, tools, and BB memory to external clients like TinyCast."
---

# OpenAI Compat (`bb openai-compat`)

`bb-plugin-openai-compat` mounts a local OpenAI-compatible HTTP surface directly inside the BB server at:

```text
http://127.0.0.1:<bb-port>/api/v1/plugins/openai-compat/http/v1
```

It exposes:
- `GET /v1/models` — configured model aliases (`gemini-4-neon`, `kimi-3.1`, `kimi-3.1-highspeed`) plus enabled BB provider models (`<providerId>/<model>`).
- `POST /v1/chat/completions` — standard OpenAI chat completions with both non-streaming JSON and SSE (`stream: true`) responses.
- `GET /v1/health` — quick health and warm-session check.

Each request runs in a hidden BB thread (`visibility: "hidden"`) inside the configured target project (default: `proj_personal`), so the model automatically gets BB memory (`bb memory search/get/add/update`), skills, and BB tools under the configured `permissionMode` (default: `auto`, evaluated by Auto-Reviewer). Multi-turn conversations whose message prefix matches a warm session reuse the same hidden thread automatically.

## CLI commands

- `bb openai-compat status [--json]` — print the exact Base URL, auth mode, project, permission mode, aliases, and active warm sessions.
- `bb openai-compat token [--rotate] [--json]` — print (or rotate) the Bearer API key to paste into TinyCast or any OpenAI-compatible client.
- `bb openai-compat models [--json]` — list every OpenAI model ID exposed at `/v1/models` and its underlying BB `(providerId, model)`.
- `bb openai-compat reset [--json]` — archive and stop all warm hidden worker threads immediately.
- `bb openai-compat test [--model <id>] [--prompt <text>] [--json]` — run a live completion check against a BB model.

## Settings (`bb plugin config openai-compat`)

- `project` — target project ID for hidden threads (defaults to `proj_personal`).
- `defaultModel` — fallback alias or `<providerId>/<model>` (default: `gemini-4-neon`).
- `modelAliases` — JSON object mapping short OpenAI model names to `{ providerId, model, reasoningLevel? }`.
- `permissionMode` — `auto` (default), `accept-edits`, or `full`.
- `keepWarmSessions` — reuse hidden threads when incoming `messages[]` continues a previous turn (default: `true`).
- `idleTimeoutMinutes` — idle TTL before warm hidden threads are archived and stopped (default: `30`).
- `turnTimeoutSeconds` — per-turn timeout (default: `180`).
- `allowRemote` — reject non-loopback / proxied requests when `false` (default: `false`).
- `requireAuth` — require `Authorization: Bearer <token>` or `X-Api-Key` (default: `true`).
- `apiKey` — optional custom secret API key (otherwise uses `bb plugin token openai-compat`).
- `exposeAllProviderModels` — include cached `<providerId>/<model>` entries from all enabled providers in `/v1/models` (default: `true`).
