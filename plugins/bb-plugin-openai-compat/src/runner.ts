import type { PluginBbSdk, PluginLogger } from "@get-bb/plugin-sdk";
import type { PermissionModeOption, ResolvedModelTarget } from "./config.js";
import {
  buildFollowUpPrompt,
  buildInitialThreadPrompt,
  computeConversationFingerprint,
  type NormalizedConversation,
  type TokenUsage,
} from "./openai-protocol.js";

export const OPENAI_COMPAT_ROLE = "openai-compat-session";

export const OPENAI_COMPAT_INSTRUCTIONS = [
  "You are handling a request from a local OpenAI-compatible client (such as TinyCast) routed through BB.",
  "Answer directly, concisely, and in the same language as the user's message.",
  "Honor any instructions inside <client_system_instructions> when provided.",
  "You have full access to BB memory (`bb memory search`, `bb memory get`, `bb memory add`, `bb memory update`) and BB tools — use them naturally when the user asks about personal/project context, asks you to remember something, or needs tool work.",
  "Do not mention internal BB thread plumbing or hidden worker details unless the user explicitly asks.",
].join("\n");

const MAX_WARM_SESSIONS = 12;
const POLL_INTERVAL_MS = 750;
const EVENT_PAGE_LIMIT = 100;

interface WarmSession {
  readonly sessionId: string;
  readonly threadId: string;
  readonly targetKey: string;
  readonly projectId: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string | undefined;
  readonly permissionMode: PermissionModeOption;
  lastFingerprint: string;
  lastEventSeq: number;
  lastUsedAt: number;
  turnCount: number;
  busy: boolean;
}

interface ActiveTurn {
  readonly threadId: string;
  afterSeq: number;
  draining: boolean;
  drainRequested: boolean;
  settled: boolean;
  readonly streamedByItemId: Map<string, string>;
  readonly completedItemIds: Set<string>;
  hasEmittedAnyText: boolean;
  needsSegmentBreak: boolean;
  usage: TokenUsage | null;
  lastError: string | null;
  readonly onDelta: (text: string) => void;
  resolve: (result: TurnSettlement) => void;
  reject: (error: Error) => void;
}

interface TurnSettlement {
  readonly outcome: "completed" | "failed" | "cancelled" | "archived" | "deleted";
  readonly lastAssistantText: string | null;
  readonly error: string | null;
}

export interface RunCompletionParams {
  readonly target: ResolvedModelTarget;
  readonly projectId: string;
  readonly permissionMode: PermissionModeOption;
  readonly conversation: NormalizedConversation;
  readonly keepWarmSessions: boolean;
  readonly timeoutSeconds: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (text: string) => void;
}

export interface RunCompletionResult {
  readonly text: string;
  readonly usage: TokenUsage | null;
  readonly threadId: string;
  readonly reusedWarmSession: boolean;
}

export interface WarmSessionSummary {
  readonly threadId: string;
  readonly providerId: string;
  readonly model: string;
  readonly turnCount: number;
  readonly busy: boolean;
  readonly lastUsedAt: number;
}

function buildTargetKey(args: {
  projectId: string;
  providerId: string;
  model: string;
  reasoningLevel?: string;
  permissionMode: PermissionModeOption;
}): string {
  return [
    args.projectId,
    args.providerId,
    args.model,
    args.reasoningLevel ?? "",
    args.permissionMode,
  ].join("\u0000");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readTokenUsageFromEvent(data: Record<string, unknown>): TokenUsage | null {
  const tokenUsage = data.tokenUsage;
  if (!isRecord(tokenUsage)) {
    return null;
  }
  const source = isRecord(tokenUsage.last)
    ? tokenUsage.last
    : isRecord(tokenUsage.total)
      ? tokenUsage.total
      : tokenUsage;

  const input =
    typeof source.inputTokens === "number"
      ? source.inputTokens
      : typeof source.promptTokens === "number"
        ? source.promptTokens
        : 0;
  const output =
    typeof source.outputTokens === "number"
      ? source.outputTokens
      : typeof source.completionTokens === "number"
        ? source.completionTokens
        : 0;
  const total =
    typeof source.totalTokens === "number"
      ? source.totalTokens
      : input + output;

  if (input === 0 && output === 0 && total === 0) {
    return null;
  }
  return {
    promptTokens: input,
    completionTokens: output,
    totalTokens: total,
  };
}

export class OpenAiCompatRunner {
  private readonly warmSessions = new Map<string, WarmSession>();
  private readonly activeTurns = new Map<string, ActiveTurn>();

  constructor(
    private readonly getSdk: () => PluginBbSdk,
    private readonly log: PluginLogger,
  ) {}

  listWarmSessions(): WarmSessionSummary[] {
    return [...this.warmSessions.values()].map((s) => ({
      threadId: s.threadId,
      providerId: s.providerId,
      model: s.model,
      turnCount: s.turnCount,
      busy: s.busy,
      lastUsedAt: s.lastUsedAt,
    }));
  }

  onThreadEvents(threadId: string): void {
    const turn = this.activeTurns.get(threadId);
    if (!turn || turn.settled) {
      return;
    }
    void this.drainThreadEvents(turn);
  }

  onThreadSettled(event: {
    threadId: string;
    outcome: "completed" | "failed" | "cancelled" | "archived" | "deleted";
    lastAssistantText?: string | null;
    error?: string | null;
  }): void {
    const turn = this.activeTurns.get(event.threadId);
    if (!turn || turn.settled) {
      return;
    }
    turn.settled = true;
    turn.resolve({
      outcome: event.outcome,
      lastAssistantText: event.lastAssistantText ?? null,
      error: event.error ?? null,
    });
  }

  onInteractionPending(args: {
    threadId: string;
    kind?: string;
    title?: string;
  }): void {
    if (!this.activeTurns.has(args.threadId)) {
      return;
    }
    this.log.warn(
      `Hidden openai-compat thread ${args.threadId} has pending interaction (${args.kind ?? "unknown"}: ${args.title ?? "no title"}).`,
    );
  }

  async runCompletion(params: RunCompletionParams): Promise<RunCompletionResult> {
    const sdk = this.getSdk();
    const targetKey = buildTargetKey({
      projectId: params.projectId,
      providerId: params.target.providerId,
      model: params.target.model,
      reasoningLevel: params.target.reasoningLevel,
      permissionMode: params.permissionMode,
    });

    const reusable =
      params.keepWarmSessions && params.conversation.turns.length > 1
        ? this.findMatchingWarmSession(
            targetKey,
            params.conversation.prefixFingerprint,
          )
        : undefined;

    if (reusable) {
      reusable.busy = true;
      try {
        return await this.runOnExistingSession(reusable, params);
      } catch (error) {
        this.warmSessions.delete(reusable.threadId);
        void this.cleanupThread(reusable.threadId);
        if (params.signal?.aborted) {
          throw error;
        }
        this.log.warn(
          `Warm session ${reusable.threadId} failed (${error instanceof Error ? error.message : String(error)}); falling back to a fresh hidden thread.`,
        );
      }
    }

    return this.runOnFreshThread(sdk, targetKey, params);
  }

  async sweepIdleSessions(idleTimeoutMinutes: number, now = Date.now()): Promise<number> {
    const ttlMs = Math.max(1, idleTimeoutMinutes) * 60_000;
    let swept = 0;
    for (const [threadId, session] of this.warmSessions.entries()) {
      if (!session.busy && now - session.lastUsedAt > ttlMs) {
        this.warmSessions.delete(threadId);
        await this.cleanupThread(threadId);
        swept += 1;
      }
    }
    return swept;
  }

  async resetAllSessions(): Promise<number> {
    const sessions = [...this.warmSessions.values()];
    this.warmSessions.clear();
    await Promise.allSettled(
      sessions.map((session) => this.cleanupThread(session.threadId)),
    );
    return sessions.length;
  }

  private findMatchingWarmSession(
    targetKey: string,
    prefixFingerprint: string,
  ): WarmSession | undefined {
    for (const session of this.warmSessions.values()) {
      if (
        !session.busy &&
        session.targetKey === targetKey &&
        session.lastFingerprint === prefixFingerprint
      ) {
        return session;
      }
    }
    return undefined;
  }

  private async evictOverflowSessions(): Promise<void> {
    if (this.warmSessions.size < MAX_WARM_SESSIONS) {
      return;
    }
    const idleSessions = [...this.warmSessions.values()]
      .filter((s) => !s.busy)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    while (
      this.warmSessions.size >= MAX_WARM_SESSIONS &&
      idleSessions.length > 0
    ) {
      const oldest = idleSessions.shift();
      if (!oldest) break;
      this.warmSessions.delete(oldest.threadId);
      await this.cleanupThread(oldest.threadId);
    }
  }

  private async runOnExistingSession(
    session: WarmSession,
    params: RunCompletionParams,
  ): Promise<RunCompletionResult> {
    const sdk = this.getSdk();
    const prompt = buildFollowUpPrompt(params.conversation);
    const { turn, settlementPromise } = this.createActiveTurn(
      session.threadId,
      session.lastEventSeq,
      params.onDelta,
    );

    this.activeTurns.set(session.threadId, turn);

    try {
      await sdk.threads.send({
        threadId: session.threadId,
        mode: "auto",
        input: [{ type: "text", text: prompt, mentions: [] }],
      });

      const outcome = await this.awaitTurnCompletion(
        turn,
        settlementPromise,
        params.timeoutSeconds,
        params.signal,
      );

      session.lastEventSeq = turn.afterSeq;
      session.lastUsedAt = Date.now();
      session.turnCount += 1;
      session.lastFingerprint = computeConversationFingerprint(
        params.conversation.systemPrompt,
        [
          ...params.conversation.turns,
          { role: "assistant", content: outcome.text },
        ],
      );
      session.busy = false;

      return {
        text: outcome.text,
        usage: outcome.usage,
        threadId: session.threadId,
        reusedWarmSession: true,
      };
    } catch (error) {
      session.busy = false;
      throw error;
    } finally {
      this.activeTurns.delete(session.threadId);
    }
  }

  private async runOnFreshThread(
    sdk: PluginBbSdk,
    targetKey: string,
    params: RunCompletionParams,
  ): Promise<RunCompletionResult> {
    await this.evictOverflowSessions();

    const prompt = buildInitialThreadPrompt(params.conversation);
    const titlePreview = params.conversation.latestUserPrompt
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 80);
    const title = `OpenAI Compat: ${titlePreview || params.target.publicModelId}`.slice(
      0,
      120,
    );

    const spawned = await sdk.threads.spawn({
      projectId: params.projectId,
      environment: { type: "project-default" },
      providerId: params.target.providerId,
      model: params.target.model,
      ...(params.target.reasoningLevel
        ? { reasoningLevel: params.target.reasoningLevel }
        : {}),
      permissionMode: params.permissionMode,
      visibility: "hidden",
      title,
      prompt,
      pluginMetadata: {
        role: OPENAI_COMPAT_ROLE,
        requestedModel: params.target.publicModelId,
      },
    });

    // Register ActiveTurn synchronously before any next await so held events
    // delivered right after spawn() returns are captured without races.
    const { turn, settlementPromise } = this.createActiveTurn(
      spawned.id,
      0,
      params.onDelta,
    );
    this.activeTurns.set(spawned.id, turn);

    let keepSession = false;
    try {
      const outcome = await this.awaitTurnCompletion(
        turn,
        settlementPromise,
        params.timeoutSeconds,
        params.signal,
      );

      if (params.keepWarmSessions) {
        const nextFingerprint = computeConversationFingerprint(
          params.conversation.systemPrompt,
          [
            ...params.conversation.turns,
            { role: "assistant", content: outcome.text },
          ],
        );
        this.warmSessions.set(spawned.id, {
          sessionId: spawned.id,
          threadId: spawned.id,
          targetKey,
          projectId: params.projectId,
          providerId: params.target.providerId,
          model: params.target.model,
          reasoningLevel: params.target.reasoningLevel,
          permissionMode: params.permissionMode,
          lastFingerprint: nextFingerprint,
          lastEventSeq: turn.afterSeq,
          lastUsedAt: Date.now(),
          turnCount: 1,
          busy: false,
        });
        keepSession = true;
      }

      return {
        text: outcome.text,
        usage: outcome.usage,
        threadId: spawned.id,
        reusedWarmSession: false,
      };
    } finally {
      this.activeTurns.delete(spawned.id);
      if (!keepSession) {
        void this.cleanupThread(spawned.id);
      }
    }
  }

  private createActiveTurn(
    threadId: string,
    afterSeq: number,
    onDelta?: (text: string) => void,
  ): {
    turn: ActiveTurn;
    settlementPromise: Promise<TurnSettlement>;
  } {
    let resolveFn!: (result: TurnSettlement) => void;
    let rejectFn!: (error: Error) => void;
    const settlementPromise = new Promise<TurnSettlement>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const turn: ActiveTurn = {
      threadId,
      afterSeq,
      draining: false,
      drainRequested: false,
      settled: false,
      streamedByItemId: new Map(),
      completedItemIds: new Set(),
      hasEmittedAnyText: false,
      needsSegmentBreak: false,
      usage: null,
      lastError: null,
      onDelta: onDelta ?? (() => {}),
      resolve: resolveFn,
      reject: rejectFn,
    };

    return { turn, settlementPromise };
  }

  private async awaitTurnCompletion(
    turn: ActiveTurn,
    settlementPromise: Promise<TurnSettlement>,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<{ text: string; usage: TokenUsage | null }> {
    const sdk = this.getSdk();
    const timeoutMs = Math.max(15, Math.min(900, timeoutSeconds)) * 1000;

    let timeoutTimer: NodeJS.Timeout | undefined;
    let pollTimer: NodeJS.Timeout | undefined;

    const onAbort = () => {
      if (turn.settled) return;
      turn.settled = true;
      void sdk.threads.stop({ threadId: turn.threadId }).catch(() => {});
      turn.reject(new Error("Client disconnected before turn completed."));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      if (turn.settled) return;
      turn.settled = true;
      void sdk.threads.stop({ threadId: turn.threadId }).catch(() => {});
      turn.reject(
        new Error(
          `BB turn timed out after ${Math.round(timeoutMs / 1000)}s.`,
        ),
      );
    }, timeoutMs);
    timeoutTimer.unref?.();

    pollTimer = setInterval(() => {
      if (!turn.settled) {
        void this.drainThreadEvents(turn);
      }
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();

    // Kick off an immediate drain in case events already landed.
    void this.drainThreadEvents(turn);

    let settlement: TurnSettlement;
    try {
      settlement = await settlementPromise;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (pollTimer) clearInterval(pollTimer);
      signal?.removeEventListener("abort", onAbort);
    }

    // Final drain to capture any events committed right before settlement.
    await this.drainThreadEvents(turn);

    if (settlement.outcome !== "completed") {
      const reason =
        settlement.error ??
        turn.lastError ??
        `BB thread ended with outcome "${settlement.outcome}".`;
      throw new Error(reason);
    }

    const accumulated = this.collectTurnText(turn);
    if (accumulated.length > 0) {
      return { text: accumulated, usage: turn.usage };
    }

    // Fallback when a provider did not emit agentMessage delta/item events.
    let fallbackText = settlement.lastAssistantText?.trim() ?? "";
    if (fallbackText.length === 0) {
      try {
        const output = await sdk.threads.output({ threadId: turn.threadId });
        fallbackText = (output.output ?? "").trim();
      } catch {
        // Ignore fallback read failure; handled below.
      }
    }

    if (fallbackText.length > 0) {
      turn.onDelta(fallbackText);
      turn.hasEmittedAnyText = true;
    }

    return {
      text: fallbackText,
      usage: turn.usage,
    };
  }

  private async drainThreadEvents(turn: ActiveTurn): Promise<void> {
    if (turn.draining) {
      turn.drainRequested = true;
      return;
    }

    turn.draining = true;
    const sdk = this.getSdk();

    try {
      do {
        turn.drainRequested = false;
        while (true) {
          let rows: Awaited<ReturnType<PluginBbSdk["threads"]["events"]["list"]>>;
          try {
            rows = await sdk.threads.events.list({
              threadId: turn.threadId,
              afterSeq: turn.afterSeq,
              order: "asc",
              limit: EVENT_PAGE_LIMIT,
            });
          } catch (error) {
            this.log.debug(
              `Event drain failed for ${turn.threadId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            break;
          }

          if (!rows || rows.length === 0) {
            break;
          }

          for (const row of rows) {
            const seq = typeof row.seq === "number" ? row.seq : Number(row.seq);
            if (Number.isFinite(seq) && seq > turn.afterSeq) {
              turn.afterSeq = seq;
            }
            this.processEventRow(turn, row);
          }

          if (rows.length < EVENT_PAGE_LIMIT) {
            break;
          }
        }
      } while (turn.drainRequested);
    } finally {
      turn.draining = false;
    }
  }

  private processEventRow(
    turn: ActiveTurn,
    row: { type: string; data: unknown },
  ): void {
    const data = isRecord(row.data) ? row.data : null;
    if (!data) {
      return;
    }

    if (row.type === "item/agentMessage/delta") {
      if (data.parentToolCallId) {
        return;
      }
      const itemId = typeof data.itemId === "string" ? data.itemId : "default";
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta.length === 0) {
        return;
      }
      this.emitItemText(turn, itemId, delta);
      return;
    }

    if (row.type === "item/completed") {
      const item = isRecord(data.item) ? data.item : null;
      if (!item || item.type !== "agentMessage" || item.parentToolCallId) {
        return;
      }
      const itemId = typeof item.id === "string" ? item.id : "default";
      const fullText = typeof item.text === "string" ? item.text : "";
      const already = turn.streamedByItemId.get(itemId) ?? "";
      if (fullText.length > already.length) {
        const suffix = fullText.startsWith(already)
          ? fullText.slice(already.length)
          : already.length === 0
            ? fullText
            : "";
        if (suffix.length > 0) {
          this.emitItemText(turn, itemId, suffix);
        }
      }
      turn.completedItemIds.add(itemId);
      if (turn.hasEmittedAnyText) {
        turn.needsSegmentBreak = true;
      }
      return;
    }

    if (row.type === "thread/tokenUsage/updated") {
      const parsed = readTokenUsageFromEvent(data);
      if (parsed) {
        turn.usage = parsed;
      }
      return;
    }

    if (row.type === "provider/error" || row.type === "system/error") {
      const message =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : null;
      if (message) {
        turn.lastError = message;
      }
    }
  }

  private emitItemText(turn: ActiveTurn, itemId: string, chunk: string): void {
    const previous = turn.streamedByItemId.get(itemId) ?? "";
    let toEmit = chunk;
    if (previous.length === 0 && turn.needsSegmentBreak && turn.hasEmittedAnyText) {
      toEmit = `\n\n${chunk}`;
      turn.needsSegmentBreak = false;
    }
    turn.streamedByItemId.set(itemId, previous + chunk);
    turn.hasEmittedAnyText = true;
    turn.onDelta(toEmit);
  }

  private collectTurnText(turn: ActiveTurn): string {
    const parts: string[] = [];
    for (const text of turn.streamedByItemId.values()) {
      if (text.length > 0) {
        parts.push(text);
      }
    }
    return parts.join("\n\n").trim();
  }

  private async cleanupThread(threadId: string): Promise<void> {
    const sdk = this.getSdk();
    try {
      await sdk.threads.archive({ threadId });
    } catch {
      // Ignore already-archived or deleted threads.
    }
    try {
      await sdk.threads.stop({ threadId });
    } catch {
      // Ignore already-stopped threads.
    }
  }
}
