import { z } from "zod";

export const judgeReasoningLevelSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
]);
export type JudgeReasoningLevel = z.infer<typeof judgeReasoningLevelSchema>;

export const escalationStyleSchema = z.enum(["claude-code", "card"]);
export type EscalationStyle = z.infer<typeof escalationStyleSchema>;

export const autoReviewerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  applyToAcceptEdits: z.boolean().default(false),
  escalationStyle: escalationStyleSchema.default("claude-code"),
  sendSteerFeedbackOnDeny: z.boolean().default(true),
  judgeProviderId: z.string().default(""),
  judgeModel: z.string().default(""),
  judgeReasoningLevel: judgeReasoningLevelSchema.default("low"),
  judgeTimeoutMs: z.number().int().min(2_000).max(60_000).default(20_000),
  strictGitWrites: z.boolean().default(true),
  customRulesPrompt: z.string().max(4_000).default(""),
  extraAllowPatterns: z.array(z.string().min(1).max(300)).max(50).default([]),
  extraAskPatterns: z.array(z.string().min(1).max(300)).max(50).default([]),
  extraDenyPatterns: z.array(z.string().min(1).max(300)).max(50).default([]),
  maxWarmTurns: z.number().int().min(1).max(100).default(50),
});

export type AutoReviewerConfig = z.infer<typeof autoReviewerConfigSchema>;

export const autoReviewerConfigPatchSchema =
  autoReviewerConfigSchema.partial();
export type AutoReviewerConfigPatch = z.infer<
  typeof autoReviewerConfigPatchSchema
>;

export const DEFAULT_AUTO_REVIEWER_CONFIG: AutoReviewerConfig =
  autoReviewerConfigSchema.parse({});

export function normalizeAutoReviewerConfig(
  raw: unknown,
): AutoReviewerConfig {
  const parsed = autoReviewerConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_AUTO_REVIEWER_CONFIG;
}

export function validateRegexPatterns(patterns: readonly string[]): string[] {
  const errors: string[] = [];
  for (const pattern of patterns) {
    try {
      new RegExp(pattern, "u");
    } catch (error) {
      errors.push(
        `Invalid regex "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return errors;
}
