import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

const contentPartSchema = z.union([
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("input_text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("image_url"),
    image_url: z.union([
      z.string(),
      z.object({ url: z.string(), detail: z.string().optional() }),
    ]),
  }),
  z
    .object({
      type: z.string(),
    })
    .passthrough(),
]);

export const chatMessageSchema = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    content: z.union([z.string(), z.array(contentPartSchema), z.null()]).optional(),
    name: z.string().optional(),
  })
  .passthrough();

export type OpenAiChatMessage = z.infer<typeof chatMessageSchema>;

export const chatCompletionRequestSchema = z
  .object({
    model: z.string().trim().min(1),
    messages: z.array(chatMessageSchema).min(1),
    stream: z.boolean().optional().default(false),
    stream_options: z
      .object({
        include_usage: z.boolean().optional(),
      })
      .nullable()
      .optional(),
    user: z.string().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    max_tokens: z.number().int().positive().nullable().optional(),
    max_completion_tokens: z.number().int().positive().nullable().optional(),
    stop: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  })
  .passthrough();

export type OpenAiChatCompletionRequest = z.infer<
  typeof chatCompletionRequestSchema
>;

export interface NormalizedTurn {
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly name?: string;
}

export interface NormalizedConversation {
  readonly systemPrompt: string;
  readonly turns: readonly NormalizedTurn[];
  readonly latestUserPrompt: string;
  readonly prefixFingerprint: string;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export function extractMessageText(
  content: OpenAiChatMessage["content"],
): string {
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  const parts: string[] = [];
  for (const part of content) {
    if (
      (part.type === "text" || part.type === "input_text") &&
      "text" in part &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    } else if (part.type === "image_url") {
      parts.push("[image attachment omitted]");
    }
  }
  return parts.join("\n");
}

export function computeConversationFingerprint(
  systemPrompt: string,
  turns: readonly NormalizedTurn[],
): string {
  const payload = JSON.stringify({
    s: systemPrompt.trim(),
    t: turns.map((turn) => [turn.role, turn.content.trim()]),
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function normalizeConversation(
  messages: readonly OpenAiChatMessage[],
): NormalizedConversation {
  const systemParts: string[] = [];
  const turns: NormalizedTurn[] = [];

  for (const msg of messages) {
    const text = extractMessageText(msg.content);
    if (msg.role === "system" || msg.role === "developer") {
      if (text.trim().length > 0) {
        systemParts.push(text.trim());
      }
      continue;
    }
    turns.push({
      role: msg.role,
      content: text,
      ...(msg.name ? { name: msg.name } : {}),
    });
  }

  const systemPrompt = systemParts.join("\n\n");

  const lastTurn = turns.at(-1);
  const latestUserPrompt = lastTurn?.content ?? "";
  const prefixTurns = turns.length > 0 ? turns.slice(0, -1) : [];
  const prefixFingerprint = computeConversationFingerprint(
    systemPrompt,
    prefixTurns,
  );

  return {
    systemPrompt,
    turns,
    latestUserPrompt,
    prefixFingerprint,
  };
}

export function buildInitialThreadPrompt(
  conversation: NormalizedConversation,
): string {
  const sections: string[] = [];

  if (conversation.systemPrompt.length > 0) {
    sections.push(
      "<client_system_instructions>",
      conversation.systemPrompt,
      "</client_system_instructions>",
    );
  }

  if (conversation.turns.length <= 1) {
    const single = conversation.turns[0];
    if (single && single.content.length > 0) {
      sections.push(single.content);
    }
    return sections.join("\n\n").trim();
  }

  const priorTurns = conversation.turns.slice(0, -1);
  const lastTurn = conversation.turns.at(-1);

  sections.push("<prior_conversation>");
  for (const turn of priorTurns) {
    const label = turn.role.toUpperCase();
    sections.push(`[${label}]\n${turn.content}`);
  }
  sections.push("</prior_conversation>");

  if (lastTurn) {
    sections.push(lastTurn.content);
  }

  return sections.join("\n\n").trim();
}

export function buildFollowUpPrompt(
  conversation: NormalizedConversation,
): string {
  return conversation.latestUserPrompt.trim();
}

export function createCompletionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/gu, "").slice(0, 24)}`;
}

export function formatChatCompletion(args: {
  id: string;
  created: number;
  model: string;
  content: string;
  finishReason: "stop" | "length";
  usage?: TokenUsage | null;
}) {
  return {
    id: args.id,
    object: "chat.completion" as const,
    created: args.created,
    model: args.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant" as const,
          content: args.content,
        },
        logprobs: null,
        finish_reason: args.finishReason,
      },
    ],
    usage: {
      prompt_tokens: args.usage?.promptTokens ?? 0,
      completion_tokens: args.usage?.completionTokens ?? 0,
      total_tokens: args.usage?.totalTokens ?? 0,
    },
  };
}

export function formatChatCompletionChunk(args: {
  id: string;
  created: number;
  model: string;
  delta: { role?: "assistant"; content?: string };
  finishReason: "stop" | "length" | null;
  usage?: TokenUsage | null;
}) {
  return {
    id: args.id,
    object: "chat.completion.chunk" as const,
    created: args.created,
    model: args.model,
    choices: [
      {
        index: 0,
        delta: args.delta,
        logprobs: null,
        finish_reason: args.finishReason,
      },
    ],
    ...(args.usage !== undefined
      ? {
          usage:
            args.usage === null
              ? null
              : {
                  prompt_tokens: args.usage.promptTokens,
                  completion_tokens: args.usage.completionTokens,
                  total_tokens: args.usage.totalTokens,
                },
        }
      : {}),
  };
}

export function formatSseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const SSE_DONE = "data: [DONE]\n\n";

export function openAiErrorResponse(
  status: number,
  message: string,
  type:
    | "invalid_request_error"
    | "authentication_error"
    | "permission_error"
    | "not_found_error"
    | "server_error"
    | "timeout_error",
  code: string | null = null,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        param: null,
        code,
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}
