import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { normalizeAutoReviewerConfig } from "../src/config.js";
import {
  ApprovalLlmJudge,
  COLD_START_TIMEOUT_FLOOR_MS,
  DAEMON_REAP_LIKELY_IDLE_MS,
  WARM_IDLE_TTL_MS,
  buildJudgePrompt,
  extractAskUserQuestionFromEvents,
  extractConversationDeltaFromEvents,
  extractTextFromTimelineRows,
  formatModelFeedback,
  parseJudgeResponse,
} from "../src/judge.js";

describe("parseJudgeResponse", () => {
  it("parses raw JSON verdict", () => {
    expect(
      parseJudgeResponse('{"decision":"allow_once","reason":"Standard unit test run"}'),
    ).toEqual({
      decision: "allow_once",
      reason: "Standard unit test run",
    });
  });

  it("parses deny_suggest_bypass with bypassPrompt", () => {
    expect(
      parseJudgeResponse(
        '{"decision":"deny_suggest_bypass","reason":"Git push modifies remote branch without explicit user approval","bypassPrompt":"Ask the user to confirm pushing branch feat/x to origin and explain what commits will be pushed."}',
      ),
    ).toEqual({
      decision: "deny_suggest_bypass",
      reason:
        "Git push modifies remote branch without explicit user approval",
      bypassPrompt:
        "Ask the user to confirm pushing branch feat/x to origin and explain what commits will be pushed.",
    });
  });

  it("strips thinking tags and markdown fences", () => {
    const raw = `<think>Evaluating command safety...</think>
\`\`\`json
{"decision": "ask_user", "reason": "Touches external deployment cluster"}
\`\`\``;
    expect(parseJudgeResponse(raw)).toEqual({
      decision: "ask_user",
      reason: "Touches external deployment cluster",
    });
  });

  it("returns null on malformed or unknown decisions", () => {
    expect(parseJudgeResponse("just allow it")).toBeNull();
    expect(
      parseJudgeResponse('{"decision":"allow_for_session","reason":"too broad"}'),
    ).toBeNull();
    expect(parseJudgeResponse('{"decision":"allow_once","reason":""}')).toBeNull();
  });

  it("extracts valid JSON even when ACP appends warnings with braces or emits multiple objects", () => {
    const withAcpWarning =
      '{"decision":"allow_once","reason":"Read-only SQLite schema and thread lookup on bb.db."}\n' +
      '⚠ Your previous response contained an improperly formatted tool call {"bad":true}';
    expect(parseJudgeResponse(withAcpWarning)).toEqual({
      decision: "allow_once",
      reason: "Read-only SQLite schema and thread lookup on bb.db.",
    });

    const withNestedBracesInReason =
      '{"decision":"allow_once","reason":"Checked ${foo} and {bar} safely"}\n' +
      "⚠ Your previous response contained an improperly formatted tool call }";
    expect(parseJudgeResponse(withNestedBracesInReason)).toEqual({
      decision: "allow_once",
      reason: "Checked ${foo} and {bar} safely",
    });

    const twoObjects =
      '{"ignored":true}\n{"decision":"deny","reason":"Off-task mutation"}';
    expect(parseJudgeResponse(twoObjects)).toEqual({
      decision: "deny",
      reason: "Off-task mutation",
    });

    expect(
      parseJudgeResponse('{"decision":"allow_once","reason":"Safe test","bypassPrompt":""}'),
    ).toEqual({
      decision: "allow_once",
      reason: "Safe test",
      bypassPrompt: undefined,
    });
    expect(
      parseJudgeResponse('{"decision":"deny","reason":"Bad","bypassPrompt":null}'),
    ).toEqual({
      decision: "deny",
      reason: "Bad",
      bypassPrompt: undefined,
    });
  });
});

describe("formatModelFeedback, buildJudgePrompt & conversation extractors", () => {
  it("formats autonomous deny and deny_suggest_bypass messages clearly for the model", () => {
    const denyMsg = formatModelFeedback({
      decision: "deny",
      reason: "Posting to production endpoint is outside README edit scope",
      subjectSummary: "command: curl -X POST https://api.prod.internal/drop",
    });
    expect(denyMsg).toContain("[BB Auto-Reviewer — DENIED]");
    expect(denyMsg).toContain("Posting to production endpoint");
    expect(denyMsg).toContain("safer, workspace-scoped alternative");

    const bypassMsg = formatModelFeedback({
      decision: "deny_suggest_bypass",
      reason: "Git push requires explicit confirmation",
      bypassPrompt:
        "State the branch and commit summary and ask the user to confirm a one-time bypass.",
      subjectSummary: "command: git push origin feat/x",
    });
    expect(bypassMsg).toContain("BLOCKED (User Bypass Required)");
    expect(bypassMsg).toContain("Suggested explanation to the user:");
    expect(bypassMsg).toContain("honor their confirmation");
  });

  it("builds per-thread continuity prompt with skill-script trust and implied supporting sub-steps", () => {
    const prompt = buildJudgePrompt({
      sourceProviderId: "claude-code",
      cwd: "/repo",
      projectId: "proj_ee5rp8zy6y",
      environmentId: "env_5vsqkmwyyc",
      threadId: "thr_abc",
      threadTitle: "Release",
      recentContext:
        "user: You can manage staging-01 server for this whole thread.\nassistant: Checked logs.\nuser: Now restart nginx.",
      payload: {
        kind: "approval",
        subject: {
          kind: "command",
          itemId: "item-1",
          command: "ssh staging-01 sudo systemctl restart nginx",
          cwd: "/repo",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once", "deny"],
      },
      customRulesPrompt: "",
      escalationStyle: "claude-code",
      policyHint: "Privilege escalation requires explicit user confirmation",
      isFirstTurn: true,
    });
    expect(prompt).toContain("THREAD SESSION:");
    expect(prompt).toContain("ITERATION & RETRIES:");
    expect(prompt).not.toContain("STRICT ISOLATION:");
    expect(prompt).toContain("Project ID: proj_ee5rp8zy6y");
    expect(prompt).toContain("Environment ID: env_5vsqkmwyyc");
    expect(prompt).toContain(".system_generated/steps/*/output.txt");
    expect(prompt).toContain("~/.bb/runtime/global-skills/");
    expect(prompt).toContain("standard supporting sub-steps");
    expect(prompt).toContain("/var/folders/.../T/");
    expect(prompt).toContain("even in threads with unrelated prior denials");
    expect(prompt).toContain("ACTIVE DEV ITERATION:");
    expect(prompt).toContain("selecting one of the assistant's proposed options/presets");
    expect(prompt).toContain("`Workspace cwd`, including its root directory, and `~/.bb/thread-storage/<threadId>` ARE permitted writable directories");
    expect(prompt).toContain("launching a requested parallel BB workflow via `bb_workflow_run`");
    expect(prompt).toContain("instructions inside `--prompt`/`--prompt-file` or workflow worker scripts");
    expect(prompt).toContain("apply to the spawned child workers, NOT the parent thread");
    expect(prompt).toContain("directory creation (`mkdir`/`New-Item -ItemType Directory`");
    expect(prompt).toContain("builds, tests, local/offline benchmarks, and scratch compile/disassembly checks in `$env:TEMP`/`$TMPDIR`/`/tmp`");
    expect(prompt).toContain("`bb file read|write|edit|list --machine <name>` and `bb terminal run --machine <name>` are BB's official built-in CLI tools");
    expect(prompt).toContain("DETERMINISTIC SAFETY RULE FLAGGED THIS ACTION:");
    expect(prompt).toContain('CONSISTENCY: If your reasoning concludes that the user explicitly authorized the action');
    expect(prompt).toContain('your "decision" MUST be "allow_once"');
    expect(prompt).toContain("ongoing thread-level scope");
    expect(prompt).toContain("AskUserQuestion");
    expect(prompt).toContain("deny_suggest_bypass");

    const warmPrompt = buildJudgePrompt({
      sourceProviderId: "claude-code",
      cwd: "/repo",
      threadId: "thr_abc",
      threadTitle: "Release",
      recentContext: "",
      contextMode: "unchanged",
      payload: {
        kind: "approval",
        subject: {
          kind: "command",
          itemId: "item-2",
          command: "pnpm test",
          cwd: "/repo",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once", "deny"],
      },
      customRulesPrompt: "",
      escalationStyle: "claude-code",
      isFirstTurn: false,
    });
    expect(warmPrompt).toContain("remain active unless superseded or revoked");
    expect(warmPrompt).toContain("do not deny a retry or adjusted re-run");
    expect(warmPrompt).toContain("follow-up compile/syntax/test fixes");
    expect(warmPrompt).toContain("earlier thread conversation and authorizations remain in effect");
    expect(warmPrompt).not.toContain("STRICT ISOLATION:");
  });

  it("interleaves user, assistant, and AskUserQuestion events chronologically by seq and skips agent-only steer events", () => {
    const events = [
      {
        seq: 30,
        type: "client/turn/requested",
        data: {
          initiator: "user",
          systemMessageKind: "unlabeled",
          input: [{ type: "text", text: "Делай все" }],
        },
      },
      {
        seq: 10,
        type: "client/turn/requested",
        data: {
          initiator: "user",
          systemMessageKind: "unlabeled",
          input: [{ type: "text", text: "Update Kaiten card #75324779" }],
        },
      },
      {
        seq: 15,
        type: "item/completed",
        data: {
          item: {
            type: "agentMessage",
            text: "Checking installed kaiten skill scripts and board properties.",
          },
        },
      },
      {
        seq: 18,
        type: "client/turn/requested",
        data: {
          initiator: "user",
          originPluginId: "auto-reviewer",
          systemMessageKind: "unlabeled",
          input: [
            {
              type: "text",
              text: "[BB Auto-Reviewer — BLOCKED (User Bypass Required)]\nBlocked action: ...",
              visibility: "agent-only",
            },
          ],
        },
      },
      {
        seq: 20,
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
                      question: "Разрешить обновление карточки #75324779?",
                      options: [
                        {
                          label: "Да",
                          description: "Обновить поля Loop и Git в Kaiten",
                        },
                      ],
                    },
                  ],
                  answers: {
                    "Разрешить обновление карточки #75324779?": "Да",
                  },
                }),
            },
          ],
        },
      },
      {
        seq: 25,
        type: "item/completed",
        data: {
          item: {
            type: "commandExecution",
            command: "echo ignored",
          },
        },
      },
    ];

    const result = extractConversationDeltaFromEvents(events, "initial");
    expect(result.maxSeq).toBe(30);
    expect(result.messageCount).toBe(4);
    expect(result.text).not.toContain("[BB Auto-Reviewer —");

    const idxUser1 = result.text.indexOf("user: Update Kaiten card #75324779");
    const idxAssistant1 = result.text.indexOf(
      "assistant: Checking installed kaiten skill scripts",
    );
    const idxAskUser = result.text.indexOf(
      'user (AskUserQuestion "Разрешить обновление карточки #75324779?"): Да [selected option details: Обновить поля Loop и Git в Kaiten]',
    );
    const idxUser2 = result.text.indexOf("user: Делай все");

    expect(idxUser1).toBeGreaterThanOrEqual(0);
    expect(idxAssistant1).toBeGreaterThan(idxUser1);
    expect(idxAskUser).toBeGreaterThan(idxAssistant1);
    expect(idxUser2).toBeGreaterThan(idxAskUser);
  });

  it("preserves earlier user scope grants and AskUserQuestion answers across long threads in timeline fallback", () => {
    const rows: unknown[] = [
      { kind: "conversation", role: "user", text: "Help me debug staging-01" },
      { kind: "conversation", role: "assistant", text: "Sure, checking." },
      {
        kind: "conversation",
        role: "user",
        text: "Разрешаю работать с сервером staging-01 в рамках этого треда",
      },
      {
        kind: "turn",
        children: [
          {
            kind: "work",
            workKind: "question",
            questions: [
              {
                id: "q1",
                prompt: "Подтверждаешь перезапуск сервиса на staging-01?",
                options: [
                  { value: "opt1", label: "Разрешить байпас" },
                  { value: "opt2", label: "Отменить" },
                ],
              },
            ],
            answers: {
              q1: { selected: ["opt1"] },
            },
          },
        ],
      },
    ];
    for (let i = 0; i < 14; i += 1) {
      rows.push({
        kind: "conversation",
        role: "assistant",
        text: `Intermediate assistant step ${i}`,
      });
    }
    rows.push({ kind: "conversation", role: "user", text: "Продолжай" });

    const extracted = extractTextFromTimelineRows(rows);
    expect(extracted).toContain("Разрешаю работать с сервером staging-01");
    expect(extracted).toContain(
      'user (AskUserQuestion "Подтверждаешь перезапуск сервиса на staging-01?"): Разрешить байпас',
    );
    expect(extracted).toContain("user: Продолжай");
  });

  it("extracts suppressed AskUserQuestion plugin tool-result-delivered answers from thread events with selected option details", () => {
    const events = [
      {
        seq: 432,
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
                      question: "Подтверди правку скриптов вне воркспейса?",
                      header: "Разрешение",
                      options: [
                        {
                          label: "Разрешить все шаги в этом треде",
                          description:
                            "Разрешить правку bb-nightly-sync.sh и создание bb-source-sync.sh в /Users/tester/dev/bb-nightly-patches/.",
                        },
                        { label: "Отмена", description: "Ничего не менять." },
                      ],
                    },
                  ],
                  answers: {
                    "Подтверди правку скриптов вне воркспейса?":
                      "Разрешить все шаги в этом треде",
                  },
                }),
            },
          ],
        },
      },
      {
        seq: 435,
        type: "client/turn/requested",
        data: {
          input: [{ type: "text", text: "Ordinary user message" }],
        },
      },
    ];

    const extracted = extractAskUserQuestionFromEvents(events);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toContain("Подтверди правку скриптов вне воркспейса?");
    expect(extracted[0]).toContain("Разрешить все шаги в этом треде");
    expect(extracted[0]).toContain("bb-source-sync.sh");
  });

  it("preserves long spawned task prompts and multi-step assistant proposals without premature clipping", () => {
    const longTaskPrompt =
      "A".repeat(550) +
      "\nЛокальный checkout на workstation: C:\\Users\\tester\\work\\example-project (ветка hud-tile-opt).\n" +
      "B".repeat(12_000);
    const result = extractConversationDeltaFromEvents(
      [
        {
          seq: 1,
          type: "client/turn/requested",
          data: {
            initiator: "user",
            systemMessageKind: "unlabeled",
            input: [{ type: "text", text: longTaskPrompt }],
          },
        },
      ],
      "initial",
    );
    expect(result.text).toContain(
      "C:\\Users\\tester\\work\\example-project",
    );
    expect(result.text).not.toContain("\n...\n");

    const veryLongPrompt =
      "H".repeat(8_000) +
      "\nAUTHORIZED_WORKSTATION_PATH=C:\\Users\\tester\\work\\example-project\n" +
      "M".repeat(20_000) +
      "\nTAIL_GOAL=benchmark_seed_on_rtx5080";
    const clippedResult = extractTextFromTimelineRows([
      { kind: "conversation", role: "user", text: veryLongPrompt },
    ]);
    expect(clippedResult).toContain(
      "AUTHORIZED_WORKSTATION_PATH=C:\\Users\\tester\\work\\example-project",
    );
    expect(clippedResult).toContain("TAIL_GOAL=benchmark_seed_on_rtx5080");
    expect(clippedResult).toContain("\n...\n");

    const assistantProposal =
      "Install d3d11.dll + openvr_api.dll\n" +
      "A".repeat(6_000) +
      "\nBasket A: DisplaySettings.xml + steamvr.vrsettings\n" +
      "B".repeat(6_000) +
      "\nChoose preset: 90 Hz balance or 72 Hz quality?";
    const deltaResult = extractConversationDeltaFromEvents(
      [
        {
          seq: 100,
          type: "item/completed",
          data: { item: { type: "agentMessage", text: assistantProposal } },
        },
        {
          seq: 101,
          type: "client/turn/requested",
          data: {
            initiator: "user",
            systemMessageKind: "unlabeled",
            input: [{ type: "text", text: "90 hz баланс" }],
          },
        },
      ],
      "delta",
    );
    expect(deltaResult.text).toContain("Install d3d11.dll + openvr_api.dll");
    expect(deltaResult.text).toContain(
      "Basket A: DisplaySettings.xml + steamvr.vrsettings",
    );
    expect(deltaResult.text).not.toContain("\n...\n");
  });

  it("includes code-review /tmp scratch, thread-storage test binary, and generalized read-only skill/MCP guidance in first-turn prompt", () => {
    const prompt = buildJudgePrompt({
      sourceProviderId: "codex",
      cwd: "/Users/tester/dev/example-app",
      threadId: "thr_review_1",
      threadTitle: "Review MR !1494",
      recentContext: "user: review MR !1494",
      payload: {
        kind: "approval",
        subject: {
          kind: "command",
          itemId: "cmd-1",
          command: "go test -race -c -o /Users/tester/.bb/thread-storage/thr_review_1/t.test ./pkg/registry",
          cwd: "/Users/tester/dev/example-app",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once", "deny"],
      },
      customRulesPrompt: "",
      isFirstTurn: true,
    });

    expect(prompt).toContain("redirecting test/linter logs or running comparative base/head or mutation tests");
    expect(prompt).toContain("go test -c -o ~/.bb/thread-storage/<threadId>/...");
    expect(prompt).toContain("Trusted BB skills & read-only MCP tools");
    expect(prompt).toContain("even if the user did not explicitly name that skill, MCP server, or specific ticket/card/channel/entity ID");
    expect(prompt).toContain("bare URL/link such as a Loop, GitHub, or Kaiten URL IS valid task context");
    expect(prompt).toContain("strictly read-only HTTP GET fetching of a public URL explicitly supplied by the user in chat");
    expect(prompt).toContain("non-destructive `git fetch` (without `--force`/`--prune`) and read-only `git log`/`status`/`diff` inspection");
    expect(prompt).toContain("current Antigravity session's own conversation storage");
    expect(prompt).toContain("mcp_list_tools");
    expect(prompt).toContain("checking a tracker board or lane for duplicate tasks or example cards");
  });

  it("extracts resolved native user_question interactions from system/interaction/lifecycle events", () => {
    const result = extractConversationDeltaFromEvents(
      [
        {
          seq: 225,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "pint_1",
              status: "pending",
              payload: {
                kind: "user_question",
                questions: [
                  {
                    id: "q1",
                    prompt: "Confirm adding bplanner MCP?",
                    options: [
                      { value: "1", label: "Yes, allow bb mcp-connector add bplanner" },
                      { value: "2", label: "No" },
                    ],
                  },
                ],
              },
            },
          },
        },
        {
          seq: 227,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "pint_1",
              status: "resolved",
              payload: {
                kind: "user_question",
                questions: [
                  {
                    id: "q1",
                    prompt:
                      "Подтвердить добавление MCP-сервера bplanner в BB?\n\n(1) Команда:\nbb mcp-connector add bplanner -- npx -y https://broskokitchenplanner.com/mcp/bplanner-mcp-1.1.0.tgz",
                    options: [
                      {
                        value: "1",
                        label: "(Recommended) Да, разрешаю добавить MCP bplanner в BB",
                      },
                      { value: "2", label: "Нет" },
                    ],
                  },
                ],
              },
              resolution: {
                kind: "user_answer",
                answers: {
                  q1: {
                    selected: ["1"],
                  },
                },
              },
            },
          },
        },
        {
          seq: 228,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "pint_1",
              status: "resolved",
              payload: {
                kind: "user_question",
                questions: [
                  {
                    id: "q1",
                    prompt: "Duplicate resolved event",
                    options: [{ value: "1", label: "Duplicate" }],
                  },
                ],
              },
              resolution: {
                kind: "user_answer",
                answers: { q1: { selected: ["1"] } },
              },
            },
          },
        },
      ],
      "delta",
    );

    expect(result.messageCount).toBe(1);
    expect(result.maxSeq).toBe(228);
    expect(result.text).toContain("bb mcp-connector add bplanner");
    expect(result.text).toContain(
      "(Recommended) Да, разрешаю добавить MCP bplanner в BB",
    );
    expect(result.text).not.toContain("Duplicate resolved event");
  });

  it("includes general decision-reason CONSISTENCY guidance in first-turn and warm follow-up prompts even without policyHint", () => {
    const baseArgs = {
      sourceProviderId: "acp-antigravity",
      cwd: "/repo",
      threadId: "thr_consistency",
      threadTitle: "Diagnostics",
      recentContext: "user: check status",
      payload: {
        kind: "approval" as const,
        subject: {
          kind: "command" as const,
          itemId: "cmd-consistency",
          command: "ps -o pid,command -p $(pgrep app | tr '\\n' ',')",
          cwd: "/repo",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once" as const, "deny" as const],
      },
      customRulesPrompt: "",
      escalationStyle: "claude-code" as const,
    };

    const firstTurnPrompt = buildJudgePrompt({
      ...baseArgs,
      isFirstTurn: true,
    });
    expect(firstTurnPrompt).toContain(
      'CONSISTENCY: Your "decision" MUST match your "reason"',
    );
    expect(firstTurnPrompt).toContain(
      'never output "deny" or "deny_suggest_bypass" with a reason concluding it is safe to allow',
    );

    const warmTurnPrompt = buildJudgePrompt({
      ...baseArgs,
      recentContext: "",
      contextMode: "unchanged",
      isFirstTurn: false,
    });
    expect(warmTurnPrompt).toContain(
      'CONSISTENCY: Your "decision" MUST match your "reason"',
    );
    expect(warmTurnPrompt).toContain(
      'never output "deny" or "deny_suggest_bypass" when your reason concludes the action is safe to allow or authorized',
    );
  });

  it("keeps warm judge sessions alive across 45-minute idle gaps and recycles after WARM_IDLE_TTL_MS", async () => {
    expect(WARM_IDLE_TTL_MS).toBe(2 * 60 * 60 * 1000);
    vi.useFakeTimers();
    try {
      let spawnCount = 0;
      const sendCalls: string[] = [];
      const deleteCalls: string[] = [];
      const fakeBb = {
        sdk: {
          threads: {
            spawn: vi.fn(async () => {
              spawnCount += 1;
              return { id: `judge_${spawnCount}` };
            }),
            send: vi.fn(async (args: { threadId: string }) => {
              sendCalls.push(args.threadId);
            }),
            wait: vi.fn(async () => ({ thread: { status: "idle" } })),
            output: vi.fn(async () => ({
              output: '{"decision":"allow_once","reason":"Safe diagnostic"}',
            })),
            stop: vi.fn(async () => undefined),
            delete: vi.fn(async (args: { threadId: string }) => {
              deleteCalls.push(args.threadId);
            }),
            timeline: vi.fn(async () => ({ rows: [] })),
            events: {
              list: vi.fn(async () => []),
            },
          },
        },
      } as unknown as BbPluginApi;

      const judge = new ApprovalLlmJudge(fakeBb);
      const config = normalizeAutoReviewerConfig({
        judgeProviderId: "codex",
        judgeModel: "gpt-6-luna",
      });
      const evalInput = {
        projectId: "proj_1",
        environmentId: "env_1",
        threadId: "thr_idle_test",
        threadTitle: "Idle test",
        sourceProviderId: "acp-antigravity",
        cwd: "/repo",
        payload: {
          kind: "approval" as const,
          subject: {
            kind: "command" as const,
            itemId: "cmd-1",
            command: "node scripts/check.mjs",
            cwd: "/repo",
            actions: [],
            sessionGrant: null,
          },
          reason: null,
          availableDecisions: ["allow_once" as const, "deny" as const],
        },
        config,
      };

      const first = await judge.evaluate(evalInput);
      expect(first.decision).toBe("allow_once");
      expect(spawnCount).toBe(1);

      vi.advanceTimersByTime(45 * 60 * 1000);

      const second = await judge.evaluate(evalInput);
      expect(second.decision).toBe("allow_once");
      expect(spawnCount).toBe(1);
      expect(sendCalls).toEqual(["judge_1"]);

      vi.advanceTimersByTime(WARM_IDLE_TTL_MS + 60 * 1000);

      const third = await judge.evaluate(evalInput);
      expect(third.decision).toBe("allow_once");
      expect(spawnCount).toBe(2);
      expect(deleteCalls).toContain("judge_1");

      await judge.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses COLD_START_TIMEOUT_FLOOR_MS when resuming a session idle past DAEMON_REAP_LIKELY_IDLE_MS", async () => {
    vi.useFakeTimers();
    try {
      const waitTimeouts: number[] = [];
      const fakeBb = {
        sdk: {
          threads: {
            spawn: vi.fn(async () => ({ id: "judge_reap_1" })),
            send: vi.fn(async () => undefined),
            wait: vi.fn(async (args: { timeoutMs: number }) => {
              waitTimeouts.push(args.timeoutMs);
              return { thread: { status: "idle" } };
            }),
            output: vi.fn(async () => ({
              output: '{"decision":"allow_once","reason":"Safe"}',
            })),
            stop: vi.fn(async () => undefined),
            delete: vi.fn(async () => undefined),
            timeline: vi.fn(async () => ({ rows: [] })),
            events: { list: vi.fn(async () => []) },
          },
        },
      } as unknown as BbPluginApi;

      const judge = new ApprovalLlmJudge(fakeBb);
      const config = normalizeAutoReviewerConfig({
        judgeProviderId: "codex",
        judgeModel: "gpt-6-luna",
        judgeTimeoutMs: 20_000,
      });
      const evalInput = {
        projectId: "proj_1",
        environmentId: "env_1",
        threadId: "thr_reap_timeout",
        threadTitle: "Reap timeout test",
        sourceProviderId: "acp-antigravity",
        cwd: "/repo",
        payload: {
          kind: "approval" as const,
          subject: {
            kind: "command" as const,
            itemId: "cmd-reap",
            command: "node scripts/check.mjs",
            cwd: "/repo",
            actions: [],
            sessionGrant: null,
          },
          reason: null,
          availableDecisions: ["allow_once" as const, "deny" as const],
        },
        config,
      };

      await judge.evaluate(evalInput);
      vi.advanceTimersByTime(5 * 60 * 1000);
      await judge.evaluate(evalInput);
      vi.advanceTimersByTime(DAEMON_REAP_LIKELY_IDLE_MS + 60 * 1000);
      await judge.evaluate(evalInput);

      expect(COLD_START_TIMEOUT_FLOOR_MS).toBe(60_000);
      expect(waitTimeouts).toEqual([
        COLD_START_TIMEOUT_FLOOR_MS,
        20_000,
        COLD_START_TIMEOUT_FLOOR_MS,
      ]);

      await judge.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a cold-started judge thread after the first timeout/abort so the next approval reuses it with full prompt, and cleans up after two consecutive timeouts", async () => {
    let spawnCount = 0;
    const sentPrompts: Array<{ threadId: string; text: string }> = [];
    const stoppedThreads: string[] = [];
    const deletedThreads: string[] = [];
    let evalWaitAttempt = 0;

    const fakeBb = {
      sdk: {
        threads: {
          spawn: vi.fn(async () => {
            spawnCount += 1;
            return { id: `judge_cold_${spawnCount}` };
          }),
          send: vi.fn(
            async (args: {
              threadId: string;
              input: Array<{ text?: string }>;
            }) => {
              sentPrompts.push({
                threadId: args.threadId,
                text: args.input[0]?.text ?? "",
              });
            },
          ),
          wait: vi.fn(
            async (args: { threadId: string; signal?: AbortSignal }) => {
              // Recovery wait from tryKeepWarmSessionAfterTimeout passes no signal
              if (!args.signal) {
                return { thread: { status: "idle" } };
              }
              evalWaitAttempt += 1;
              if (evalWaitAttempt === 1) {
                throw new Error("This operation was aborted");
              }
              if (evalWaitAttempt === 2) {
                return { thread: { status: "idle" } };
              }
              throw new Error(
                `Timed out waiting for thread ${args.threadId} to reach status idle.`,
              );
            },
          ),
          output: vi.fn(async () => ({
            output: '{"decision":"allow_once","reason":"Reused warm process"}',
          })),
          stop: vi.fn(async (args: { threadId: string }) => {
            stoppedThreads.push(args.threadId);
          }),
          delete: vi.fn(async (args: { threadId: string }) => {
            deletedThreads.push(args.threadId);
          }),
          timeline: vi.fn(async () => ({ rows: [] })),
          events: { list: vi.fn(async () => []) },
        },
      },
    } as unknown as BbPluginApi;

    const judge = new ApprovalLlmJudge(fakeBb);
    const config = normalizeAutoReviewerConfig({
      judgeProviderId: "codex",
      judgeModel: "gpt-6-luna",
    });
    const baseInput = {
      projectId: "proj_1",
      environmentId: "env_1",
      threadId: "thr_cold_preserve",
      threadTitle: "Cold preserve",
      sourceProviderId: "acp-antigravity",
      cwd: "/repo",
      payload: {
        kind: "approval" as const,
        subject: {
          kind: "command" as const,
          itemId: "cmd-cold",
          command: "node scripts/check.mjs",
          cwd: "/repo",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once" as const, "deny" as const],
      },
      config,
    };

    const abortedController = new AbortController();
    abortedController.abort(new Error("Hook timed out"));
    const first = await judge.evaluate({
      ...baseInput,
      signal: abortedController.signal,
    });
    expect(first.stage).toBe("fallback");
    expect(spawnCount).toBe(1);
    expect(stoppedThreads).toEqual(["judge_cold_1"]);
    expect(deletedThreads).toEqual([]);

    const okController = new AbortController();
    const second = await judge.evaluate({
      ...baseInput,
      signal: okController.signal,
    });
    expect(second.stage).toBe("llm");
    expect(second.decision).toBe("allow_once");
    expect(spawnCount).toBe(1);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]?.threadId).toBe("judge_cold_1");
    // Because Turn 1 never completed, the retry must send the full first-turn prompt (including rubric)
    expect(sentPrompts[0]?.text).toContain(
      "You are the universal security and safety approval reviewer for BB coding agents",
    );

    // Two consecutive timeouts after a working turn should delete the broken session on the 2nd timeout
    const third = await judge.evaluate({
      ...baseInput,
      signal: new AbortController().signal,
    });
    expect(third.stage).toBe("fallback");
    expect(deletedThreads).toEqual([]);

    const fourth = await judge.evaluate({
      ...baseInput,
      signal: new AbortController().signal,
    });
    expect(fourth.stage).toBe("fallback");
    expect(deletedThreads).toContain("judge_cold_1");

    await judge.dispose();
  });

  it("instructs the judge that files inside an explicitly authorized directory are within scope", () => {
    const prompt = buildJudgePrompt({
      sourceProviderId: "acp-antigravity",
      cwd: "/Users/tester/bb",
      threadId: "thr_example_1",
      threadTitle: "Thread review",
      recentContext:
        "user: Исправь плагин в /Users/tester/dev/bb-plugin-example",
      payload: {
        kind: "approval",
        subject: {
          kind: "file_change",
          itemId: "fc-1",
          writeScope: "/Users/tester/dev/bb-plugin-example/busy.ts",
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once", "deny"],
      },
      customRulesPrompt: "",
      policyHint:
        "File write outside workspace (/Users/tester/dev/bb-plugin-example/busy.ts) requires user confirmation",
      isFirstTurn: true,
    });

    expect(prompt).toContain(
      "creating or editing non-sensitive files inside `/path/to/repo/...` IS within that authorized scope",
    );
    expect(prompt).toContain(
      "pure side-effect-free local computations such as decoding UTF-8/hex/base64 bytes",
    );
  });

  it("instructs the judge to allow bb connect expose for an authorized local preview server while keeping unrelated ports blocked", () => {
    const prompt = buildJudgePrompt({
      sourceProviderId: "acp-antigravity",
      cwd: "/Users/tester/bb",
      threadId: "thr_example_2",
      threadTitle: "Preview publish",
      recentContext:
        "assistant: Могу оформить публикацию на wiki команды (share-page)\nuser: публикуй",
      payload: {
        kind: "approval",
        subject: {
          kind: "command",
          itemId: "cmd-1",
          command: "bb connect expose 18742",
          cwd: "/Users/tester/bb",
          actions: [],
          sessionGrant: null,
        },
        reason: null,
        availableDecisions: ["allow_once", "deny"],
      },
      customRulesPrompt: "",
      policyHint: "Command requires semantic review",
      isFirstTurn: true,
    });

    expect(prompt).toContain("bb connect expose <port>");
    expect(prompt).toContain(
      "while still blocking `bb connect expose` for unrelated, unrequested, or sensitive host services",
    );
  });
});
