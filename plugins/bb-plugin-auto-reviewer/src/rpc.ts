import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { auditEntrySchema } from "./audit.js";
import {
  autoReviewerConfigPatchSchema,
  autoReviewerConfigSchema,
} from "./config.js";

export const providerModelEntrySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  reasoningLevels: z.array(z.string()),
});

export const providerCatalogItemSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  available: z.boolean(),
  models: z.array(providerModelEntrySchema),
});

export const autoReviewerRpcContract = defineRpcContract({
  getState: {
    input: z.object({}).strict().optional(),
    output: z.object({
      config: autoReviewerConfigSchema,
      providers: z.array(providerCatalogItemSchema),
      recentAudit: z.array(auditEntrySchema),
    }),
  },
  updateConfig: {
    input: autoReviewerConfigPatchSchema,
    output: z.object({
      config: autoReviewerConfigSchema,
    }),
  },
  listModels: {
    input: z
      .object({
        providerId: z.string().optional(),
      })
      .optional(),
    output: z.object({
      providers: z.array(providerCatalogItemSchema),
    }),
  },
  listAudit: {
    input: z
      .object({
        limit: z.number().int().min(1).max(500).optional(),
      })
      .optional(),
    output: z.object({
      entries: z.array(auditEntrySchema),
    }),
  },
  clearAudit: {
    input: z.object({}).strict().optional(),
    output: z.object({ ok: z.literal(true) }),
  },
  testDecision: {
    input: z.object({
      command: z.string().min(1).max(4000),
      cwd: z.string().optional(),
      goal: z.string().max(1000).optional(),
      projectId: z.string().optional(),
      environmentId: z.string().optional(),
    }),
    output: z.object({
      stage: z.enum(["rules", "llm", "fallback"]),
      decision: z.enum(["allow_once", "ask_user", "deny", "deny_suggest_bypass"]),
      reason: z.string(),
      modelFeedback: z.string().nullable(),
      judgeProviderId: z.string().nullable(),
      judgeModel: z.string().nullable(),
      durationMs: z.number().int().nonnegative(),
    }),
  },
});

export type AutoReviewerRpcContract = typeof autoReviewerRpcContract;
