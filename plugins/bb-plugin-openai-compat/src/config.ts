import { z } from "zod";

export const DEFAULT_PROJECT_ID = "proj_personal";

export const modelAliasEntrySchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningLevel: z.string().trim().min(1).optional(),
  })
  .strict();

export type ModelAliasEntry = z.infer<typeof modelAliasEntrySchema>;

export const modelAliasesMapSchema = z.record(
  z.string().trim().min(1),
  modelAliasEntrySchema,
);

export type ModelAliasesMap = Record<string, ModelAliasEntry>;

export const DEFAULT_MODEL_ALIASES: ModelAliasesMap = {
  "gemini-4-neon": {
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
  },
  "kimi-3.1": {
    providerId: "acp-kimi-code",
    model: "kimi-code/k3.1-pro",
  },
  "kimi-3.1-highspeed": {
    providerId: "acp-kimi-code",
    model: "kimi-code/k3.1-pro-highspeed",
  },
};

export const DEFAULT_MODEL_ALIASES_JSON = JSON.stringify(
  DEFAULT_MODEL_ALIASES,
  null,
  2,
);

export type PermissionModeOption = "auto" | "accept-edits" | "full";

export interface OpenAiCompatSettings {
  readonly projectId: string;
  readonly defaultModel: string;
  readonly modelAliases: ModelAliasesMap;
  readonly permissionMode: PermissionModeOption;
  readonly keepWarmSessions: boolean;
  readonly idleTimeoutMinutes: number;
  readonly turnTimeoutSeconds: number;
  readonly allowRemote: boolean;
  readonly requireAuth: boolean;
  readonly apiKey: string | null;
  readonly exposeAllProviderModels: boolean;
}

export interface ResolvedModelTarget {
  readonly requestedId: string;
  readonly publicModelId: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel?: string;
  readonly source: "alias" | "provider-prefix" | "provider-model";
}

export interface DiscoveredProviderModel {
  readonly id: string;
  readonly providerId: string;
  readonly model: string;
  readonly ownedBy: string;
}

export function validateModelAliasesJson(raw: string): {
  ok: true;
  aliases: ModelAliasesMap;
} | {
  ok: false;
  error: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const result = modelAliasesMapSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return {
      ok: false,
      error: `${path}${issue?.message ?? "Invalid model aliases map"}`,
    };
  }
  return { ok: true, aliases: result.data };
}

export function parseModelAliases(raw: string | undefined): ModelAliasesMap {
  if (!raw || raw.trim().length === 0) {
    return { ...DEFAULT_MODEL_ALIASES };
  }
  const parsed = validateModelAliasesJson(raw);
  return parsed.ok ? parsed.aliases : { ...DEFAULT_MODEL_ALIASES };
}

export function resolveModelTarget(args: {
  requestedModel: string | undefined;
  defaultModel: string;
  aliases: ModelAliasesMap;
  knownProviders: ReadonlySet<string>;
  discoveredModels?: readonly DiscoveredProviderModel[];
}): ResolvedModelTarget | null {
  const raw = args.requestedModel?.trim() ?? "";
  const lookup =
    raw.length === 0 || raw === "default" || raw === "bb"
      ? args.defaultModel.trim()
      : raw;

  if (lookup.length === 0) {
    return null;
  }

  // 1. Exact alias match
  const exactAlias = args.aliases[lookup];
  if (exactAlias) {
    return {
      requestedId: raw || lookup,
      publicModelId: lookup,
      providerId: exactAlias.providerId,
      model: exactAlias.model,
      ...(exactAlias.reasoningLevel
        ? { reasoningLevel: exactAlias.reasoningLevel }
        : {}),
      source: "alias",
    };
  }

  // 2. Case-insensitive alias match
  const lowerLookup = lookup.toLowerCase();
  for (const [aliasKey, entry] of Object.entries(args.aliases)) {
    if (aliasKey.toLowerCase() === lowerLookup) {
      return {
        requestedId: raw || lookup,
        publicModelId: aliasKey,
        providerId: entry.providerId,
        model: entry.model,
        ...(entry.reasoningLevel
          ? { reasoningLevel: entry.reasoningLevel }
          : {}),
        source: "alias",
      };
    }
  }

  // 3. Explicit "<providerId>/<model>" format
  const slashIdx = lookup.indexOf("/");
  if (slashIdx > 0 && slashIdx < lookup.length - 1) {
    const maybeProvider = lookup.slice(0, slashIdx);
    const maybeModel = lookup.slice(slashIdx + 1);
    if (args.knownProviders.has(maybeProvider)) {
      return {
        requestedId: raw || lookup,
        publicModelId: lookup,
        providerId: maybeProvider,
        model: maybeModel,
        source: "provider-prefix",
      };
    }
  }

  // 4. Match against discovered provider model IDs (exact id or bare model id)
  if (args.discoveredModels && args.discoveredModels.length > 0) {
    const exactFull = args.discoveredModels.find(
      (item) => item.id.toLowerCase() === lowerLookup,
    );
    if (exactFull) {
      return {
        requestedId: raw || lookup,
        publicModelId: exactFull.id,
        providerId: exactFull.providerId,
        model: exactFull.model,
        source: "provider-model",
      };
    }
    const bareMatches = args.discoveredModels.filter(
      (item) => item.model.toLowerCase() === lowerLookup,
    );
    if (bareMatches.length === 1 && bareMatches[0]) {
      return {
        requestedId: raw || lookup,
        publicModelId: bareMatches[0].id,
        providerId: bareMatches[0].providerId,
        model: bareMatches[0].model,
        source: "provider-model",
      };
    }
  }

  return null;
}
