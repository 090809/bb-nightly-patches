import path from "node:path";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { BbLoopbackClient } from "./src/bb-client.js";
import { exportFullThreadMarkdown } from "./src/export-markdown.js";
import { LiveThreadBridge } from "./src/live-bridge.js";
import type { ShareRecord } from "./src/shared-types.js";
import { CUSTOM_SLUG_PATTERN, SHARE_MIGRATIONS, ShareStore } from "./src/store.js";
import { ReadOnlyViewerServer } from "./src/viewer-server.js";
import { WorkflowsReader } from "./src/workflows-reader.js";
import {
  MAX_PASSPHRASE_LENGTH,
  MIN_PASSPHRASE_LENGTH,
  WriteAuthManager,
} from "./src/write-auth.js";

const shareSummarySchema = z.object({
  token: z.string(),
  threadId: z.string(),
  url: z.string(),
  titleOverride: z.string().nullable(),
  threadTitle: z.string().nullable(),
  showTools: z.boolean(),
  showThinking: z.boolean(),
  maskLocalPaths: z.boolean(),
  showAttachments: z.boolean(),
  includeSubthreads: z.boolean(),
  allowWrite: z.boolean(),
  createdAt: z.number(),
  expiresAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  activeViewers: z.number().int().nonnegative(),
});

export type ShareSummary = z.infer<typeof shareSummarySchema>;

const shareDefaultsSchema = z.object({
  showTools: z.boolean(),
  showThinking: z.boolean(),
  maskLocalPaths: z.boolean(),
  showAttachments: z.boolean(),
  includeSubthreads: z.boolean(),
});

export type ShareDefaults = z.infer<typeof shareDefaultsSchema>;

const shareWriteSecretStatusSchema = z.object({
  configured: z.boolean(),
  version: z.number().int().nonnegative(),
  updatedAt: z.number().nullable(),
});

const shareStatusSchema = z.object({
  running: z.boolean(),
  bindHost: z.string(),
  port: z.number().int(),
  publicBaseUrl: z.string(),
  totalViewers: z.number().int().nonnegative(),
  viewersByToken: z.record(z.string(), z.number().int().nonnegative()),
  writeEnabled: z.boolean(),
  writeSecret: shareWriteSecretStatusSchema,
  defaults: shareDefaultsSchema,
});

export type ShareStatus = z.infer<typeof shareStatusSchema>;

export const rpcContract = defineRpcContract({
  shares_status: {
    input: z.null(),
    output: shareStatusSchema,
  },
  shares_list: {
    input: z
      .object({
        threadId: z.string().min(1).optional(),
        includeRevoked: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z.object({
      shares: z.array(shareSummarySchema),
    }),
  },
  shares_by_threads: {
    input: z
      .object({
        threadIds: z.array(z.string().min(1)).max(500),
      })
      .strict(),
    output: z.object({
      byThread: z.record(z.string(), z.array(shareSummarySchema)),
    }),
  },
  shares_create: {
    input: z
      .object({
        threadId: z.string().min(1),
        showTools: z.boolean().optional(),
        showThinking: z.boolean().optional(),
        maskLocalPaths: z.boolean().optional(),
        showAttachments: z.boolean().optional(),
        includeSubthreads: z.boolean().optional(),
        allowWrite: z.boolean().optional(),
        titleOverride: z.string().trim().max(200).nullable().optional(),
        expiresInMs: z.number().int().positive().nullable().optional(),
        customSlug: z.string().trim().max(64).nullable().optional(),
      })
      .strict(),
    output: shareSummarySchema,
  },
  shares_update: {
    input: z
      .object({
        token: z.string().min(1),
        showTools: z.boolean().optional(),
        showThinking: z.boolean().optional(),
        maskLocalPaths: z.boolean().optional(),
        showAttachments: z.boolean().optional(),
        includeSubthreads: z.boolean().optional(),
        allowWrite: z.boolean().optional(),
        titleOverride: z.string().trim().max(200).nullable().optional(),
        expiresAt: z.number().int().positive().nullable().optional(),
      })
      .strict(),
    output: shareSummarySchema,
  },
  shares_write_secret_set: {
    input: z
      .object({
        passphrase: z.string().min(MIN_PASSPHRASE_LENGTH).max(MAX_PASSPHRASE_LENGTH),
      })
      .strict(),
    output: shareWriteSecretStatusSchema,
  },
  shares_write_secret_clear: {
    input: z.null(),
    output: shareWriteSecretStatusSchema,
  },
  shares_revoke: {
    input: z.object({ token: z.string().min(1) }).strict(),
    output: z.object({ revoked: z.boolean(), token: z.string() }),
  },
  shares_export_markdown: {
    input: z
      .object({
        threadId: z.string().min(1),
        showTools: z.boolean().optional(),
        showThinking: z.boolean().optional(),
        maskLocalPaths: z.boolean().optional(),
        includeSubthreads: z.boolean().optional(),
        titleOverride: z.string().trim().max(200).nullable().optional(),
      })
      .strict(),
    output: z.object({
      filename: z.string(),
      markdown: z.string(),
    }),
  },
});

export const SHARES_CHANGED_CHANNEL = "shares-changed";

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function buildShareUrl(baseUrl: string, token: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return `${base}/s/${encodeURIComponent(token)}`;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    publicBaseUrl: {
      type: "string",
      label: "Public base URL",
      default: "https://share.example.com",
      experimental_schema: z
        .string()
        .trim()
        .refine(
          (val) => /^https?:\/\/[^/\s]+/i.test(val),
          "Must be a valid http:// or https:// URL",
        ),
    },
    bindHost: {
      type: "string",
      label: "Read-only server bind host",
      default: "127.0.0.1",
      experimental_schema: z.string().trim().min(1),
    },
    port: {
      type: "number",
      label: "Read-only server port",
      default: 38890,
      experimental_schema: z.number().int().min(1024).max(65535),
    },
    defaultShowTools: {
      type: "boolean",
      label: "Show tool calls & diffs by default",
      default: true,
    },
    defaultShowThinking: {
      type: "boolean",
      label: "Show reasoning / thinking by default",
      default: true,
    },
    defaultMaskLocalPaths: {
      type: "boolean",
      label: "Mask local home paths (/Users/...) by default",
      default: true,
    },
    defaultShowAttachments: {
      type: "boolean",
      label: "Show image attachments by default",
      default: true,
    },
    defaultIncludeSubthreads: {
      type: "boolean",
      label: "Include sub-threads by default",
      default: true,
    },
    allowWriteShares: {
      type: "boolean",
      label: "Allow write-enabled share links (master switch, off by default)",
      default: false,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...SHARE_MIGRATIONS]);
  const store = new ShareStore(db);
  const writeAuth = new WriteAuthManager(store);

  const bbClient = new BbLoopbackClient(() => bb.server.loopbackBaseUrl);
  const workflowsReader = new WorkflowsReader(
    path.join(bb.server.experimental_dataDir, "plugins", "workflows", "data.db"),
  );

  let globalWriteEnabled = (await settings.get()).allowWriteShares;

  let publishTimer: NodeJS.Timeout | null = null;
  function publishChanged(reason: string): void {
    if (publishTimer !== null) return;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      try {
        bb.realtime.publish(SHARES_CHANGED_CHANNEL, { reason, ts: Date.now() });
      } catch {}
    }, 50);
  }

  const liveBridge = new LiveThreadBridge(
    () => bb.server.loopbackBaseUrl,
    bbClient,
    store,
    bb.log,
    () => publishChanged("viewers"),
    workflowsReader,
    () => globalWriteEnabled && writeAuth.isConfigured(),
  );

  let activeServer: ReadOnlyViewerServer | null = null;
  let restartWake: (() => void) | null = null;

  settings.onChange((next, prev) => {
    globalWriteEnabled = next.allowWriteShares;
    if (next.allowWriteShares !== prev.allowWriteShares) {
      liveBridge.notifyAllSharesPolicyChanged();
    }
    if (next.bindHost !== prev.bindHost || next.port !== prev.port) {
      restartWake?.();
    }
    publishChanged("settings");
  });

  async function resolveThreadTitle(threadId: string): Promise<string | null> {
    try {
      const thread = await bbClient.getThread(threadId);
      if (thread !== null && typeof thread.raw.title === "string") {
        return thread.raw.title;
      }
    } catch {}
    return null;
  }

  async function toSummary(
    record: ShareRecord,
    baseUrl: string,
    titleCache?: Map<string, string | null>,
  ): Promise<ShareSummary> {
    let threadTitle: string | null = null;
    if (titleCache !== undefined && titleCache.has(record.threadId)) {
      threadTitle = titleCache.get(record.threadId) ?? null;
    } else {
      threadTitle = await resolveThreadTitle(record.threadId);
      titleCache?.set(record.threadId, threadTitle);
    }
    const { viewersByToken } = liveBridge.getViewerStats();
    return {
      token: record.token,
      threadId: record.threadId,
      url: buildShareUrl(baseUrl, record.token),
      titleOverride: record.titleOverride,
      threadTitle,
      showTools: record.showTools,
      showThinking: record.showThinking,
      maskLocalPaths: record.maskLocalPaths,
      showAttachments: record.showAttachments,
      includeSubthreads: record.includeSubthreads,
      allowWrite: record.allowWrite,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      revokedAt: record.revokedAt,
      activeViewers: viewersByToken[record.token] ?? 0,
    };
  }

  function assertCanEnableWrite(cfg: { allowWriteShares: boolean }): void {
    if (!cfg.allowWriteShares) {
      throw new experimental_PluginRpcRefusal({
        code: "forbidden",
        message:
          'Write access is globally disabled. Enable "Allow write-enabled share links" in Share settings first.',
      });
    }
    if (!writeAuth.isConfigured()) {
      throw new experimental_PluginRpcRefusal({
        code: "forbidden",
        message:
          "Set a write passphrase in Share settings (or `bb share write-secret set`) before enabling writing on a link.",
      });
    }
  }

  async function createShareForThread(args: {
    threadId: string;
    showTools?: boolean;
    showThinking?: boolean;
    maskLocalPaths?: boolean;
    showAttachments?: boolean;
    includeSubthreads?: boolean;
    allowWrite?: boolean;
    titleOverride?: string | null;
    expiresInMs?: number | null;
    customSlug?: string | null;
  }): Promise<ShareSummary> {
    const thread = await bbClient.getThread(args.threadId);
    if (thread === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Thread "${args.threadId}" not found`,
      });
    }

    const cfg = await settings.get();
    const allowWrite = args.allowWrite === true;
    if (allowWrite) {
      assertCanEnableWrite(cfg);
    }

    const slug =
      args.customSlug !== undefined && args.customSlug !== null && args.customSlug.trim() !== ""
        ? args.customSlug.trim()
        : null;
    if (slug !== null && !CUSTOM_SLUG_PATTERN.test(slug)) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message:
          "Custom slug must be 3-64 characters of lowercase letters, digits, '-' or '_'",
      });
    }
    if (slug !== null && store.getByToken(slug) !== null) {
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `Share link "${slug}" already exists`,
      });
    }

    const expiresAt =
      args.expiresInMs !== undefined && args.expiresInMs !== null
        ? Date.now() + args.expiresInMs
        : null;
    const titleOverride =
      args.titleOverride !== undefined &&
      args.titleOverride !== null &&
      args.titleOverride.trim() !== ""
        ? args.titleOverride.trim()
        : null;

    const record = store.create({
      threadId: args.threadId,
      showTools: args.showTools ?? cfg.defaultShowTools,
      showThinking: args.showThinking ?? cfg.defaultShowThinking,
      maskLocalPaths: args.maskLocalPaths ?? cfg.defaultMaskLocalPaths,
      showAttachments: args.showAttachments ?? cfg.defaultShowAttachments,
      includeSubthreads: args.includeSubthreads ?? cfg.defaultIncludeSubthreads,
      allowWrite,
      titleOverride,
      expiresAt,
      customSlug: slug,
    });

    publishChanged("created");
    const title = typeof thread.raw.title === "string" ? thread.raw.title : null;
    const cache = new Map<string, string | null>([[args.threadId, title]]);
    return toSummary(record, cfg.publicBaseUrl, cache);
  }

  bb.rpc.register(rpcContract, {
    shares_status: async () => {
      const cfg = await settings.get();
      globalWriteEnabled = cfg.allowWriteShares;
      const addr = activeServer?.address ?? null;
      const stats = liveBridge.getViewerStats();
      return {
        running: addr !== null,
        bindHost: addr?.host ?? cfg.bindHost,
        port: addr?.port ?? cfg.port,
        publicBaseUrl: normalizeBaseUrl(cfg.publicBaseUrl),
        totalViewers: stats.totalViewers,
        viewersByToken: stats.viewersByToken,
        writeEnabled: cfg.allowWriteShares,
        writeSecret: writeAuth.getStatus(),
        defaults: {
          showTools: cfg.defaultShowTools,
          showThinking: cfg.defaultShowThinking,
          maskLocalPaths: cfg.defaultMaskLocalPaths,
          showAttachments: cfg.defaultShowAttachments,
          includeSubthreads: cfg.defaultIncludeSubthreads,
        },
      };
    },
    shares_list: async (input) => {
      const cfg = await settings.get();
      const records = store.list({
        threadId: input?.threadId,
        includeRevoked: input?.includeRevoked,
      });
      const cache = new Map<string, string | null>();
      const shares = await Promise.all(
        records.map((r) => toSummary(r, cfg.publicBaseUrl, cache)),
      );
      return { shares };
    },
    shares_by_threads: async ({ threadIds }) => {
      const cfg = await settings.get();
      const grouped = store.listActiveTokensByThreadIds(threadIds);
      const { viewersByToken } = liveBridge.getViewerStats();
      const byThread: Record<string, ShareSummary[]> = {};
      for (const [threadId, records] of Object.entries(grouped)) {
        byThread[threadId] = records.map((r) => ({
          token: r.token,
          threadId: r.threadId,
          url: buildShareUrl(cfg.publicBaseUrl, r.token),
          titleOverride: r.titleOverride,
          threadTitle: null,
          showTools: r.showTools,
          showThinking: r.showThinking,
          maskLocalPaths: r.maskLocalPaths,
          showAttachments: r.showAttachments,
          includeSubthreads: r.includeSubthreads,
          allowWrite: r.allowWrite,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          revokedAt: r.revokedAt,
          activeViewers: viewersByToken[r.token] ?? 0,
        }));
      }
      return { byThread };
    },
    shares_create: async (input) => createShareForThread(input),
    shares_update: async (input) => {
      const cfg = await settings.get();
      if (input.allowWrite === true) {
        assertCanEnableWrite(cfg);
      }
      const updated = store.update({
        token: input.token,
        showTools: input.showTools,
        showThinking: input.showThinking,
        maskLocalPaths: input.maskLocalPaths,
        showAttachments: input.showAttachments,
        includeSubthreads: input.includeSubthreads,
        allowWrite: input.allowWrite,
        titleOverride:
          input.titleOverride === undefined
            ? undefined
            : input.titleOverride !== null && input.titleOverride.trim() !== ""
              ? input.titleOverride.trim()
              : null,
        expiresAt: input.expiresAt,
      });
      if (updated === null) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Share "${input.token}" not found`,
        });
      }
      liveBridge.notifyShareUpdated(updated.token);
      publishChanged("updated");
      return toSummary(updated, cfg.publicBaseUrl);
    },
    shares_write_secret_set: async ({ passphrase }) => {
      try {
        const status = writeAuth.setPassphrase(passphrase);
        liveBridge.notifyAllSharesPolicyChanged();
        publishChanged("write-secret");
        return status;
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    shares_write_secret_clear: async () => {
      const status = writeAuth.clearPassphrase();
      liveBridge.notifyAllSharesPolicyChanged();
      publishChanged("write-secret");
      return status;
    },
    shares_revoke: async ({ token }) => {
      const revoked = store.revokeByToken(token);
      if (revoked === null) {
        return { revoked: false, token };
      }
      liveBridge.revokeToken(token);
      publishChanged("revoked");
      return { revoked: true, token };
    },
    shares_export_markdown: async (input) => {
      const cfg = await settings.get();
      const syntheticShare: ShareRecord = {
        token: "export",
        threadId: input.threadId,
        showTools: input.showTools ?? cfg.defaultShowTools,
        showThinking: input.showThinking ?? cfg.defaultShowThinking,
        maskLocalPaths: input.maskLocalPaths ?? cfg.defaultMaskLocalPaths,
        showAttachments: true,
        includeSubthreads:
          input.includeSubthreads ?? cfg.defaultIncludeSubthreads,
        allowWrite: false,
        titleOverride:
          input.titleOverride !== undefined &&
          input.titleOverride !== null &&
          input.titleOverride.trim() !== ""
            ? input.titleOverride.trim()
            : null,
        createdAt: Date.now(),
        expiresAt: null,
        revokedAt: null,
      };
      const exported = await exportFullThreadMarkdown(
        bbClient,
        syntheticShare,
        syntheticShare.threadId,
        workflowsReader,
      );
      if (exported === null) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Thread "${input.threadId}" not found`,
        });
      }
      return {
        filename: exported.filename.utf8,
        markdown: exported.markdown,
      };
    },
  });

  bb.cli.register(
    defineCli({
      name: "share",
      summary: "Create, list, and revoke live read-only thread share links",
      commands: {
        create: cliCommand({
          summary: "Create a live read-only share link for a thread",
          positionals: [
            {
              name: "threadId",
              description: "Thread ID (defaults to current thread)",
              required: false,
            },
          ],
          options: {
            "no-tools": {
              type: "boolean",
              description: "Hide tool calls, commands, and diffs",
            },
            "no-thinking": {
              type: "boolean",
              description: "Hide reasoning/thinking blocks",
            },
            "no-mask-paths": {
              type: "boolean",
              description: "Keep raw local paths instead of masking /Users/...",
            },
            "no-attachments": {
              type: "boolean",
              description: "Hide image attachments",
            },
            "no-subthreads": {
              type: "boolean",
              description: "Do not include child/sub-threads",
            },
            "allow-write": {
              type: "boolean",
              description:
                "Allow passphrase-unlocked text replies on this link (default: false; requires master switch + passphrase)",
            },
            title: {
              type: "string",
              description: "Custom public title override",
            },
            slug: {
              type: "string",
              description: "Optional custom URL slug (3-64 lowercase chars)",
            },
            expires: {
              type: "duration",
              defaultUnit: "h",
              description: "Optional expiry duration (e.g. 24h, 7d)",
            },
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.threadId ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("Missing threadId", {
                code: "missing_thread_id",
                hint: "Pass a thread id: `bb share create thr_...`",
              });
            }
            const created = await createShareForThread({
              threadId,
              showTools: input.options["no-tools"] ? false : undefined,
              showThinking: input.options["no-thinking"] ? false : undefined,
              maskLocalPaths: input.options["no-mask-paths"] ? false : undefined,
              showAttachments: input.options["no-attachments"]
                ? false
                : undefined,
              includeSubthreads: input.options["no-subthreads"]
                ? false
                : undefined,
              allowWrite: input.options["allow-write"] === true,
              titleOverride: input.options.title ?? null,
              customSlug: input.options.slug ?? null,
              expiresInMs: input.options.expires ?? null,
            });
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(created, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: [
                created.url,
                `Token: ${created.token}`,
                `Thread: ${created.threadId}${created.threadTitle ? ` (${created.threadTitle})` : ""}`,
                `Options: tools=${created.showTools} thinking=${created.showThinking} maskPaths=${created.maskLocalPaths} attachments=${created.showAttachments} subthreads=${created.includeSubthreads} allowWrite=${created.allowWrite}`,
              ].join("\n"),
            };
          },
        }),
        update: cliCommand({
          summary: "Update flags on an existing share link (e.g. toggle write access)",
          positionals: [
            {
              name: "token",
              description: "Share token or custom slug",
              required: true,
            },
          ],
          options: {
            "allow-write": {
              type: "boolean",
              description:
                "Enable passphrase-unlocked writing on this link (requires master switch + passphrase)",
            },
            "read-only": {
              type: "boolean",
              description: "Disable writing and return this link to strictly read-only",
            },
            "no-tools": {
              type: "boolean",
              description: "Hide tool calls and diffs",
            },
            tools: {
              type: "boolean",
              description: "Show tool calls and diffs",
            },
            "no-thinking": {
              type: "boolean",
              description: "Hide reasoning/thinking blocks",
            },
            thinking: {
              type: "boolean",
              description: "Show reasoning/thinking blocks",
            },
            "no-subthreads": {
              type: "boolean",
              description: "Disable sub-threads",
            },
            subthreads: {
              type: "boolean",
              description: "Enable sub-threads",
            },
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input) {
            if (input.options["allow-write"] && input.options["read-only"]) {
              throw new PluginCliError(
                "Pass either --allow-write or --read-only, not both",
                { code: "conflicting_options" },
              );
            }
            const cfg = await settings.get();
            const allowWrite = input.options["allow-write"]
              ? true
              : input.options["read-only"]
                ? false
                : undefined;
            if (allowWrite === true) {
              assertCanEnableWrite(cfg);
            }
            const updated = store.update({
              token: input.positionals.token,
              allowWrite,
              showTools: input.options.tools
                ? true
                : input.options["no-tools"]
                  ? false
                  : undefined,
              showThinking: input.options.thinking
                ? true
                : input.options["no-thinking"]
                  ? false
                  : undefined,
              includeSubthreads: input.options.subthreads
                ? true
                : input.options["no-subthreads"]
                  ? false
                  : undefined,
            });
            if (updated === null) {
              throw new PluginCliError(
                `Share "${input.positionals.token}" not found`,
                { code: "share_not_found" },
              );
            }
            liveBridge.notifyShareUpdated(updated.token);
            publishChanged("updated");
            const summary = await toSummary(updated, cfg.publicBaseUrl);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(summary, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: [
                summary.url,
                `Options: tools=${summary.showTools} thinking=${summary.showThinking} maskPaths=${summary.maskLocalPaths} attachments=${summary.showAttachments} subthreads=${summary.includeSubthreads} allowWrite=${summary.allowWrite}`,
              ].join("\n"),
            };
          },
        }),
        "write-secret": cliCommand({
          summary: "Check, set, or clear the personal write passphrase (stored hashed)",
          positionals: [
            {
              name: "action",
              description: "status | set | clear",
              required: true,
            },
          ],
          options: {
            passphrase: {
              type: "string",
              stdin: true,
              description:
                "New write passphrase (prefer --passphrase-stdin so it stays out of shell history)",
            },
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input) {
            const action = input.positionals.action.trim().toLowerCase();
            if (action === "status") {
              const cfg = await settings.get();
              const secret = writeAuth.getStatus();
              const payload = {
                writeEnabled: cfg.allowWriteShares,
                ...secret,
              };
              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) };
              }
              return {
                exitCode: 0,
                stdout: [
                  `Master switch (allowWriteShares): ${payload.writeEnabled ? "enabled" : "disabled"}`,
                  `Write passphrase: ${payload.configured ? `configured (v${payload.version})` : "not configured"}`,
                ].join("\n"),
              };
            }
            if (action === "set") {
              const raw = input.options.passphrase;
              const passphrase =
                typeof raw === "string" ? raw.replace(/\r?\n$/, "") : "";
              if (!passphrase) {
                throw new PluginCliError("Missing passphrase", {
                  code: "missing_passphrase",
                  hint: "Pipe it via stdin: `printf '%s' \"$SECRET\" | bb share write-secret set --passphrase-stdin`",
                });
              }
              let status;
              try {
                status = writeAuth.setPassphrase(passphrase);
              } catch (error) {
                throw new PluginCliError(
                  error instanceof Error ? error.message : String(error),
                  { code: "invalid_passphrase" },
                );
              }
              liveBridge.notifyAllSharesPolicyChanged();
              publishChanged("write-secret");
              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(status, null, 2) };
              }
              return {
                exitCode: 0,
                stdout: `Write passphrase updated (v${status.version}). Existing viewer write sessions were invalidated.`,
              };
            }
            if (action === "clear") {
              const status = writeAuth.clearPassphrase();
              liveBridge.notifyAllSharesPolicyChanged();
              publishChanged("write-secret");
              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(status, null, 2) };
              }
              return {
                exitCode: 0,
                stdout:
                  "Write passphrase cleared. All share links are now strictly read-only.",
              };
            }
            throw new PluginCliError(
              `Unknown write-secret action "${input.positionals.action}"`,
              {
                code: "invalid_action",
                hint: "Use one of: status, set, clear",
              },
            );
          },
        }),
        list: cliCommand({
          summary: "List active read-only share links",
          options: {
            thread: {
              type: "string",
              description: "Filter by thread ID",
            },
            all: {
              type: "boolean",
              description: "Include revoked and expired links",
            },
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input) {
            const cfg = await settings.get();
            const records = store.list({
              threadId: input.options.thread,
              includeRevoked: input.options.all === true,
            });
            const cache = new Map<string, string | null>();
            const summaries = await Promise.all(
              records.map((r) => toSummary(r, cfg.publicBaseUrl, cache)),
            );
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(summaries, null, 2) };
            }
            if (summaries.length === 0) {
              return { exitCode: 0, stdout: "No share links." };
            }
            const lines = summaries.map((s) => {
              const status = s.revokedAt !== null ? " [revoked]" : "";
              const writeBadge = s.allowWrite ? " [write]" : "";
              const viewers =
                s.activeViewers > 0 ? ` (${s.activeViewers} live)` : "";
              const label = s.titleOverride ?? s.threadTitle ?? s.threadId;
              return `${s.token}  ${s.url}${viewers}${writeBadge}${status}  ${label}`;
            });
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        revoke: cliCommand({
          summary: "Revoke a share token (or all share links for a thread ID)",
          positionals: [
            {
              name: "target",
              description: "Share token or thread ID (thr_...)",
              required: true,
            },
          ],
          options: {
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input) {
            const target = input.positionals.target;
            const byToken = store.revokeByToken(target);
            if (byToken !== null) {
              liveBridge.revokeToken(target);
              publishChanged("revoked");
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify({ revoked: [byToken.token] })
                  : `Revoked share ${byToken.token}`,
              };
            }
            const byThread = store.revokeByThreadId(target);
            if (byThread.length > 0) {
              for (const rec of byThread) {
                liveBridge.revokeToken(rec.token);
              }
              publishChanged("revoked");
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify({ revoked: byThread.map((r) => r.token) })
                  : `Revoked ${byThread.length} share link(s) for ${target}`,
              };
            }
            throw new PluginCliError(`No active share found for "${target}"`, {
              code: "share_not_found",
              hint: "Run `bb share list` to inspect active share tokens.",
            });
          },
        }),
        status: cliCommand({
          summary: "Show read-only viewer server status and live viewer count",
          options: {
            json: {
              type: "boolean",
              description: "Emit JSON output",
            },
          },
          async run(input) {
            const cfg = await settings.get();
            const addr = activeServer?.address ?? null;
            const stats = liveBridge.getViewerStats();
            const activeShares = store.list({ includeRevoked: false }).length;
            const writeSecret = writeAuth.getStatus();
            const payload = {
              running: addr !== null,
              listenUrl: addr ? `http://${addr.host}:${addr.port}` : null,
              publicBaseUrl: normalizeBaseUrl(cfg.publicBaseUrl),
              activeShares,
              totalViewers: stats.totalViewers,
              viewersByToken: stats.viewersByToken,
              writeEnabled: cfg.allowWriteShares,
              writeSecret,
            };
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: [
                `Viewer server: ${payload.running ? payload.listenUrl : "stopped"}`,
                `Public base URL: ${payload.publicBaseUrl}`,
                `Active shares: ${payload.activeShares}`,
                `Live viewers: ${payload.totalViewers}`,
                `Write access: ${payload.writeEnabled ? "enabled (master switch ON)" : "disabled (default)"}`,
                `Write passphrase: ${payload.writeSecret.configured ? `configured (v${payload.writeSecret.version})` : "not set"}`,
              ].join("\n"),
            };
          },
        }),
        export: cliCommand({
          summary: "Export a thread transcript as Markdown to stdout",
          positionals: [
            {
              name: "threadId",
              description: "Thread ID (defaults to current thread)",
              required: false,
            },
          ],
          options: {
            "no-tools": {
              type: "boolean",
              description: "Hide tool calls, commands, and diffs",
            },
            "no-thinking": {
              type: "boolean",
              description: "Hide reasoning/thinking blocks",
            },
            "no-mask-paths": {
              type: "boolean",
              description: "Keep raw local paths instead of masking /Users/...",
            },
            "no-subthreads": {
              type: "boolean",
              description: "Do not append child/sub-threads to the export",
            },
            title: {
              type: "string",
              description: "Custom title override",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.threadId ?? ctx.threadId;
            if (!threadId) {
              throw new PluginCliError("Missing threadId", {
                code: "missing_thread_id",
                hint: "Pass a thread id: `bb share export thr_...`",
              });
            }
            const cfg = await settings.get();
            const exported = await exportFullThreadMarkdown(
              bbClient,
              {
                token: "export",
                threadId,
                showTools: input.options["no-tools"] ? false : cfg.defaultShowTools,
                showThinking: input.options["no-thinking"]
                  ? false
                  : cfg.defaultShowThinking,
                maskLocalPaths: input.options["no-mask-paths"]
                  ? false
                  : cfg.defaultMaskLocalPaths,
                showAttachments: true,
                includeSubthreads: input.options["no-subthreads"]
                  ? false
                  : cfg.defaultIncludeSubthreads,
                allowWrite: false,
                titleOverride: input.options.title ?? null,
                createdAt: Date.now(),
                expiresAt: null,
                revokedAt: null,
              },
              threadId,
              workflowsReader,
            );
            if (exported === null) {
              throw new PluginCliError(`Thread "${threadId}" not found`, {
                code: "thread_not_found",
              });
            }
            return { exitCode: 0, stdout: exported.markdown };
          },
        }),
      },
    }),
  );

  const ownerOf = (thread: {
    parentThreadId?: string | null;
    lifecycleOwnerThreadId?: string | null;
  }) => thread.parentThreadId ?? thread.lifecycleOwnerThreadId ?? null;

  bb.events.on("experimental_thread.events", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.created", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.active", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.idle", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.failed", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.archived", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.unarchived", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("experimental_thread.parentChanged", ({ thread }) => {
    liveBridge.notifyThreadTreeChanged(thread.id, ownerOf(thread));
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    const revoked = store.revokeByThreadId(thread.id);
    liveBridge.notifyThreadDeleted(thread.id);
    if (revoked.length > 0) {
      publishChanged("thread-deleted");
    }
  });

  bb.background.service("viewer-server", {
    async start(signal) {
      while (!signal.aborted) {
        const cfg = await settings.get();
        const server = new ReadOnlyViewerServer({
          bindHost: cfg.bindHost,
          port: cfg.port,
          store,
          bbClient,
          liveBridge,
          workflowsReader,
          writeAuth,
          isGlobalWriteEnabled: () => globalWriteEnabled,
          log: bb.log,
        });
        activeServer = server;
        await server.start();
        publishChanged("server-started");

        await new Promise<void>((resolve) => {
          const done = () => {
            restartWake = null;
            signal.removeEventListener("abort", done);
            resolve();
          };
          restartWake = done;
          signal.addEventListener("abort", done, { once: true });
        });

        activeServer = null;
        await server.stop();
        publishChanged("server-stopped");
      }
    },
  });

  bb.onDispose(async () => {
    if (publishTimer !== null) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    restartWake?.();
    if (activeServer !== null) {
      const server = activeServer;
      activeServer = null;
      await server.stop();
    } else {
      liveBridge.dispose();
    }
  });
}
