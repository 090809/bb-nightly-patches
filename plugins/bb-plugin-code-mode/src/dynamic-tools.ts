import { z } from "zod";
import type {
  PluginAgentToolContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { errorMessage } from "./errors.js";
import type { CodeModeTool } from "./types.js";

const descriptorSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_$][A-Za-z0-9_$-]*$/).max(128),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
});

const descriptorListSchema = z.array(descriptorSchema).max(256);
const contentPartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({
    type: z.literal("image"),
    data: z.string(),
    mimeType: z.string(),
  }),
]);
const toolResultEnvelopeSchema = z.strictObject({
  content: z.array(contentPartSchema).max(100),
  isError: z.boolean().optional(),
});
const toolResultSchema = z.union([
  z.string(),
  toolResultEnvelopeSchema,
]);

export type DynamicToolDescriptor = z.output<typeof descriptorSchema>;

export interface DynamicToolBridge {
  readonly list: () => Promise<readonly DynamicToolDescriptor[]>;
  readonly call: (name: string, args: unknown) => Promise<unknown>;
}

function unavailable(): never {
  throw new Error(
    "Dynamic tools are unavailable: this BB build does not provide ctx.experimental_dynamicTools. Use a BB build with the dynamic-tool context API.",
  );
}

function readApi(context: PluginAgentToolContext): {
  api: object;
  list: (...args: unknown[]) => unknown;
  call: (...args: unknown[]) => unknown;
} {
  const candidate: unknown = Reflect.get(context, "experimental_dynamicTools");
  if (typeof candidate !== "object" || candidate === null) unavailable();
  const list: unknown = Reflect.get(candidate, "list");
  const call: unknown = Reflect.get(candidate, "call");
  if (typeof list !== "function" || typeof call !== "function") unavailable();
  return {
    api: candidate,
    list: list as (...args: unknown[]) => unknown,
    call: call as (...args: unknown[]) => unknown,
  };
}

function resultText(result: Exclude<PluginAgentToolResult, string>): string {
  return result.content
    .flatMap((part) => part.type === "text" ? [part.text] : [])
    .join("\n");
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) return text;
  let unsafeInteger = false;
  try {
    const parsed: unknown = JSON.parse(
      trimmed,
      (_key, value: unknown, context?: { source?: string }) => {
        if (
          typeof value === "number" &&
          typeof context?.source === "string" &&
          /^-?\d+$/.test(context.source) &&
          !Number.isSafeInteger(value)
        ) {
          unsafeInteger = true;
        }
        return value;
      },
    );
    return unsafeInteger ? text : parsed;
  } catch {
    return text;
  }
}

export function normalizeDynamicToolResult(
  raw: unknown,
  name = "unknown",
): unknown {
  if (typeof raw === "string") {
    return parseJsonText(raw);
  }
  if (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    !("content" in raw) &&
    !("isError" in raw)
  ) {
    return raw;
  }
  const parsed = toolResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Dynamic tool "${name}" returned an invalid result: ${parsed.error.issues[0]?.message ?? "invalid value"}`,
    );
  }
  if (typeof parsed.data === "string") {
    return parseJsonText(parsed.data);
  }
  if (parsed.data.isError) {
    throw new Error(resultText(parsed.data) || `Dynamic tool "${name}" reported an error.`);
  }
  if (parsed.data.content.length === 1 && parsed.data.content[0]?.type === "text") {
    return parseJsonText(parsed.data.content[0].text);
  }
  return parsed.data;
}

export function createDynamicToolBridge(
  context: PluginAgentToolContext,
): DynamicToolBridge {
  const { api, list, call } = readApi(context);
  return {
    async list() {
      let raw: unknown;
      try {
        raw = await Reflect.apply(list, api, []);
      } catch (error) {
        throw new Error(`Dynamic tool listing failed: ${errorMessage(error)}`, { cause: error });
      }
      const parsed = descriptorListSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`Dynamic tool listing returned invalid descriptors: ${parsed.error.issues[0]?.message ?? "invalid value"}`);
      }
      const names = new Set<string>();
      for (const descriptor of parsed.data) {
        if (names.has(descriptor.name)) {
          throw new Error(`Dynamic tool listing returned duplicate name "${descriptor.name}".`);
        }
        names.add(descriptor.name);
      }
      return parsed.data;
    },
    async call(name, args) {
      if (name.toLowerCase() === "bb_run_code") {
        throw new Error("Recursive bb_run_code calls are not allowed.");
      }
      let raw: unknown;
      try {
        raw = await Reflect.apply(call, api, [{ name, arguments: args }]);
      } catch (error) {
        throw new Error(`Dynamic tool "${name}" failed: ${errorMessage(error)}`, { cause: error });
      }
      return normalizeDynamicToolResult(raw, name);
    },
  };
}

export function codeModeTools(
  bridge: DynamicToolBridge,
  descriptors: readonly DynamicToolDescriptor[],
): Readonly<Record<string, CodeModeTool>> {
  return Object.fromEntries(
    descriptors
      .filter((descriptor) => descriptor.name.toLowerCase() !== "bb_run_code")
      .map((descriptor) => [
        descriptor.name,
        (args: unknown) => bridge.call(descriptor.name, args),
      ]),
  );
}
