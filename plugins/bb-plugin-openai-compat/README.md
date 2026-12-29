# bb-plugin-openai-compat

Local OpenAI-compatible HTTP bridge for BB (`/v1/models`, `/v1/chat/completions`) so apps like **TinyCast** can talk to BB's models, BB memory (`bb memory`), and BB tools over standard OpenAI APIs.

## Quick setup (TinyCast)

1. Check the Base URL:
   ```sh
   bb openai-compat status
   ```
   Default local Base URL:
   ```text
   http://127.0.0.1:38886/api/v1/plugins/openai-compat/http/v1
   ```
2. Copy the Bearer API key:
   ```sh
   bb openai-compat token
   ```
3. In TinyCast, add an OpenAI-compatible provider with:
   - **Base URL**: `http://127.0.0.1:38886/api/v1/plugins/openai-compat/http/v1`
   - **API Key**: output of `bb openai-compat token`
   - **Models**: `gemini-4-neon`, `kimi-3.1`, `kimi-3.1-highspeed` (or any `<providerId>/<model>` shown by `bb openai-compat models`)

## Features

- **Streaming & non-streaming** `/v1/chat/completions` (`stream: true` emits real-time SSE chunks from BB `item/agentMessage/delta` events).
- **BB memory & tools**: runs in hidden BB threads (`proj_personal` by default) with `permissionMode: "auto"`.
- **Multi-turn warm session reuse**: follow-up turns in the same chat automatically continue the warm hidden BB thread without re-spawning; unrelated queries get a clean thread so context never leaks across quick actions.
- **Safe by default**: loopback-only (`allowRemote: false`) and constant-time Bearer token auth (`requireAuth: true`).
