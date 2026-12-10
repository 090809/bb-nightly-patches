import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
  type InteractionApprovalHookContext,
  type InteractionApprovalHookDecision,
} from "@get-bb/plugin-sdk";
import {
  AUDIT_MIGRATIONS,
  clearAuditEntries,
  listAuditEntries,
  recordAuditEntry,
} from "./src/audit.js";
import {
  normalizeAutoReviewerConfig,
  validateRegexPatterns,
  type AutoReviewerConfig,
  type AutoReviewerConfigPatch,
} from "./src/config.js";
import { ThreadApprovalCache } from "./src/cache.js";
import { ApprovalLlmJudge, formatModelFeedback } from "./src/judge.js";
import {
  enrichToolUsePayloadFromEvents,
  evaluateDeterministicPolicy,
  isAlwaysSafeToolName,
  isOpaqueMcpCommandPlaceholder,
  summarizeApprovalPayload,
  type ApprovalPayload,
} from "./src/policy.js";
import { autoReviewerRpcContract } from "./src/rpc.js";

const CONFIG_KV_KEY = "config:v1";
const STATE_CHANGED_CHANNEL = "state-changed";
const STEER_FEEDBACK_DELAY_MS = 80;

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

export function providerNeedsSteerFeedback(providerId: string): boolean {
  return providerId === "codex" || providerId.startsWith("acp-");
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [...AUDIT_MIGRATIONS]);

  const judge = new ApprovalLlmJudge(bb);
  const approvalCache = new ThreadApprovalCache();
  const pendingSteerTimers = new Set<ReturnType<typeof setTimeout>>();

  function scheduleSteerFeedback(threadId: string, feedbackText: string): void {
    const timer = setTimeout(() => {
      pendingSteerTimers.delete(timer);
      void bb.sdk.threads
        .send({
          threadId,
          mode: "steer-if-active",
          input: [
            {
              type: "text",
              text: feedbackText,
              mentions: [],
              visibility: "agent-only",
            },
          ],
        })
        .catch(() => undefined);
    }, STEER_FEEDBACK_DELAY_MS);
    timer.unref?.();
    pendingSteerTimers.add(timer);
  }

  async function readConfig(): Promise<AutoReviewerConfig> {
    const stored = await bb.storage.kv.get(CONFIG_KV_KEY);
    return normalizeAutoReviewerConfig(stored);
  }

  async function writeConfig(
    patch: AutoReviewerConfigPatch,
  ): Promise<AutoReviewerConfig> {
    const current = await readConfig();
    const next = normalizeAutoReviewerConfig({ ...current, ...patch });
    const regexErrors = [
      ...validateRegexPatterns(next.extraAllowPatterns),
      ...validateRegexPatterns(next.extraAskPatterns),
      ...validateRegexPatterns(next.extraDenyPatterns),
    ];
    if (regexErrors.length > 0) {
      throw new Error(regexErrors.join("; "));
    }
    await bb.storage.kv.set(CONFIG_KV_KEY, next);
    const judgeChanged =
      current.judgeProviderId !== next.judgeProviderId ||
      current.judgeModel !== next.judgeModel ||
      current.judgeReasoningLevel !== next.judgeReasoningLevel ||
      current.customRulesPrompt !== next.customRulesPrompt ||
      current.escalationStyle !== next.escalationStyle;
    if (judgeChanged) {
      await judge.invalidateSessions();
    }
    approvalCache.clear();
    bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });
    return next;
  }

  async function listAvailableProvidersAndModels(providerFilter?: string) {
    const providers = await bb.sdk.providers.list();
    const filtered = providerFilter
      ? providers.filter((p) => p.id === providerFilter)
      : providers;

    const results = await Promise.all(
      filtered.map(async (provider) => {
        if (!provider.available) {
          return {
            id: provider.id,
            displayName: provider.displayName,
            available: false,
            models: [],
          };
        }
        try {
          const exec = await bb.sdk.providers.models({
            providerId: provider.id,
            preferCached: true,
          });
          const models = (exec.models ?? []).map((model) => ({
            id: model.id,
            displayName: model.displayName || model.id,
            reasoningLevels: (model.supportedReasoningEfforts ?? []).map(
              (effort) => effort.reasoningEffort,
            ),
          }));
          return {
            id: provider.id,
            displayName: provider.displayName,
            available: true,
            models,
          };
        } catch {
          return {
            id: provider.id,
            displayName: provider.displayName,
            available: true,
            models: [],
          };
        }
      }),
    );

    return results;
  }

  async function enrichPayloadIfNeeded(
    context: InteractionApprovalHookContext,
  ): Promise<ApprovalPayload> {
    const payload = context.payload;
    if (payload.subject.kind === "tool_use") {
      if (payload.subject.presentation.detail?.trim()) return payload;
      if (isAlwaysSafeToolName(payload.subject.tool)) return payload;
    } else if (
      payload.subject.kind === "command" &&
      isOpaqueMcpCommandPlaceholder(payload.subject.command)
    ) {
      if (!payload.subject.itemId.trim()) return payload;
    } else {
      return payload;
    }

    const eventsList = bb.sdk.threads.events?.list;
    if (!eventsList) return payload;
    try {
      const events = await eventsList({
        threadId: context.thread.id,
        types: ["item/started", "item/completed"],
        order: "desc",
        limit: "30",
        signal: context.signal,
      });
      if (!Array.isArray(events)) return payload;
      return enrichToolUsePayloadFromEvents(payload, events);
    } catch {
      return payload;
    }
  }

  async function evaluateApproval(
    context: InteractionApprovalHookContext,
  ): Promise<InteractionApprovalHookDecision> {
    const startedAt = Date.now();
    const initialSummary = summarizeApprovalPayload(context.payload);

    if (
      judge.isJudgeThread(context.thread.id) ||
      context.thread.originPluginId === bb.pluginId
    ) {
      const reason =
        "Auto-reviewer judge threads are read-only and cannot invoke tools";
      recordAuditEntry(db, {
        threadId: context.thread.id,
        providerId: context.providerId,
        permissionMode: context.permissionMode,
        subjectKind: context.payload.subject.kind,
        subjectSummary: initialSummary,
        stage: "rules",
        decision: "deny",
        reason,
        judgeProviderId: null,
        judgeModel: null,
        durationMs: Date.now() - startedAt,
      });
      bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });
      return { action: "deny", reason };
    }

    const config = await readConfig();
    if (!config.enabled) {
      return { action: "ask_user" };
    }

    const applies =
      context.permissionMode === "auto" ||
      (context.permissionMode === "accept-edits" && config.applyToAcceptEdits);
    if (!applies) {
      return { action: "ask_user" };
    }

    const payload = await enrichPayloadIfNeeded(context);

    const policy = evaluateDeterministicPolicy({
      payload,
      cwd: context.cwd,
      config,
      threadId: context.thread.id,
    });

    if (policy.stage === "rules") {
      recordAuditEntry(db, {
        threadId: context.thread.id,
        providerId: context.providerId,
        permissionMode: context.permissionMode,
        subjectKind: payload.subject.kind,
        subjectSummary: policy.summary,
        stage: "rules",
        decision: policy.decision,
        reason: policy.reason,
        judgeProviderId: null,
        judgeModel: null,
        durationMs: Date.now() - startedAt,
      });
      bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });

      if (policy.decision === "deny") {
        const feedback = formatModelFeedback({
          decision: "deny",
          reason: policy.reason,
          subjectSummary: policy.summary,
        });
        if (
          config.sendSteerFeedbackOnDeny &&
          providerNeedsSteerFeedback(context.providerId)
        ) {
          scheduleSteerFeedback(context.thread.id, feedback);
        }
        return { action: "deny", reason: feedback };
      }

      return { action: policy.decision, reason: policy.reason };
    }

    const cached = approvalCache.lookup({
      threadId: context.thread.id,
      turnId: context.turnId,
      cwd: context.cwd,
      permissionMode: context.permissionMode,
      policyStage: policy.stage,
      payload,
    });
    if (cached !== null) {
      recordAuditEntry(db, {
        threadId: context.thread.id,
        providerId: context.providerId,
        permissionMode: context.permissionMode,
        subjectKind: payload.subject.kind,
        subjectSummary: policy.summary,
        stage: "rules",
        decision: "allow_once",
        reason: cached.reason,
        judgeProviderId: null,
        judgeModel: null,
        durationMs: Date.now() - startedAt,
      });
      bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });
      return { action: "allow_once", reason: cached.reason };
    }

    const verdict = await judge.evaluate({
      projectId: context.projectId,
      environmentId: context.environmentId,
      threadId: context.thread.id,
      threadTitle: context.thread.title ?? null,
      sourceProviderId: context.providerId,
      cwd: context.cwd,
      payload,
      config,
      ...(policy.stage === "needs_bypass_check"
        ? { policyHint: policy.ruleReason }
        : {}),
      signal: context.signal,
    });

    if (verdict.stage === "llm" && verdict.decision === "allow_once") {
      approvalCache.recordLlmApproval({
        threadId: context.thread.id,
        turnId: context.turnId,
        cwd: context.cwd,
        permissionMode: context.permissionMode,
        policyStage: policy.stage,
        payload,
        reason: verdict.reason,
      });
    }

    recordAuditEntry(db, {
      threadId: context.thread.id,
      providerId: context.providerId,
      permissionMode: context.permissionMode,
      subjectKind: payload.subject.kind,
      subjectSummary: policy.summary,
      stage: verdict.stage,
      decision: verdict.decision,
      reason: verdict.reason,
      judgeProviderId: verdict.judgeProviderId,
      judgeModel: verdict.judgeModel,
      durationMs: Date.now() - startedAt,
    });
    bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });

    if (
      verdict.decision === "deny" ||
      verdict.decision === "deny_suggest_bypass"
    ) {
      const feedback =
        verdict.modelFeedback ??
        formatModelFeedback({
          decision: verdict.decision,
          reason: verdict.reason,
          bypassPrompt: verdict.bypassPrompt,
          subjectSummary: policy.summary,
        });
      if (
        config.sendSteerFeedbackOnDeny &&
        providerNeedsSteerFeedback(context.providerId)
      ) {
        scheduleSteerFeedback(context.thread.id, feedback);
      }
      return {
        action: "deny",
        reason: feedback,
      };
    }

    return {
      action: verdict.decision,
      reason: verdict.reason,
    };
  }

  async function resolveTestProjectAndEnvironment(args: {
    projectId?: string;
    environmentId?: string;
    cwd?: string;
  }): Promise<{
    projectId: string;
    environmentId: string | null;
    cwd: string;
  } | null> {
    if (args.projectId && args.environmentId) {
      return {
        projectId: args.projectId,
        environmentId: args.environmentId,
        cwd: args.cwd ?? process.cwd(),
      };
    }
    const projects = await bb.sdk.projects.list();
    const project = args.projectId
      ? projects.find((p) => p.id === args.projectId)
      : projects[0];
    if (!project) return null;

    const environments = await bb.sdk.environments.list({
      projectId: project.id,
      limit: 100,
    });
    const env = args.environmentId
      ? environments.find((e) => e.id === args.environmentId)
      : environments.find((e) => e.path !== null) ?? environments[0];

    return {
      projectId: project.id,
      environmentId: env?.id ?? null,
      cwd: args.cwd ?? env?.path ?? process.cwd(),
    };
  }

  async function runDryRunTest(input: {
    command: string;
    cwd?: string;
    goal?: string;
    projectId?: string;
    environmentId?: string;
  }) {
    const startedAt = Date.now();
    const config = await readConfig();
    const targetEnv = await resolveTestProjectAndEnvironment(input);
    const cwd = input.cwd ?? targetEnv?.cwd ?? process.cwd();
    const payload = {
      kind: "approval" as const,
      subject: {
        kind: "command" as const,
        itemId: "dry-run-item",
        command: input.command,
        cwd,
        actions: [],
        sessionGrant: null,
      },
      reason: input.goal ?? null,
      availableDecisions: ["allow_once", "deny"] as ("allow_once" | "deny")[],
    };

    const policy = evaluateDeterministicPolicy({ payload, cwd, config });
    if (policy.stage === "rules") {
      return {
        stage: "rules" as const,
        decision: policy.decision,
        reason: policy.reason,
        modelFeedback:
          policy.decision === "deny"
            ? formatModelFeedback({
                decision: "deny",
                reason: policy.reason,
                subjectSummary: policy.summary,
              })
            : null,
        judgeProviderId: null,
        judgeModel: null,
        durationMs: Date.now() - startedAt,
      };
    }

    if (!targetEnv) {
      if (policy.stage === "needs_bypass_check") {
        return {
          stage: "rules" as const,
          decision: "deny_suggest_bypass" as const,
          reason: policy.ruleReason,
          modelFeedback: formatModelFeedback({
            decision: "deny_suggest_bypass",
            reason: policy.ruleReason,
            subjectSummary: policy.summary,
          }),
          judgeProviderId: null,
          judgeModel: null,
          durationMs: Date.now() - startedAt,
        };
      }
      return {
        stage: "fallback" as const,
        decision: "ask_user" as const,
        reason: "No project environment available to run LLM judge",
        modelFeedback: null,
        judgeProviderId: config.judgeProviderId || null,
        judgeModel: config.judgeModel || null,
        durationMs: Date.now() - startedAt,
      };
    }

    const verdict = await judge.evaluate({
      projectId: targetEnv.projectId,
      environmentId: targetEnv.environmentId,
      threadId: null,
      threadTitle: "Dry-run test",
      sourceProviderId: "dry-run",
      cwd,
      payload,
      config,
      ...(policy.stage === "needs_bypass_check"
        ? { policyHint: policy.ruleReason }
        : {}),
      goalOverride: input.goal,
    });

    return {
      stage: verdict.stage,
      decision: verdict.decision,
      reason: verdict.reason,
      modelFeedback: verdict.modelFeedback,
      judgeProviderId: verdict.judgeProviderId,
      judgeModel: verdict.judgeModel,
      durationMs: Date.now() - startedAt,
    };
  }

  bb.experimental_hooks.on("interaction.approval", evaluateApproval);

  bb.rpc.register(autoReviewerRpcContract, {
    async getState() {
      const [config, providers] = await Promise.all([
        readConfig(),
        listAvailableProvidersAndModels(),
      ]);
      return {
        config,
        providers,
        recentAudit: listAuditEntries(db, 40),
      };
    },
    async updateConfig(patch) {
      const config = await writeConfig(patch);
      return { config };
    },
    async listModels(input) {
      const providers = await listAvailableProvidersAndModels(
        input?.providerId,
      );
      return { providers };
    },
    async listAudit(input) {
      return { entries: listAuditEntries(db, input?.limit ?? 50) };
    },
    async clearAudit() {
      clearAuditEntries(db);
      bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });
      return { ok: true as const };
    },
    async testDecision(input) {
      return runDryRunTest(input);
    },
  });

  bb.cli.register(
    defineCli({
      name: "auto-review",
      summary:
        "Configure and inspect the universal BB Auto-Reviewer across all providers",
      commands: {
        status: cliCommand({
          summary:
            "Show current auto-reviewer configuration and resolved judge model",
          options: { json: JSON_OPTION },
          async run({ options }) {
            const config = await readConfig();
            const resolved = await judge.resolveTarget(config).catch(() => null);
            if (options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ config, resolved }, null, 2) + "\n",
              };
            }
            const lines = [
              `Enabled: ${config.enabled ? "yes" : "no"}`,
              `Escalation Style: ${config.escalationStyle}`,
              `Steer Feedback on Deny (Codex/ACP): ${config.sendSteerFeedbackOnDeny ? "yes" : "no"}`,
              `Apply to Accept Edits: ${config.applyToAcceptEdits ? "yes" : "no"}`,
              `Strict Git Writes: ${config.strictGitWrites ? "yes" : "no"}`,
              `Configured Judge: ${config.judgeProviderId || "(auto)"} / ${config.judgeModel || "(auto)"} (reasoning: ${config.judgeReasoningLevel})`,
              `Resolved Judge: ${resolved ? `${resolved.providerId} / ${resolved.model}` : "(none available)"}`,
              `Timeout: ${config.judgeTimeoutMs}ms`,
              `Max Warm Turns: ${config.maxWarmTurns}`,
            ];
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),
        config: cliCommand({
          summary: "Update auto-reviewer settings",
          options: {
            enable: { type: "boolean", description: "Enable auto-reviewer" },
            disable: { type: "boolean", description: "Disable auto-reviewer" },
            "escalation-style": {
              type: "enum",
              values: ["claude-code", "card"] as const,
              description:
                "claude-code: deny with explanation & suggest asking user to bypass; card: show BB approval card directly",
            },
            "steer-feedback": {
              type: "enum",
              values: ["true", "false"] as const,
              description:
                "Deliver denial reason via steer-if-active for Codex and ACP providers",
            },
            provider: { type: "string", description: "Judge provider ID" },
            model: { type: "string", description: "Judge model ID" },
            reasoning: {
              type: "enum",
              values: ["none", "low", "medium", "high"] as const,
              description: "Judge reasoning level",
            },
            "timeout-ms": {
              type: "integer",
              min: 2000,
              max: 60000,
              description: "Judge timeout in milliseconds",
            },
            "max-warm-turns": {
              type: "integer",
              min: 1,
              max: 100,
              description: "Warm judge turns before recycling session",
            },
            "strict-git-writes": {
              type: "enum",
              values: ["true", "false"] as const,
              description: "Require human confirmation for git write commands",
            },
            "apply-to-accept-edits": {
              type: "enum",
              values: ["true", "false"] as const,
              description: "Also review approvals in accept-edits mode",
            },
            "custom-rules": {
              type: "string",
              description:
                "Extra custom instructions appended to the judge prompt",
            },
            json: JSON_OPTION,
          },
          async run({ options }) {
            if (options.enable && options.disable) {
              throw new PluginCliError(
                "Cannot pass both --enable and --disable",
                { code: "invalid_arguments" },
              );
            }
            const patch: AutoReviewerConfigPatch = {};
            if (options.enable) patch.enabled = true;
            if (options.disable) patch.enabled = false;
            if (options["escalation-style"] !== undefined) {
              patch.escalationStyle = options["escalation-style"];
            }
            if (options["steer-feedback"] !== undefined) {
              patch.sendSteerFeedbackOnDeny =
                options["steer-feedback"] === "true";
            }
            if (options.provider !== undefined) {
              patch.judgeProviderId = options.provider;
            }
            if (options.model !== undefined) {
              patch.judgeModel = options.model;
            }
            if (options.reasoning !== undefined) {
              patch.judgeReasoningLevel = options.reasoning;
            }
            if (options["timeout-ms"] !== undefined) {
              patch.judgeTimeoutMs = options["timeout-ms"];
            }
            if (options["max-warm-turns"] !== undefined) {
              patch.maxWarmTurns = options["max-warm-turns"];
            }
            if (options["strict-git-writes"] !== undefined) {
              patch.strictGitWrites = options["strict-git-writes"] === "true";
            }
            if (options["apply-to-accept-edits"] !== undefined) {
              patch.applyToAcceptEdits =
                options["apply-to-accept-edits"] === "true";
            }
            if (options["custom-rules"] !== undefined) {
              patch.customRulesPrompt = options["custom-rules"];
            }
            try {
              const updated = await writeConfig(patch);
              if (options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ config: updated }, null, 2) + "\n",
                };
              }
              return {
                exitCode: 0,
                stdout: `Updated auto-reviewer config: enabled=${updated.enabled}, style=${updated.escalationStyle}, judge=${updated.judgeProviderId || "(auto)"}/${updated.judgeModel || "(auto)"}\n`,
              };
            } catch (error) {
              throw new PluginCliError(
                error instanceof Error ? error.message : String(error),
                { code: "invalid_arguments" },
              );
            }
          },
        }),
        models: cliCommand({
          summary: "List available BB providers and models usable as the judge",
          options: {
            provider: { type: "string", description: "Filter by provider ID" },
            json: JSON_OPTION,
          },
          async run({ options }) {
            const providers = await listAvailableProvidersAndModels(
              options.provider,
            );
            if (options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ providers }, null, 2) + "\n",
              };
            }
            const lines: string[] = [];
            for (const provider of providers) {
              lines.push(
                `${provider.id} (${provider.displayName}) [${provider.available ? "available" : "unavailable"}]`,
              );
              for (const model of provider.models) {
                lines.push(`  - ${model.id} (${model.displayName})`);
              }
            }
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),
        log: cliCommand({
          summary: "Show recent auto-reviewer audit decisions",
          options: {
            limit: {
              type: "integer",
              min: 1,
              max: 500,
              description: "Maximum rows to display",
            },
            clear: { type: "boolean", description: "Clear audit log" },
            json: JSON_OPTION,
          },
          async run({ options }) {
            if (options.clear) {
              clearAuditEntries(db);
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify({ ok: true }) + "\n"
                  : "Audit log cleared.\n",
              };
            }
            const entries = listAuditEntries(db, options.limit ?? 20);
            if (options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ entries }, null, 2) + "\n",
              };
            }
            if (entries.length === 0) {
              return {
                exitCode: 0,
                stdout: "No approval decisions recorded yet.\n",
              };
            }
            const lines = entries.map(
              (entry) =>
                `[${new Date(entry.createdAt).toISOString()}] ${entry.decision.toUpperCase()} (${entry.stage}, ${entry.durationMs}ms) [${entry.providerId}] ${entry.subjectSummary} — ${entry.reason}`,
            );
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),
        test: cliCommand({
          summary: "Dry-run a command through the rules + LLM judge pipeline",
          options: {
            command: {
              type: "string",
              required: true,
              description: "Shell command to evaluate",
            },
            cwd: { type: "string", description: "Workspace directory" },
            goal: { type: "string", description: "Simulated user task/goal" },
            project: {
              type: "string",
              description: "Project ID for judge thread",
            },
            environment: {
              type: "string",
              description: "Environment ID for judge thread",
            },
            json: JSON_OPTION,
          },
          async run({ options }) {
            const result = await runDryRunTest({
              command: options.command,
              cwd: options.cwd,
              goal: options.goal,
              projectId: options.project,
              environmentId: options.environment,
            });
            if (options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(result, null, 2) + "\n",
              };
            }
            return {
              exitCode: 0,
              stdout:
                `Decision: ${result.decision} (stage=${result.stage}, ${result.durationMs}ms)\n` +
                (result.judgeModel
                  ? `Judge: ${result.judgeProviderId} / ${result.judgeModel}\n`
                  : "") +
                `Reason: ${result.reason}\n` +
                (result.modelFeedback
                  ? `\nModel Feedback:\n${result.modelFeedback}\n`
                  : ""),
            };
          },
        }),
      },
    }),
  );

  bb.onDispose(async () => {
    for (const timer of pendingSteerTimers) {
      clearTimeout(timer);
    }
    pendingSteerTimers.clear();
    approvalCache.clear();
    await judge.dispose();
  });
}
