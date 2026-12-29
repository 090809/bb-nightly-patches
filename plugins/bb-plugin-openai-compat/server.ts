import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type { Context } from "hono";
import { z } from "zod";
import { authorizeRequest } from "./src/auth.js";
import {
  DEFAULT_MODEL_ALIASES_JSON,
  DEFAULT_PROJECT_ID,
  parseModelAliases,
  resolveModelTarget,
  validateModelAliasesJson,
  type DiscoveredProviderModel,
  type OpenAiCompatSettings,
  type PermissionModeOption,
} from "./src/config.js";
import {
  chatCompletionRequestSchema,
  createCompletionId,
  formatChatCompletion,
  formatChatCompletionChunk,
  formatSseData,
  normalizeConversation,
  openAiErrorResponse,
  SSE_DONE,
} from "./src/openai-protocol.js";
import {
  OPENAI_COMPAT_INSTRUCTIONS,
  OPENAI_COMPAT_ROLE,
  OpenAiCompatRunner,
} from "./src/runner.js";

const SWEEP_INTERVAL_MS = 60_000;
const MODEL_CREATED_EPOCH = 1767225600; // 2026-01-01T00:00:00Z

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function corsPreflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Api-Key",
      "Access-Control-Max-Age": "600",
    },
  });
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    project: {
      type: "project",
      label: "Target project (defaults to Personal)",
    },
    defaultModel: {
      type: "string",
      label: "Default model alias or provider/model",
      default: "gemini-4-neon",
    },
    modelAliases: {
      type: "string",
      label: "Model aliases (JSON map of alias -> { providerId, model, reasoningLevel? })",
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, ctx) => {
        if (value.trim().length === 0) return;
        const result = validateModelAliasesJson(value);
        if (!result.ok) {
          ctx.addIssue({
            code: "custom",
            message: result.error,
          });
        }
      }),
      default: DEFAULT_MODEL_ALIASES_JSON,
    },
    permissionMode: {
      type: "select",
      label: "Worker thread permission mode",
      options: ["auto", "accept-edits", "full"],
      experimental_optionLabels: {
        auto: "Auto (use Auto-Reviewer)",
        "accept-edits": "Accept edits",
        full: "Full access",
      },
      default: "auto",
    },
    keepWarmSessions: {
      type: "boolean",
      label: "Keep warm sessions for multi-turn follow-ups",
      default: true,
    },
    idleTimeoutMinutes: {
      type: "number",
      label: "Warm session idle TTL (minutes)",
      experimental_schema: z.number().int().min(1).max(720),
      default: 30,
    },
    turnTimeoutSeconds: {
      type: "number",
      label: "Turn timeout (seconds)",
      experimental_schema: z.number().int().min(15).max(900),
      default: 180,
    },
    allowRemote: {
      type: "boolean",
      label: "Allow non-loopback requests",
      default: false,
    },
    requireAuth: {
      type: "boolean",
      label: "Require Bearer API key",
      default: true,
    },
    apiKey: {
      type: "string",
      label: "Custom Bearer API key (optional; defaults to BB plugin token)",
      secret: true,
    },
    exposeAllProviderModels: {
      type: "boolean",
      label: "List all enabled BB provider models in /v1/models",
      default: true,
    },
  });

  const runner = new OpenAiCompatRunner(() => bb.sdk, bb.log);

  async function readConfig(): Promise<OpenAiCompatSettings> {
    const raw = await settings.get();
    const permissionMode: PermissionModeOption =
      raw.permissionMode === "accept-edits" || raw.permissionMode === "full"
        ? raw.permissionMode
        : "auto";
    return {
      projectId:
        typeof raw.project === "string" && raw.project.trim().length > 0
          ? raw.project.trim()
          : DEFAULT_PROJECT_ID,
      defaultModel: raw.defaultModel.trim() || "gemini-4-neon",
      modelAliases: parseModelAliases(raw.modelAliases),
      permissionMode,
      keepWarmSessions: raw.keepWarmSessions,
      idleTimeoutMinutes: raw.idleTimeoutMinutes,
      turnTimeoutSeconds: raw.turnTimeoutSeconds,
      allowRemote: raw.allowRemote,
      requireAuth: raw.requireAuth,
      apiKey:
        typeof raw.apiKey === "string" && raw.apiKey.trim().length > 0
          ? raw.apiKey.trim()
          : null,
      exposeAllProviderModels: raw.exposeAllProviderModels,
    };
  }

  async function getExpectedTokens(cfg: OpenAiCompatSettings): Promise<string[]> {
    const tokens: string[] = [];
    if (cfg.apiKey) {
      tokens.push(cfg.apiKey);
    }
    try {
      const pluginToken = await bb.sdk.plugins.token({ pluginId: bb.pluginId });
      if (pluginToken.token.trim().length > 0) {
        tokens.push(pluginToken.token.trim());
      }
    } catch (error) {
      bb.log.warn(
        `Failed to fetch BB plugin token: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return tokens;
  }

  async function listAvailableModels(cfg: OpenAiCompatSettings): Promise<{
    knownProviders: Set<string>;
    discoveredModels: DiscoveredProviderModel[];
    openAiModels: Array<{
      id: string;
      object: "model";
      created: number;
      owned_by: string;
      bb_provider_id: string;
      bb_model: string;
      is_alias: boolean;
    }>;
  }> {
    const knownProviders = new Set<string>();
    const discoveredModels: DiscoveredProviderModel[] = [];

    for (const entry of Object.values(cfg.modelAliases)) {
      knownProviders.add(entry.providerId);
    }

    try {
      const providers = await bb.sdk.providers.list();
      for (const provider of providers) {
        knownProviders.add(provider.id);
      }

      if (cfg.exposeAllProviderModels) {
        const modelResults = await Promise.allSettled(
          providers.map(async (provider) => {
            const opts = await bb.sdk.providers.models({
              providerId: provider.id,
              preferCached: true,
            });
            return { provider, opts };
          }),
        );

        for (const result of modelResults) {
          if (result.status !== "fulfilled") continue;
          const { provider, opts } = result.value;
          for (const modelEntry of opts.models) {
            const modelId = modelEntry.model?.trim() || modelEntry.id?.trim();
            if (!modelId) continue;
            discoveredModels.push({
              id: `${provider.id}/${modelId}`,
              providerId: provider.id,
              model: modelId,
              ownedBy: `bb:${provider.id}`,
            });
          }
        }
      }
    } catch (error) {
      bb.log.warn(
        `Failed to list BB providers/models (falling back to configured aliases): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const seen = new Set<string>();
    const openAiModels: Array<{
      id: string;
      object: "model";
      created: number;
      owned_by: string;
      bb_provider_id: string;
      bb_model: string;
      is_alias: boolean;
    }> = [];

    // Aliases first so TinyCast pickers show preferred short names at the top.
    for (const [alias, entry] of Object.entries(cfg.modelAliases)) {
      if (seen.has(alias)) continue;
      seen.add(alias);
      openAiModels.push({
        id: alias,
        object: "model",
        created: MODEL_CREATED_EPOCH,
        owned_by: `bb:${entry.providerId}`,
        bb_provider_id: entry.providerId,
        bb_model: entry.model,
        is_alias: true,
      });
    }

    for (const discovered of discoveredModels) {
      if (seen.has(discovered.id)) continue;
      seen.add(discovered.id);
      openAiModels.push({
        id: discovered.id,
        object: "model",
        created: MODEL_CREATED_EPOCH,
        owned_by: discovered.ownedBy,
        bb_provider_id: discovered.providerId,
        bb_model: discovered.model,
        is_alias: false,
      });
    }

    return { knownProviders, discoveredModels, openAiModels };
  }

  async function checkAuth(
    context: Context,
    cfg: OpenAiCompatSettings,
  ): Promise<Response | null> {
    const expectedTokens = cfg.requireAuth ? await getExpectedTokens(cfg) : [];
    const auth = authorizeRequest({
      headers: context.req.raw.headers,
      allowRemote: cfg.allowRemote,
      requireAuth: cfg.requireAuth,
      expectedTokens,
    });
    if (auth.ok) {
      return null;
    }
    return openAiErrorResponse(
      auth.status ?? 401,
      auth.message ?? "Unauthorized",
      auth.status === 403 ? "permission_error" : "authentication_error",
      auth.code ?? "invalid_api_key",
    );
  }

  // Inject OpenAI-compat assistant guidance into hidden worker threads spawned by this plugin.
  bb.agents.configure((context) => {
    if (context.pluginMetadata.role !== OPENAI_COMPAT_ROLE) {
      return { tools: [], skills: [] };
    }
    return {
      tools: [],
      skills: [],
      instructions: OPENAI_COMPAT_INSTRUCTIONS,
    };
  });

  // Subscribe to thread events and settlement for real-time SSE streaming.
  bb.events.on("experimental_thread.events", ({ thread }) => {
    runner.onThreadEvents(thread.id);
  });

  bb.events.on("experimental_thread.settled", (event) => {
    switch (event.outcome) {
      case "completed":
        runner.onThreadSettled({
          threadId: event.thread.id,
          outcome: "completed",
          lastAssistantText: event.lastAssistantText,
        });
        return;
      case "failed":
        runner.onThreadSettled({
          threadId: event.thread.id,
          outcome: "failed",
          error: event.error,
        });
        return;
      case "cancelled":
        runner.onThreadSettled({
          threadId: event.thread.id,
          outcome: "cancelled",
          error: "Queued turn was cancelled.",
        });
        return;
      case "archived":
        runner.onThreadSettled({
          threadId: event.thread.id,
          outcome: "archived",
          error: "Worker thread was archived before completion.",
        });
        return;
      case "deleted":
        runner.onThreadSettled({
          threadId: event.thread.id,
          outcome: "deleted",
          error: "Worker thread was deleted before completion.",
        });
        return;
    }
  });

  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    runner.onInteractionPending({
      threadId: thread.id,
      kind: interaction.payload.kind,
      title: interaction.id,
    });
  });

  // HTTP surface under /api/v1/plugins/openai-compat/http/v1/*
  bb.http.route("OPTIONS", "/v1/models", () => corsPreflightResponse(), {
    auth: "none",
  });
  bb.http.route(
    "OPTIONS",
    "/v1/chat/completions",
    () => corsPreflightResponse(),
    { auth: "none" },
  );

  bb.http.route(
    "GET",
    "/v1/health",
    async (c) => {
      const cfg = await readConfig();
      const denied = await checkAuth(c, cfg);
      if (denied) return denied;
      return c.json({
        ok: true,
        plugin: bb.pluginId,
        defaultModel: cfg.defaultModel,
        warmSessions: runner.listWarmSessions().length,
      });
    },
    { auth: "none" },
  );

  bb.http.route(
    "GET",
    "/v1/models",
    async (c) => {
      const cfg = await readConfig();
      const denied = await checkAuth(c, cfg);
      if (denied) return denied;

      const { openAiModels } = await listAvailableModels(cfg);
      return new Response(
        JSON.stringify({
          object: "list",
          data: openAiModels.map((m) => ({
            id: m.id,
            object: m.object,
            created: m.created,
            owned_by: m.owned_by,
          })),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        },
      );
    },
    { auth: "none" },
  );

  bb.http.route(
    "POST",
    "/v1/chat/completions",
    async (c) => {
      const cfg = await readConfig();
      const denied = await checkAuth(c, cfg);
      if (denied) return denied;

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return openAiErrorResponse(
          400,
          "Request body must be valid JSON.",
          "invalid_request_error",
          "invalid_json",
        );
      }

      const parsed = chatCompletionRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        return openAiErrorResponse(
          400,
          `${path}${issue?.message ?? "Invalid chat completion request."}`,
          "invalid_request_error",
          "invalid_request",
        );
      }

      const request = parsed.data;
      const conversation = normalizeConversation(request.messages);
      if (conversation.turns.length === 0) {
        return openAiErrorResponse(
          400,
          "messages must include at least one non-system user message.",
          "invalid_request_error",
          "missing_user_message",
        );
      }

      const { knownProviders, discoveredModels, openAiModels } =
        await listAvailableModels(cfg);
      const target = resolveModelTarget({
        requestedModel: request.model,
        defaultModel: cfg.defaultModel,
        aliases: cfg.modelAliases,
        knownProviders,
        discoveredModels,
      });

      if (!target) {
        const available = openAiModels
          .slice(0, 12)
          .map((m) => m.id)
          .join(", ");
        return openAiErrorResponse(
          404,
          `Unknown model "${request.model}". Available models include: ${available || cfg.defaultModel}.`,
          "not_found_error",
          "model_not_found",
        );
      }

      const completionId = createCompletionId();
      const created = Math.floor(Date.now() / 1000);
      const responseModel = target.publicModelId;
      const includeUsage = Boolean(request.stream_options?.include_usage);

      if (!request.stream) {
        try {
          const result = await runner.runCompletion({
            target,
            projectId: cfg.projectId,
            permissionMode: cfg.permissionMode,
            conversation,
            keepWarmSessions: cfg.keepWarmSessions,
            timeoutSeconds: cfg.turnTimeoutSeconds,
            signal: c.req.raw.signal,
          });
          return new Response(
            JSON.stringify(
              formatChatCompletion({
                id: completionId,
                created,
                model: responseModel,
                content: result.text,
                finishReason: "stop",
                usage: result.usage,
              }),
            ),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
              },
            },
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const isTimeout = /timed out/iu.test(message);
          bb.log.error(
            `Completion failed (${target.providerId}/${target.model}): ${message}`,
          );
          return openAiErrorResponse(
            isTimeout ? 504 : 502,
            message,
            isTimeout ? "timeout_error" : "server_error",
            isTimeout ? "turn_timeout" : "provider_error",
          );
        }
      }

      // SSE streaming path (stream: true)
      const encoder = new TextEncoder();
      const abortController = new AbortController();
      const onRequestAbort = () => abortController.abort();
      c.req.raw.signal.addEventListener("abort", onRequestAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const enqueueText = (chunk: string) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              closed = true;
            }
          };
          const closeStream = () => {
            if (closed) return;
            closed = true;
            c.req.raw.signal.removeEventListener("abort", onRequestAbort);
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          };

          // Emit opening assistant role delta immediately so SSE clients establish the stream.
          enqueueText(
            formatSseData(
              formatChatCompletionChunk({
                id: completionId,
                created,
                model: responseModel,
                delta: { role: "assistant" },
                finishReason: null,
              }),
            ),
          );

          void runner
            .runCompletion({
              target,
              projectId: cfg.projectId,
              permissionMode: cfg.permissionMode,
              conversation,
              keepWarmSessions: cfg.keepWarmSessions,
              timeoutSeconds: cfg.turnTimeoutSeconds,
              signal: abortController.signal,
              onDelta(deltaText) {
                if (deltaText.length === 0) return;
                enqueueText(
                  formatSseData(
                    formatChatCompletionChunk({
                      id: completionId,
                      created,
                      model: responseModel,
                      delta: { content: deltaText },
                      finishReason: null,
                    }),
                  ),
                );
              },
            })
            .then((result) => {
              enqueueText(
                formatSseData(
                  formatChatCompletionChunk({
                    id: completionId,
                    created,
                    model: responseModel,
                    delta: {},
                    finishReason: "stop",
                  }),
                ),
              );
              if (includeUsage) {
                enqueueText(
                  formatSseData({
                    id: completionId,
                    object: "chat.completion.chunk",
                    created,
                    model: responseModel,
                    choices: [],
                    usage: {
                      prompt_tokens: result.usage?.promptTokens ?? 0,
                      completion_tokens: result.usage?.completionTokens ?? 0,
                      total_tokens: result.usage?.totalTokens ?? 0,
                    },
                  }),
                );
              }
              enqueueText(SSE_DONE);
              closeStream();
            })
            .catch((error) => {
              const message =
                error instanceof Error ? error.message : String(error);
              bb.log.error(
                `Streaming completion failed (${target.providerId}/${target.model}): ${message}`,
              );
              if (!abortController.signal.aborted) {
                enqueueText(
                  formatSseData({
                    error: {
                      message,
                      type: "server_error",
                      param: null,
                      code: "provider_error",
                    },
                  }),
                );
                enqueueText(SSE_DONE);
              }
              closeStream();
            });
        },
        cancel() {
          abortController.abort();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "Access-Control-Allow-Origin": "*",
        },
      });
    },
    { auth: "none" },
  );

  // Periodic idle sweeper for warm hidden threads.
  bb.background.service("idle-sweeper", {
    async start(signal) {
      while (!signal.aborted) {
        await sleep(SWEEP_INTERVAL_MS, signal);
        if (signal.aborted) break;
        const cfg = await readConfig();
        const swept = await runner.sweepIdleSessions(cfg.idleTimeoutMinutes);
        if (swept > 0) {
          bb.log.info(`Swept ${swept} idle openai-compat warm session(s).`);
        }
      }
    },
  });

  // Clean up all hidden worker sessions on plugin unload/reload.
  bb.onDispose(async () => {
    const cleaned = await runner.resetAllSessions();
    if (cleaned > 0) {
      bb.log.info(`Cleaned up ${cleaned} openai-compat warm session(s) on dispose.`);
    }
  });

  // CLI: bb openai-compat status|token|models|reset|test
  bb.cli.register(
    defineCli({
      name: "openai-compat",
      summary:
        "Inspect and manage the local OpenAI-compatible HTTP bridge for BB models and memory",
      commands: {
        status: cliCommand({
          summary: "Show endpoint Base URL, auth mode, aliases, and warm sessions",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const cfg = await readConfig();
            const baseUrl = `${bb.server.loopbackBaseUrl}/api/v1/plugins/${bb.pluginId}/http/v1`;
            const sessions = runner.listWarmSessions();
            const payload = {
              baseUrl,
              endpoints: {
                models: `${baseUrl}/models`,
                chatCompletions: `${baseUrl}/chat/completions`,
                health: `${baseUrl}/health`,
              },
              projectId: cfg.projectId,
              defaultModel: cfg.defaultModel,
              permissionMode: cfg.permissionMode,
              keepWarmSessions: cfg.keepWarmSessions,
              idleTimeoutMinutes: cfg.idleTimeoutMinutes,
              turnTimeoutSeconds: cfg.turnTimeoutSeconds,
              allowRemote: cfg.allowRemote,
              requireAuth: cfg.requireAuth,
              usingCustomApiKey: Boolean(cfg.apiKey),
              aliases: cfg.modelAliases,
              warmSessions: sessions,
            };

            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) };
            }

            const lines = [
              `Base URL:        ${baseUrl}`,
              `Auth:            ${cfg.requireAuth ? (cfg.apiKey ? "Bearer (custom apiKey + BB plugin token)" : "Bearer (BB plugin token — run `bb openai-compat token`)") : "disabled"}`,
              `Access:          ${cfg.allowRemote ? "local + remote" : "loopback only"}`,
              `Project:         ${cfg.projectId}`,
              `Permission mode: ${cfg.permissionMode}`,
              `Default model:   ${cfg.defaultModel}`,
              `Warm sessions:   ${sessions.length} (${cfg.keepWarmSessions ? `TTL ${cfg.idleTimeoutMinutes}m` : "disabled"})`,
              "",
              "Configured aliases:",
              ...Object.entries(cfg.modelAliases).map(
                ([alias, entry]) =>
                  `  ${alias} -> ${entry.providerId} / ${entry.model}${entry.reasoningLevel ? ` (reasoning: ${entry.reasoningLevel})` : ""}`,
              ),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        token: cliCommand({
          summary: "Print or rotate the Bearer API key for TinyCast / OpenAI clients",
          options: {
            rotate: {
              type: "boolean",
              description: "Rotate the underlying BB plugin token",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const cfg = await readConfig();
            const result = await bb.sdk.plugins.token({
              pluginId: bb.pluginId,
              rotate: Boolean(input.options.rotate),
            });
            const effectiveToken = cfg.apiKey && !input.options.rotate
              ? cfg.apiKey
              : result.token;

            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  {
                    token: effectiveToken,
                    source: cfg.apiKey && !input.options.rotate ? "custom-setting" : "bb-plugin-token",
                    rotated: Boolean(input.options.rotate),
                  },
                  null,
                  2,
                ),
              };
            }

            return { exitCode: 0, stdout: effectiveToken };
          },
        }),

        models: cliCommand({
          summary: "List OpenAI model IDs exposed at GET /v1/models",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const cfg = await readConfig();
            const { openAiModels } = await listAvailableModels(cfg);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ models: openAiModels }, null, 2),
              };
            }
            const lines = openAiModels.map(
              (m) =>
                `${m.id}${m.is_alias ? "  [alias]" : ""}  ->  ${m.bb_provider_id} / ${m.bb_model}`,
            );
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        reset: cliCommand({
          summary: "Archive and stop all warm hidden worker sessions",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const cleaned = await runner.resetAllSessions();
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ resetCount: cleaned }, null, 2),
              };
            }
            return {
              exitCode: 0,
              stdout: `Reset ${cleaned} warm session(s).`,
            };
          },
        }),

        test: cliCommand({
          summary: "Send a test completion through the configured BB model",
          options: {
            model: {
              type: "string",
              description: "Model alias or <providerId>/<model> (defaults to defaultModel)",
            },
            prompt: {
              type: "string",
              default: "Reply with OK and nothing else.",
              description: "Prompt text to send",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const cfg = await readConfig();
            const { knownProviders, discoveredModels } =
              await listAvailableModels(cfg);
            const target = resolveModelTarget({
              requestedModel: input.options.model ?? cfg.defaultModel,
              defaultModel: cfg.defaultModel,
              aliases: cfg.modelAliases,
              knownProviders,
              discoveredModels,
            });
            if (!target) {
              throw new PluginCliError(
                `Unknown model "${input.options.model ?? cfg.defaultModel}".`,
                {
                  code: "model_not_found",
                  hint: "Run `bb openai-compat models` to see available model IDs.",
                },
              );
            }

            const conversation = normalizeConversation([
              { role: "user", content: input.options.prompt },
            ]);
            const startedAt = Date.now();
            const result = await runner.runCompletion({
              target,
              projectId: cfg.projectId,
              permissionMode: cfg.permissionMode,
              conversation,
              keepWarmSessions: false,
              timeoutSeconds: cfg.turnTimeoutSeconds,
              signal: ctx.signal,
            });
            const durationMs = Date.now() - startedAt;

            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  {
                    model: target.publicModelId,
                    providerId: target.providerId,
                    bbModel: target.model,
                    durationMs,
                    text: result.text,
                    usage: result.usage,
                  },
                  null,
                  2,
                ),
              };
            }
            return {
              exitCode: 0,
              stdout: `[${target.publicModelId} -> ${target.providerId}/${target.model} in ${durationMs}ms]\n${result.text}`,
            };
          },
        }),
      },
    }),
  );
}
