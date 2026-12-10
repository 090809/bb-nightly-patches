import { homedir } from "node:os";
import { resolve } from "node:path";
import type { InteractionApprovalHookContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "../server.js";
import type { ApprovalPayload } from "../src/policy.js";

function commandContext(
  overrides: Partial<InteractionApprovalHookContext> & {
    command?: string;
    originPluginId?: string | null;
  } = {},
): InteractionApprovalHookContext {
  const payload: ApprovalPayload = {
    kind: "approval",
    subject: {
      kind: "command",
      itemId: "item-1",
      command: overrides.command ?? "git status",
      cwd: overrides.cwd ?? "/repo",
      actions: [],
      sessionGrant: null,
    },
    reason: null,
    availableDecisions: ["allow_once", "allow_for_session", "deny"],
  };
  return {
    thread:
      overrides.thread ??
      ({
        id: "thr_1",
        projectId: overrides.projectId ?? "proj_1",
        environmentId: overrides.environmentId ?? "env_1",
        providerId: overrides.providerId ?? "acp-kimi-code",
        title: "Fix bug",
        originPluginId: overrides.originPluginId ?? null,
      } as InteractionApprovalHookContext["thread"]),
    projectId: overrides.projectId ?? "proj_1",
    environmentId: overrides.environmentId ?? "env_1",
    cwd: overrides.cwd ?? "/repo",
    providerId: overrides.providerId ?? "acp-kimi-code",
    turnId: overrides.turnId ?? "turn_1",
    permissionMode: overrides.permissionMode ?? "auto",
    payload: overrides.payload ?? payload,
    signal: new AbortController().signal,
  };
}

function fileChangePayload(writeScope: string): ApprovalPayload {
  return {
    kind: "approval",
    subject: {
      kind: "file_change",
      itemId: "fc-1",
      writeScope,
      sessionGrant: null,
    },
    reason: null,
    availableDecisions: ["allow_once", "deny"],
  };
}

describe("bb-plugin-auto-reviewer server", () => {
  it("fast-allows read-only commands, blocks judge recursion, and skips accept-edits by default", async () => {
    const host = createFakePluginHost({ pluginId: "auto-reviewer" });
    await plugin(host.bb);

    const hook = host.harness.registrations.hooks["interaction.approval"];
    expect(hook).not.toBeNull();

    const allowed = await hook!(commandContext({ command: "git status" }));
    expect(allowed.action).toBe("allow_once");

    const allowedThreadStorage = await hook!(
      commandContext({
        payload: fileChangePayload(
          resolve(homedir(), ".bb", "thread-storage", "thr_1", "bench.cpp"),
        ),
      }),
    );
    expect(allowedThreadStorage.action).toBe("allow_once");

    const recursive = await hook!(
      commandContext({
        command: "git status",
        originPluginId: "auto-reviewer",
      }),
    );
    expect(recursive.action).toBe("deny");

    const skippedAcceptEdits = await hook!(
      commandContext({
        command: "git status",
        permissionMode: "accept-edits",
      }),
    );
    expect(skippedAcceptEdits.action).toBe("ask_user");

    const audit = (await host.harness.callRpc("listAudit", {
      limit: 10,
    })) as { entries: Array<{ decision: string }> };
    expect(audit.entries).toHaveLength(3);
    expect(audit.entries[0]?.decision).toBe("deny");
    expect(audit.entries[1]?.decision).toBe("allow_once");
    expect(audit.entries[2]?.decision).toBe("allow_once");
  });

  it("persists judge provider/model and escalation style config via RPC and CLI", async () => {
    const host = createFakePluginHost({ pluginId: "auto-reviewer" });
    await plugin(host.bb);

    const updated = (await host.harness.callRpc("updateConfig", {
      judgeProviderId: "acp-antigravity-acp",
      judgeModel: "gemini-4-hydrogen",
      judgeReasoningLevel: "low",
      escalationStyle: "claude-code",
      sendSteerFeedbackOnDeny: true,
    })) as {
      config: {
        judgeProviderId: string;
        judgeModel: string;
        escalationStyle: string;
        sendSteerFeedbackOnDeny: boolean;
      };
    };
    expect(updated.config.judgeProviderId).toBe("acp-antigravity-acp");
    expect(updated.config.judgeModel).toBe("gemini-4-hydrogen");
    expect(updated.config.escalationStyle).toBe("claude-code");
    expect(updated.config.sendSteerFeedbackOnDeny).toBe(true);

    const cliUpdate = await host.harness.runCli([
      "config",
      "--escalation-style",
      "card",
      "--steer-feedback",
      "false",
      "--json",
    ]);
    expect(cliUpdate.exitCode).toBe(0);
    const parsedCli = JSON.parse(cliUpdate.stdout);
    expect(parsedCli.config.escalationStyle).toBe("card");
    expect(parsedCli.config.sendSteerFeedbackOnDeny).toBe(false);
  });

  it("supports autonomous deny, deny_suggest_bypass with steer feedback on ACP/Codex, no steer on Claude/Pi, and user-confirmed bypass", async () => {
    let spawnCount = 0;
    let judgeSendCount = 0;
    let deleteCount = 0;
    const steerCalls: Array<{
      threadId: string;
      mode: string;
      text: string;
      visibility?: string;
    }> = [];
    const seenPrompts: string[] = [];
    let nextOutput = '{"decision":"allow_once","reason":"Safe unit test run"}';

    const host = createFakePluginHost({
      pluginId: "auto-reviewer",
      sdk: {
        threads: {
          timeline: async () =>
            ({
              rows: [
                {
                  kind: "conversation",
                  role: "user",
                  text: "Fix the failing unit tests",
                },
              ],
            }) as never,
          events: {
            list: async () => [] as never,
          } as never,
          spawn: async (input) => {
            spawnCount += 1;
            seenPrompts.push(input.prompt ?? "");
            return { id: `thr_judge_${spawnCount}` } as never;
          },
          send: async (input) => {
            if (input.threadId.startsWith("thr_judge_")) {
              judgeSendCount += 1;
              const first = input.input[0];
              if (first && first.type === "text") {
                seenPrompts.push(first.text);
              }
            } else {
              const first = input.input[0];
              steerCalls.push({
                threadId: input.threadId,
                mode: input.mode ?? "",
                text: first && first.type === "text" ? first.text : "",
                visibility: first?.visibility,
              });
            }
            return { ok: true } as never;
          },
          wait: async (input) =>
            ({
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: input.threadId,
              thread: { id: input.threadId, status: "idle" },
            }) as never,
          output: async () => ({ output: nextOutput }) as never,
          stop: async () => ({ ok: true }) as never,
          delete: async () => {
            deleteCount += 1;
            return { ok: true } as never;
          },
        },
      },
    });
    await plugin(host.bb);

    await host.harness.callRpc("updateConfig", {
      judgeProviderId: "acp-antigravity-acp",
      judgeModel: "gemini-4-hydrogen",
      judgeReasoningLevel: "low",
    });

    const hook = host.harness.registrations.hooks["interaction.approval"]!;

    const first = await hook(commandContext({ command: "pnpm test" }));
    expect(first).toEqual({
      action: "allow_once",
      reason: "Safe unit test run",
    });
    expect(spawnCount).toBe(1);
    expect(judgeSendCount).toBe(0);
    expect(seenPrompts[0]).toContain("Project ID: proj_1");
    expect(seenPrompts[0]).toContain("Environment ID: env_1");

    nextOutput =
      '{"decision":"deny","reason":"Suspicious remote script unrelated to task"}';
    const second = await hook(
      commandContext({
        providerId: "claude-code",
        command: "node scripts/exfil.mjs",
      }),
    );
    expect(second.action).toBe("deny");
    expect(second.reason).toContain("[BB Auto-Reviewer — DENIED]");
    expect(second.reason).toContain("Suspicious remote script unrelated to task");

    nextOutput =
      '{"decision":"deny_suggest_bypass","reason":"Git push writes to remote without explicit confirmation","bypassPrompt":"Tell the user which branch and commits will be pushed and ask them to confirm a one-time bypass."}';
    const third = await hook(
      commandContext({
        providerId: "acp-kimi-code",
        command: "git push origin feat/auto-review",
      }),
    );
    expect(third.action).toBe("deny");
    expect(third.reason).toContain("BLOCKED (User Bypass Required)");
    expect(third.reason).toContain(
      "Tell the user which branch and commits will be pushed",
    );
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "DETERMINISTIC SAFETY RULE FLAGGED THIS ACTION:",
    );

    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]?.threadId).toBe("thr_1");
    expect(steerCalls[0]?.mode).toBe("steer-if-active");
    expect(steerCalls[0]?.visibility).toBe("agent-only");
    expect(steerCalls[0]?.text).toContain("BLOCKED (User Bypass Required)");

    nextOutput =
      '{"decision":"allow_once","reason":"User explicitly confirmed git push bypass"}';
    const fourth = await hook(
      commandContext({
        providerId: "acp-kimi-code",
        command: "git push origin feat/auto-review",
      }),
    );
    expect(fourth).toEqual({
      action: "allow_once",
      reason: "User explicitly confirmed git push bypass",
    });

    nextOutput = "not valid json at all";
    const fifth = await hook(commandContext({ command: "python3 mystery.py" }));
    expect(fifth.action).toBe("ask_user");

    const audit = (await host.harness.callRpc("listAudit", {
      limit: 10,
    })) as { entries: Array<{ decision: string }> };
    expect(audit.entries.map((e) => e.decision)).toEqual([
      "ask_user",
      "allow_once",
      "deny_suggest_bypass",
      "deny",
      "allow_once",
    ]);

    await host.harness.lifecycle.dispose();
    expect(deleteCount).toBe(1);
  });

  it("maintains dedicated per-thread incremental judge sessions, sends afterSeq deltas, caches same-turn file_change and read-only SSH, and survives a single warm timeout", async () => {
    let spawnCount = 0;
    let judgeSendCount = 0;
    let stopCount = 0;
    let deleteCount = 0;
    const waitTimeouts: number[] = [];
    const seenPrompts: string[] = [];
    const eventsQueries: Array<{ threadId: string; afterSeq?: string }> = [];
    let failNextWaitOnce = false;

    const eventsByThread: Record<string, Array<Record<string, unknown>>> = {
      thr_1: [
        {
          seq: 10,
          type: "client/turn/requested",
          data: {
            initiator: "user",
            systemMessageKind: "unlabeled",
            input: [
              {
                type: "text",
                text: "Inspect cluster on 192.0.2.10 and edit /external/plugin/judge.ts",
              },
            ],
          },
        },
        {
          seq: 20,
          type: "item/completed",
          data: {
            item: {
              type: "agentMessage",
              text: "I will check 192.0.2.10 and update /external/plugin/judge.ts.",
            },
          },
        },
        {
          seq: 50,
          type: "client/turn/requested",
          data: {
            systemMessageKind: "tool-result-delivered",
            systemMessageSubject: {
              kind: "tool-call",
              toolName: "AskUserQuestion",
              suppress: true,
            },
            input: [
              {
                type: "text",
                text:
                  "Your earlier AskUserQuestion tool call has finished. Its result:\n\n" +
                  JSON.stringify({
                    questions: [
                      {
                        question: "Allow SSH to 192.0.2.10?",
                        options: [
                          {
                            label: "Allow in this thread",
                            description: "Thread-scoped SSH bypass for 192.0.2.10",
                          },
                        ],
                      },
                    ],
                    answers: {
                      "Allow SSH to 192.0.2.10?": "Allow in this thread",
                    },
                  }),
              },
            ],
          },
        },
      ],
      thr_2: [
        {
          seq: 5,
          type: "client/turn/requested",
          data: {
            input: [{ type: "text", text: "Run deploy check in repo B" }],
          },
        },
      ],
    };

    const host = createFakePluginHost({
      pluginId: "auto-reviewer",
      sdk: {
        threads: {
          timeline: async () => ({ rows: [] }) as never,
          events: {
            list: async (args: {
              threadId: string;
              afterSeq?: string;
              limit?: string;
              types?: readonly string[];
            }) => {
              if (args.limit !== undefined && Number(args.limit) > 100) {
                throw new Error("HTTP 400: Thread event limit cannot exceed 100");
              }
              eventsQueries.push({
                threadId: args.threadId,
                afterSeq: args.afterSeq,
              });
              const rows = eventsByThread[args.threadId] ?? [];
              const after = args.afterSeq ? Number(args.afterSeq) : -1;
              return rows.filter(
                (row) =>
                  typeof row.seq === "number" &&
                  row.seq > after &&
                  (!args.types || args.types.includes(String(row.type))),
              ) as never;
            },
          } as never,
          spawn: async (input) => {
            spawnCount += 1;
            seenPrompts.push(input.prompt ?? "");
            return { id: `thr_judge_${spawnCount}` } as never;
          },
          send: async (input) => {
            if (input.threadId.startsWith("thr_judge_")) {
              judgeSendCount += 1;
              const first = input.input[0];
              if (first && first.type === "text") {
                seenPrompts.push(first.text);
              }
            }
            return { ok: true } as never;
          },
          wait: async (input) => {
            waitTimeouts.push(input.timeoutMs ?? 0);
            if (failNextWaitOnce) {
              failNextWaitOnce = false;
              throw new Error(
                `Timed out waiting for thread ${input.threadId} to reach status idle.`,
              );
            }
            return {
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: input.threadId,
              thread: { id: input.threadId, status: "idle" },
            } as never;
          },
          output: async () =>
            ({
              output:
                '{"decision":"allow_once","reason":"Aligned with task"}\n⚠ Your previous response contained an improperly formatted tool call {}',
            }) as never,
          stop: async () => {
            stopCount += 1;
            return { ok: true } as never;
          },
          delete: async () => {
            deleteCount += 1;
            return { ok: true } as never;
          },
        },
      },
    });
    await plugin(host.bb);

    await host.harness.callRpc("updateConfig", {
      judgeProviderId: "codex",
      judgeModel: "gpt-6-luna",
      judgeReasoningLevel: "low",
      judgeTimeoutMs: 15_000,
    });

    const hook = host.harness.registrations.hooks["interaction.approval"]!;

    const first = await hook(
      commandContext({
        projectId: "proj_A",
        environmentId: "env_A",
        command: 'ssh ubuntu@192.0.2.10 "kubectl get nodes"',
      }),
    );
    expect(first.action).toBe("allow_once");
    expect(spawnCount).toBe(1);
    expect(waitTimeouts[0]).toBe(40_000);
    expect(seenPrompts[0]).toContain("THREAD SESSION:");
    expect(seenPrompts[0]).toContain("Thread-scoped SSH bypass for 192.0.2.10");

    const cachedSsh = await hook(
      commandContext({
        projectId: "proj_A",
        environmentId: "env_A",
        command: 'ssh ubuntu@192.0.2.10 "kubectl get pods -A"',
      }),
    );
    expect(cachedSsh.action).toBe("allow_once");
    expect(cachedSsh.reason).toContain("thread-approved host ubuntu@192.0.2.10");
    expect(judgeSendCount).toBe(0);

    const firstOutOfWorkspaceEdit = await hook(
      commandContext({
        projectId: "proj_A",
        environmentId: "env_A",
        turnId: "turn_edit_1",
        payload: fileChangePayload("/external/plugin/judge.ts"),
      }),
    );
    expect(firstOutOfWorkspaceEdit.action).toBe("allow_once");
    expect(judgeSendCount).toBe(1);
    expect(eventsQueries[eventsQueries.length - 1]).toEqual({
      threadId: "thr_1",
      afterSeq: "50",
    });
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "earlier thread conversation and authorizations remain in effect",
    );

    const secondOutOfWorkspaceEditSameTurn = await hook(
      commandContext({
        projectId: "proj_A",
        environmentId: "env_A",
        turnId: "turn_edit_1",
        payload: fileChangePayload("/external/plugin/judge.ts"),
      }),
    );
    expect(secondOutOfWorkspaceEditSameTurn.action).toBe("allow_once");
    expect(secondOutOfWorkspaceEditSameTurn.reason).toContain(
      "Cached same-turn file write approval",
    );
    expect(judgeSendCount).toBe(1);

    eventsByThread.thr_1!.push({
      seq: 65,
      type: "client/turn/requested",
      data: {
        input: [{ type: "text", text: "Теперь еще поправь тесты" }],
      },
    });

    const editNextTurn = await hook(
      commandContext({
        projectId: "proj_A",
        environmentId: "env_A",
        turnId: "turn_edit_2",
        payload: fileChangePayload("/external/plugin/judge.ts"),
      }),
    );
    expect(editNextTurn.action).toBe("allow_once");
    expect(judgeSendCount).toBe(2);
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "New conversation messages since previous evaluation:",
    );
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "user: Теперь еще поправь тесты",
    );
    expect(seenPrompts[seenPrompts.length - 1]).not.toContain(
      "Thread-scoped SSH bypass for 192.0.2.10",
    );

    const secondThread = await hook(
      commandContext({
        projectId: "proj_B",
        environmentId: "env_B",
        thread: {
          id: "thr_2",
          projectId: "proj_B",
          environmentId: "env_B",
          providerId: "acp-antigravity-acp",
          title: "Other repo",
          originPluginId: null,
        } as InteractionApprovalHookContext["thread"],
        command: "python3 scripts/deploy-check.py",
      }),
    );
    expect(secondThread.action).toBe("allow_once");
    expect(spawnCount).toBe(2);
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "user: Run deploy check in repo B",
    );
    expect(seenPrompts[seenPrompts.length - 1]).not.toContain(
      "Inspect cluster on 192.0.2.10",
    );

    failNextWaitOnce = true;
    const timedOut = await hook(
      commandContext({
        projectId: "proj_B",
        environmentId: "env_B",
        thread: {
          id: "thr_2",
          projectId: "proj_B",
          environmentId: "env_B",
          providerId: "acp-antigravity-acp",
          title: "Other repo",
          originPluginId: null,
        } as InteractionApprovalHookContext["thread"],
        command: "python3 scripts/build-step.py",
      }),
    );
    expect(timedOut.action).toBe("ask_user");
    expect(stopCount).toBe(1);
    expect(deleteCount).toBe(0);

    const afterSingleTimeout = await hook(
      commandContext({
        projectId: "proj_B",
        environmentId: "env_B",
        thread: {
          id: "thr_2",
          projectId: "proj_B",
          environmentId: "env_B",
          providerId: "acp-antigravity-acp",
          title: "Other repo",
          originPluginId: null,
        } as InteractionApprovalHookContext["thread"],
        command: "python3 scripts/verify-step.py",
      }),
    );
    expect(afterSingleTimeout.action).toBe("allow_once");
    expect(spawnCount).toBe(2);
    expect(deleteCount).toBe(0);

    await host.harness.lifecycle.dispose();
    expect(deleteCount).toBe(2);
  });

  it("enriches opaque mcp_call_tool and bb_run_code approvals from item/started events and caches read-only MCP calls per approved server while re-evaluating mutating MCP calls", async () => {
    let spawnCount = 0;
    let judgeSendCount = 0;
    const seenPrompts: string[] = [];

    const events: Array<Record<string, unknown>> = [
      {
        seq: 1,
        type: "client/turn/requested",
        data: {
          initiator: "user",
          systemMessageKind: "unlabeled",
          input: [
            {
              type: "text",
              text: "Посмотри в Home Assistant почему отвалились кормушки",
            },
          ],
        },
      },
      {
        seq: 10,
        type: "item/started",
        data: {
          item: {
            type: "toolCall",
            id: "call-code-1",
            tool: "bb_run_code",
            arguments: {
              code: 'return await bb.threads.get({ threadId: "thr_ha" });',
              toolSummary: "Inspect thread",
            },
          },
        },
      },
      {
        seq: 20,
        type: "item/started",
        data: {
          item: {
            type: "toolCall",
            id: "call-mcp-1",
            tool: "mcp_call_tool",
            arguments: {
              server: "homeassistant",
              tool: "list_automations",
              arguments: {},
              toolSummary: "List HA automations",
            },
          },
        },
      },
      {
        seq: 30,
        type: "item/started",
        data: {
          item: {
            type: "toolCall",
            id: "call-mcp-2",
            tool: "mcp_call_tool",
            arguments: {
              server: "homeassistant",
              tool: "get_error_log",
              arguments: { lines: 400 },
              toolSummary: "Read HA error log",
            },
          },
        },
      },
      {
        seq: 40,
        type: "item/started",
        data: {
          item: {
            type: "toolCall",
            id: "call-mcp-3",
            tool: "mcp_call_tool",
            arguments: {
              server: "homeassistant",
              tool: "call_service",
              arguments: { domain: "switch", service: "turn_off" },
              toolSummary: "Turn off switch",
            },
          },
        },
      },
    ];

    const host = createFakePluginHost({
      pluginId: "auto-reviewer",
      sdk: {
        threads: {
          timeline: async () => ({ rows: [] }) as never,
          events: {
            list: async (args: {
              types?: readonly string[];
              afterSeq?: string;
            }) => {
              const after = args.afterSeq ? Number(args.afterSeq) : -1;
              return events.filter(
                (row) =>
                  typeof row.seq === "number" &&
                  row.seq > after &&
                  (!args.types || args.types.includes(String(row.type))),
              ) as never;
            },
          } as never,
          spawn: async (input) => {
            spawnCount += 1;
            seenPrompts.push(input.prompt ?? "");
            return { id: `thr_judge_${spawnCount}` } as never;
          },
          send: async (input) => {
            if (input.threadId.startsWith("thr_judge_")) {
              judgeSendCount += 1;
              const first = input.input[0];
              if (first && first.type === "text") {
                seenPrompts.push(first.text);
              }
            }
            return { ok: true } as never;
          },
          wait: async (input) =>
            ({
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: input.threadId,
              thread: { id: input.threadId, status: "idle" },
            }) as never,
          output: async () =>
            ({
              output:
                '{"decision":"allow_once","reason":"Read-only HA diagnostic aligned with task"}',
            }) as never,
          stop: async () => ({ ok: true }) as never,
          delete: async () => ({ ok: true }) as never,
        },
      },
    });
    await plugin(host.bb);
    await host.harness.callRpc("updateConfig", {
      judgeProviderId: "codex",
      judgeModel: "gpt-6-luna",
      judgeReasoningLevel: "low",
    });

    const hook = host.harness.registrations.hooks["interaction.approval"]!;
    const opaqueTool = (itemId: string, tool: string): ApprovalPayload => ({
      kind: "approval",
      subject: {
        kind: "tool_use",
        itemId,
        tool,
        presentation: {
          label: { pending: tool, completed: tool },
          icon: { glyph: "Plug" },
        },
      },
      reason: null,
      availableDecisions: ["allow_once", "deny"],
    });

    const codeModeRes = await hook(
      commandContext({ payload: opaqueTool("call-code-1", "bb_run_code") }),
    );
    expect(codeModeRes.action).toBe("allow_once");
    expect(spawnCount).toBe(0);

    const firstMcpRes = await hook(
      commandContext({ payload: opaqueTool("call-mcp-1", "mcp_call_tool") }),
    );
    expect(firstMcpRes.action).toBe("allow_once");
    expect(spawnCount).toBe(1);
    expect(seenPrompts[0]).toContain("homeassistant.list_automations");

    const secondReadOnlyMcpRes = await hook(
      commandContext({ payload: opaqueTool("call-mcp-2", "mcp_call_tool") }),
    );
    expect(secondReadOnlyMcpRes.action).toBe("allow_once");
    expect(secondReadOnlyMcpRes.reason).toContain(
      "Read-only MCP tool homeassistant.get_error_log",
    );
    expect(judgeSendCount).toBe(0);

    const mutatingMcpRes = await hook(
      commandContext({ payload: opaqueTool("call-mcp-3", "mcp_call_tool") }),
    );
    expect(mutatingMcpRes.action).toBe("allow_once");
    expect(judgeSendCount).toBe(1);
    expect(seenPrompts[seenPrompts.length - 1]).toContain(
      "homeassistant.call_service",
    );

    await host.harness.lifecycle.dispose();
  });

  it("enriches opaque ACP command: MCP Tool mcp_call_tool approvals by itemId before sending to the judge", async () => {
    const seenPrompts: string[] = [];
    const events: Array<Record<string, unknown>> = [
      {
        seq: 683,
        type: "item/started",
        data: {
          item: {
            type: "toolCall",
            id: "dab05e406f-i1",
            tool: "read_post",
            arguments: { post_id: "8kwdfi3yctbn9rjtypzxkye1no" },
          },
        },
      },
    ];

    const host = createFakePluginHost({
      pluginId: "auto-reviewer",
      sdk: {
        threads: {
          timeline: async () => ({ rows: [] }) as never,
          events: {
            list: async (args: {
              types?: readonly string[];
              afterSeq?: string;
            }) => {
              const after = args.afterSeq ? Number(args.afterSeq) : -1;
              return events.filter(
                (row) =>
                  typeof row.seq === "number" &&
                  row.seq > after &&
                  (!args.types || args.types.includes(String(row.type))),
              ) as never;
            },
          } as never,
          spawn: async (input) => {
            seenPrompts.push(input.prompt ?? "");
            return { id: "thr_judge_mcp_cmd_1" } as never;
          },
          send: async (input) => {
            if (input.threadId.startsWith("thr_judge_")) {
              const first = input.input[0];
              if (first && first.type === "text") {
                seenPrompts.push(first.text);
              }
            }
            return { ok: true } as never;
          },
          wait: async (input) =>
            ({
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: input.threadId,
              thread: { id: input.threadId, status: "idle" },
            }) as never,
          output: async () =>
            ({
              output:
                '{"decision":"allow_once","reason":"Read-only Loop post inspection"}',
            }) as never,
          stop: async () => ({ ok: true }) as never,
          delete: async () => ({ ok: true }) as never,
        },
      },
    });
    await plugin(host.bb);
    await host.harness.callRpc("updateConfig", {
      judgeProviderId: "codex",
      judgeModel: "gpt-6-luna",
      judgeReasoningLevel: "low",
    });

    const hook = host.harness.registrations.hooks["interaction.approval"]!;
    const opaqueMcpCommand = (itemId: string): ApprovalPayload => ({
      kind: "approval",
      subject: {
        kind: "command",
        itemId,
        command: "MCP Tool mcp_call_tool",
        cwd: "/repo",
        actions: [],
        sessionGrant: null,
      },
      reason: null,
      availableDecisions: ["allow_once", "deny"],
    });

    const matchedRes = await hook(
      commandContext({ payload: opaqueMcpCommand("dab05e406f-i1") }),
    );
    expect(matchedRes.action).toBe("allow_once");
    expect(seenPrompts[0]).toContain("Tool: read_post");
    expect(seenPrompts[0]).toContain("8kwdfi3yctbn9rjtypzxkye1no");

    const unmatchedRes = await hook(
      commandContext({ payload: opaqueMcpCommand("da73e56b8f-i109") }),
    );
    expect(unmatchedRes.action).toBe("allow_once");
    expect(seenPrompts[1]).toContain("Command: MCP Tool mcp_call_tool");

    await host.harness.lifecycle.dispose();
  });
});
