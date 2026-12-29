import { describe, expect, it, vi } from "vitest";
import { authorizeRequest, extractApiKey, isLoopbackRequest } from "../src/auth.js";
import {
  DEFAULT_MODEL_ALIASES,
  parseModelAliases,
  resolveModelTarget,
  validateModelAliasesJson,
} from "../src/config.js";
import {
  buildFollowUpPrompt,
  buildInitialThreadPrompt,
  chatCompletionRequestSchema,
  formatChatCompletion,
  formatChatCompletionChunk,
  normalizeConversation,
} from "../src/openai-protocol.js";
import { OpenAiCompatRunner } from "../src/runner.js";

describe("auth", () => {
  it("extracts Bearer token or x-api-key header", () => {
    expect(
      extractApiKey(new Headers({ Authorization: "Bearer secret-123" })),
    ).toBe("secret-123");
    expect(
      extractApiKey(new Headers({ authorization: "bearer  my-token  " })),
    ).toBe("my-token");
    expect(extractApiKey(new Headers({ "x-api-key": "alt-key" }))).toBe(
      "alt-key",
    );
    expect(extractApiKey(new Headers())).toBeNull();
  });

  it("enforces loopback when allowRemote is false", () => {
    expect(
      isLoopbackRequest(new Headers({ host: "127.0.0.1:38886" })),
    ).toBe(true);
    expect(
      isLoopbackRequest(new Headers({ host: "localhost:38886" })),
    ).toBe(true);
    expect(
      isLoopbackRequest(new Headers({ host: "[::1]:38886" })),
    ).toBe(true);
    expect(
      isLoopbackRequest(new Headers({ host: "tester.getbb.app" })),
    ).toBe(false);
    expect(
      isLoopbackRequest(
        new Headers({
          host: "127.0.0.1:38886",
          "x-forwarded-for": "203.0.113.10",
        }),
      ),
    ).toBe(false);
    expect(
      isLoopbackRequest(
        new Headers({
          host: "127.0.0.1:38886",
          "x-bb-gate-tunnel": "1",
        }),
      ),
    ).toBe(false);
  });

  it("validates loopback and constant-time Bearer auth", () => {
    const ok = authorizeRequest({
      headers: new Headers({
        host: "127.0.0.1:38886",
        authorization: "Bearer tok-abc",
      }),
      allowRemote: false,
      requireAuth: true,
      expectedTokens: ["tok-abc"],
    });
    expect(ok).toEqual({ ok: true });

    const wrongKey = authorizeRequest({
      headers: new Headers({
        host: "127.0.0.1:38886",
        authorization: "Bearer wrong",
      }),
      allowRemote: false,
      requireAuth: true,
      expectedTokens: ["tok-abc"],
    });
    expect(wrongKey.ok).toBe(false);
    expect(wrongKey.status).toBe(401);

    const remoteDenied = authorizeRequest({
      headers: new Headers({
        host: "tester.getbb.app",
        authorization: "Bearer tok-abc",
      }),
      allowRemote: false,
      requireAuth: true,
      expectedTokens: ["tok-abc"],
    });
    expect(remoteDenied.ok).toBe(false);
    expect(remoteDenied.status).toBe(403);
    expect(remoteDenied.code).toBe("loopback_only");
  });
});

describe("config & model resolution", () => {
  it("resolves aliases, provider-prefixed models (including models with slashes), and defaults", () => {
    const knownProviders = new Set(["acp-antigravity", "acp-kimi-code", "codex"]);

    const neon = resolveModelTarget({
      requestedModel: "gemini-4-neon",
      defaultModel: "gemini-4-neon",
      aliases: DEFAULT_MODEL_ALIASES,
      knownProviders,
    });
    expect(neon).toMatchObject({
      providerId: "acp-antigravity",
      model: "gemini-4-neon",
      source: "alias",
    });

    const kimi = resolveModelTarget({
      requestedModel: "kimi-3.1",
      defaultModel: "gemini-4-neon",
      aliases: DEFAULT_MODEL_ALIASES,
      knownProviders,
    });
    expect(kimi).toMatchObject({
      providerId: "acp-kimi-code",
      model: "kimi-code/k3.1-pro",
      source: "alias",
    });

    const explicitSlash = resolveModelTarget({
      requestedModel: "acp-kimi-code/kimi-code/k3.1-pro-highspeed",
      defaultModel: "gemini-4-neon",
      aliases: DEFAULT_MODEL_ALIASES,
      knownProviders,
    });
    expect(explicitSlash).toMatchObject({
      providerId: "acp-kimi-code",
      model: "kimi-code/k3.1-pro-highspeed",
      source: "provider-prefix",
    });

    const fallback = resolveModelTarget({
      requestedModel: "bb",
      defaultModel: "kimi-3.1",
      aliases: DEFAULT_MODEL_ALIASES,
      knownProviders,
    });
    expect(fallback?.model).toBe("kimi-code/k3.1-pro");

    const unknown = resolveModelTarget({
      requestedModel: "nonexistent-model",
      defaultModel: "gemini-4-neon",
      aliases: DEFAULT_MODEL_ALIASES,
      knownProviders,
    });
    expect(unknown).toBeNull();
  });

  it("validates custom modelAliases JSON", () => {
    expect(validateModelAliasesJson("{").ok).toBe(false);
    expect(
      validateModelAliasesJson(JSON.stringify({ fast: { providerId: "pi" } })).ok,
    ).toBe(false);
    expect(
      validateModelAliasesJson(
        JSON.stringify({
          fast: { providerId: "acp-antigravity", model: "gemini-4-neon" },
        }),
      ).ok,
    ).toBe(true);
    expect(parseModelAliases("not-json")).toEqual(DEFAULT_MODEL_ALIASES);
  });
});

describe("openai protocol", () => {
  it("normalizes system prompts, multimodal content arrays, and builds initial/follow-up prompts", () => {
    const parsed = chatCompletionRequestSchema.parse({
      model: "gemini-4-neon",
      stream: true,
      messages: [
        { role: "system", content: "Be brief." },
        {
          role: "user",
          content: [
            { type: "text", text: "Line 1" },
            { type: "input_text", text: "Line 2" },
          ],
        },
        { role: "assistant", content: "Got it." },
        { role: "user", content: "Now summarize." },
      ],
    });

    const conv = normalizeConversation(parsed.messages);
    expect(conv.systemPrompt).toBe("Be brief.");
    expect(conv.turns).toHaveLength(3);
    expect(conv.latestUserPrompt).toBe("Now summarize.");

    const initial = buildInitialThreadPrompt(conv);
    expect(initial).toContain("<client_system_instructions>");
    expect(initial).toContain("Be brief.");
    expect(initial).toContain("<prior_conversation>");
    expect(initial).toContain("Line 1\nLine 2");
    expect(initial).toContain("Now summarize.");

    expect(buildFollowUpPrompt(conv)).toBe("Now summarize.");
  });

  it("formats standard OpenAI completion and SSE chunk payloads", () => {
    const comp = formatChatCompletion({
      id: "chatcmpl-123",
      created: 1700000000,
      model: "kimi-3.1",
      content: "Hello",
      finishReason: "stop",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(comp.object).toBe("chat.completion");
    expect(comp.choices[0]?.message.content).toBe("Hello");
    expect(comp.usage.total_tokens).toBe(15);

    const chunk = formatChatCompletionChunk({
      id: "chatcmpl-123",
      created: 1700000000,
      model: "kimi-3.1",
      delta: { content: "Hi" },
      finishReason: null,
    });
    expect(chunk.object).toBe("chat.completion.chunk");
    expect(chunk.choices[0]?.delta.content).toBe("Hi");
  });
});

describe("OpenAiCompatRunner", () => {
  function createMockSdk() {
    let nextThreadNum = 1;
    const eventsByThread = new Map<
      string,
      Array<{ seq: number; type: string; data: unknown }>
    >();

    const sdk = {
      threads: {
        spawn: vi.fn(async () => {
          const id = `thr_test_${nextThreadNum++}`;
          eventsByThread.set(id, []);
          return { id };
        }),
        send: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true, status: "idle" })),
        archive: vi.fn(async () => ({ ok: true })),
        output: vi.fn(async () => ({ output: "" })),
        events: {
          list: vi.fn(
            async (args: { threadId: string; afterSeq?: number }) => {
              const all = eventsByThread.get(args.threadId) ?? [];
              const after = Number(args.afterSeq ?? 0);
              return all.filter((row) => row.seq > after);
            },
          ),
        },
      },
    };

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    return { sdk, logger, eventsByThread };
  }

  it("streams live agentMessage deltas without duplicating on item/completed and reuses warm session on matching prefix", async () => {
    const { sdk, logger, eventsByThread } = createMockSdk();
    const runner = new OpenAiCompatRunner(() => sdk as never, logger as never);
    const target = {
      requestedId: "gemini-4-neon",
      publicModelId: "gemini-4-neon",
      providerId: "acp-antigravity",
      model: "gemini-4-neon",
      source: "alias" as const,
    };

    // Turn 1: fresh hidden thread
    const deltas1: string[] = [];
    const conv1 = normalizeConversation([{ role: "user", content: "Hi!" }]);
    const run1Promise = runner.runCompletion({
      target,
      projectId: "proj_personal",
      permissionMode: "auto",
      conversation: conv1,
      keepWarmSessions: true,
      timeoutSeconds: 30,
      onDelta: (d) => deltas1.push(d),
    });

    await vi.waitFor(() => expect(sdk.threads.spawn).toHaveBeenCalledTimes(1));
    const threadId = "thr_test_1";
    eventsByThread.set(threadId, [
      {
        seq: 1,
        type: "item/agentMessage/delta",
        data: { itemId: "m1", delta: "Hello" },
      },
      {
        seq: 2,
        type: "item/agentMessage/delta",
        data: { itemId: "m1", delta: " world!" },
      },
      {
        seq: 3,
        type: "item/completed",
        data: {
          item: { type: "agentMessage", id: "m1", text: "Hello world!" },
        },
      },
      {
        seq: 4,
        type: "thread/tokenUsage/updated",
        data: {
          tokenUsage: {
            last: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
          },
        },
      },
    ]);
    runner.onThreadEvents(threadId);
    runner.onThreadSettled({
      threadId,
      outcome: "completed",
      lastAssistantText: "Hello world!",
    });

    const res1 = await run1Promise;
    expect(res1.reusedWarmSession).toBe(false);
    expect(res1.text).toBe("Hello world!");
    expect(deltas1.join("")).toBe("Hello world!");
    expect(res1.usage).toEqual({
      promptTokens: 12,
      completionTokens: 4,
      totalTokens: 16,
    });

    // Turn 2: continuation matching turn 1's conversation prefix reuses warm thread
    const deltas2: string[] = [];
    const conv2 = normalizeConversation([
      { role: "user", content: "Hi!" },
      { role: "assistant", content: "Hello world!" },
      { role: "user", content: "Follow-up?" },
    ]);
    const run2Promise = runner.runCompletion({
      target,
      projectId: "proj_personal",
      permissionMode: "auto",
      conversation: conv2,
      keepWarmSessions: true,
      timeoutSeconds: 30,
      onDelta: (d) => deltas2.push(d),
    });

    await vi.waitFor(() => expect(sdk.threads.send).toHaveBeenCalledTimes(1));
    eventsByThread.get(threadId)?.push({
      seq: 5,
      type: "item/completed",
      data: {
        item: { type: "agentMessage", id: "m2", text: "Follow-up answer." },
      },
    });
    runner.onThreadSettled({
      threadId,
      outcome: "completed",
      lastAssistantText: "Follow-up answer.",
    });

    const res2 = await run2Promise;
    expect(res2.reusedWarmSession).toBe(true);
    expect(res2.threadId).toBe(threadId);
    expect(res2.text).toBe("Follow-up answer.");
    expect(deltas2).toEqual(["Follow-up answer."]);
    expect(sdk.threads.spawn).toHaveBeenCalledTimes(1);

    // Cleanup on reset
    const resetCount = await runner.resetAllSessions();
    expect(resetCount).toBe(1);
    expect(sdk.threads.archive).toHaveBeenCalledWith({ threadId });
    expect(sdk.threads.stop).toHaveBeenCalledWith({ threadId });
  });

  it("spawns a clean isolated thread for unrelated queries instead of leaking context", async () => {
    const { sdk, logger, eventsByThread } = createMockSdk();
    const runner = new OpenAiCompatRunner(() => sdk as never, logger as never);
    const target = {
      requestedId: "kimi-3.1",
      publicModelId: "kimi-3.1",
      providerId: "acp-kimi-code",
      model: "kimi-code/k3.1-pro",
      source: "alias" as const,
    };

    const convA = normalizeConversation([{ role: "user", content: "Query A" }]);
    const runA = runner.runCompletion({
      target,
      projectId: "proj_personal",
      permissionMode: "auto",
      conversation: convA,
      keepWarmSessions: true,
      timeoutSeconds: 30,
    });
    await vi.waitFor(() => expect(sdk.threads.spawn).toHaveBeenCalledTimes(1));
    eventsByThread.set("thr_test_1", [
      {
        seq: 1,
        type: "item/completed",
        data: { item: { type: "agentMessage", id: "a1", text: "Answer A" } },
      },
    ]);
    runner.onThreadSettled({
      threadId: "thr_test_1",
      outcome: "completed",
      lastAssistantText: "Answer A",
    });
    await runA;

    const convB = normalizeConversation([{ role: "user", content: "Query B" }]);
    const runB = runner.runCompletion({
      target,
      projectId: "proj_personal",
      permissionMode: "auto",
      conversation: convB,
      keepWarmSessions: true,
      timeoutSeconds: 30,
    });
    await vi.waitFor(() => expect(sdk.threads.spawn).toHaveBeenCalledTimes(2));
    eventsByThread.set("thr_test_2", [
      {
        seq: 1,
        type: "item/completed",
        data: { item: { type: "agentMessage", id: "b1", text: "Answer B" } },
      },
    ]);
    runner.onThreadSettled({
      threadId: "thr_test_2",
      outcome: "completed",
      lastAssistantText: "Answer B",
    });
    const resB = await runB;
    expect(resB.reusedWarmSession).toBe(false);
    expect(resB.threadId).toBe("thr_test_2");
  });
});
