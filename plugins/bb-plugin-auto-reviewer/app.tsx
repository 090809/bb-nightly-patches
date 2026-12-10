import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type StandardSchemaV1InferOutput,
} from "@get-bb/plugin-sdk/app";
import type { AutoReviewerRpcContract } from "./src/rpc.js";

type StateView = StandardSchemaV1InferOutput<
  AutoReviewerRpcContract["getState"]["output"]
>;
type ConfigValue = StateView["config"];
type TestResult = StandardSchemaV1InferOutput<
  AutoReviewerRpcContract["testDecision"]["output"]
>;

const STATE_CHANGED_CHANNEL = "state-changed";

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

type AuditDecision = StateView["recentAudit"][number]["decision"];

function decisionBadgeClass(decision: AuditDecision): string {
  switch (decision) {
    case "allow_once":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
    case "deny":
      return "bg-red-500/15 text-red-700 dark:text-red-300";
    case "deny_suggest_bypass":
      return "bg-orange-500/15 text-orange-700 dark:text-orange-300";
    case "ask_user":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
  }
}

function decisionLabel(decision: AuditDecision): string {
  switch (decision) {
    case "allow_once":
      return "allow_once";
    case "deny":
      return "deny";
    case "deny_suggest_bypass":
      return "deny · suggest bypass";
    case "ask_user":
      return "ask_user";
  }
}

function AutoReviewerSettings() {
  const rpc = useRpc<AutoReviewerRpcContract>();
  const [state, setState] = useState<StateView | null>(null);
  const [draft, setDraft] = useState<ConfigValue | null>(null);
  const [allowText, setAllowText] = useState("");
  const [askText, setAskText] = useState("");
  const [denyText, setDenyText] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [testCommand, setTestCommand] = useState("pnpm test");
  const [testGoal, setTestGoal] = useState("Run the test suite to verify my changes");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const mountedRef = useRef(true);

  const syncFromState = useCallback((next: StateView, resetDraft: boolean) => {
    setState(next);
    if (resetDraft) {
      setDraft(next.config);
      setAllowText(next.config.extraAllowPatterns.join("\n"));
      setAskText(next.config.extraAskPatterns.join("\n"));
      setDenyText(next.config.extraDenyPatterns.join("\n"));
    }
  }, []);

  const loadState = useCallback(
    (resetDraft: boolean) => {
      void rpc.call("getState", {}).then(
        (next) => {
          if (!mountedRef.current) return;
          syncFromState(next, resetDraft);
          setErrorMessage(null);
        },
        (error: unknown) => {
          if (!mountedRef.current) return;
          setErrorMessage(
            error instanceof Error ? error.message : String(error),
          );
        },
      );
    },
    [rpc, syncFromState],
  );

  useEffect(() => {
    mountedRef.current = true;
    loadState(true);
    return () => {
      mountedRef.current = false;
    };
  }, [loadState]);

  useRealtime(STATE_CHANGED_CHANNEL, () => {
    loadState(false);
  });

  const availableProviders = useMemo(
    () => (state?.providers ?? []).filter((p) => p.available),
    [state],
  );

  const selectedProvider = useMemo(() => {
    if (!draft) return null;
    return (
      availableProviders.find((p) => p.id === draft.judgeProviderId) ?? null
    );
  }, [availableProviders, draft]);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const updated = await rpc.call("updateConfig", {
        ...draft,
        extraAllowPatterns: splitLines(allowText),
        extraAskPatterns: splitLines(askText),
        extraDenyPatterns: splitLines(denyText),
      });
      if (!mountedRef.current) return;
      setDraft(updated.config);
      setStatusMessage("Saved");
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!testCommand.trim()) return;
    setTesting(true);
    setTestResult(null);
    setErrorMessage(null);
    try {
      const result = await rpc.call("testDecision", {
        command: testCommand.trim(),
        goal: testGoal.trim() || undefined,
      });
      if (!mountedRef.current) return;
      setTestResult(result);
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) setTesting(false);
    }
  };

  const handleClearAudit = async () => {
    await rpc.call("clearAudit", {});
    loadState(false);
  };

  if (!draft) {
    return (
      <div className="space-y-2 text-sm text-muted-foreground">
        {errorMessage ? `Error: ${errorMessage}` : "Loading Universal Auto Reviewer…"}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h3 className="text-base font-medium">Universal Auto Reviewer</h3>
        <p className="text-sm text-muted-foreground">
          Intercepts approval requests across Claude Code, Codex, ACP (Kimi, Antigravity, etc.),
          and Pi in Auto mode using deterministic safety rules plus your chosen LLM judge.
        </p>
      </div>

      {errorMessage && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {errorMessage}
        </div>
      )}

      <div className="space-y-4 rounded-lg border border-border p-4">
        <label className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">Enable Universal Auto Reviewer</div>
            <div className="text-xs text-muted-foreground">
              Review approvals automatically when a thread runs in Auto mode.
            </div>
          </div>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            className="h-4 w-4"
          />
        </label>

        <label className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">Strict Git Writes</div>
            <div className="text-xs text-muted-foreground">
              Always ask you before git add, commit, push, rebase, merge, or gh write commands.
            </div>
          </div>
          <input
            type="checkbox"
            checked={draft.strictGitWrites}
            onChange={(e) =>
              setDraft({ ...draft, strictGitWrites: e.target.checked })
            }
            className="h-4 w-4"
          />
        </label>

        <label className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">Also Review Accept-Edits Threads</div>
            <div className="text-xs text-muted-foreground">
              Off by default so Accept Edits keeps asking you directly.
            </div>
          </div>
          <input
            type="checkbox"
            checked={draft.applyToAcceptEdits}
            onChange={(e) =>
              setDraft({ ...draft, applyToAcceptEdits: e.target.checked })
            }
            className="h-4 w-4"
          />
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Escalation Style
            </label>
            <select
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={draft.escalationStyle}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  escalationStyle: e.target
                    .value as ConfigValue["escalationStyle"],
                })
              }
            >
              <option value="claude-code">
                Claude Code style (deny with reason &amp; suggest user bypass)
              </option>
              <option value="card">
                Approval Card (show BB Approve/Deny card directly)
              </option>
            </select>
          </div>

          <label className="flex items-center justify-between gap-4 rounded-md border border-border/60 px-3 py-2">
            <div>
              <div className="text-xs font-medium">
                Steer Feedback on Deny (Codex / ACP)
              </div>
              <div className="text-xs text-muted-foreground">
                Send denial reason via steer-if-active for providers without native reject text.
              </div>
            </div>
            <input
              type="checkbox"
              checked={draft.sendSteerFeedbackOnDeny}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  sendSteerFeedbackOnDeny: e.target.checked,
                })
              }
              className="h-4 w-4"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Judge Provider
            </label>
            <select
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={draft.judgeProviderId}
              onChange={(e) => {
                const nextProviderId = e.target.value;
                const provider = availableProviders.find(
                  (p) => p.id === nextProviderId,
                );
                const nextModel = provider?.models[0]?.id ?? "";
                setDraft({
                  ...draft,
                  judgeProviderId: nextProviderId,
                  judgeModel: nextModel,
                });
              }}
            >
              <option value="">Auto-select available provider</option>
              {availableProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.displayName} ({provider.id})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Judge Model
            </label>
            <select
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={draft.judgeModel}
              onChange={(e) =>
                setDraft({ ...draft, judgeModel: e.target.value })
              }
            >
              <option value="">Auto-select model</option>
              {(selectedProvider?.models ?? []).map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName} ({model.id})
                </option>
              ))}
              {draft.judgeModel &&
                !(selectedProvider?.models ?? []).some(
                  (m) => m.id === draft.judgeModel,
                ) && (
                  <option value={draft.judgeModel}>{draft.judgeModel}</option>
                )}
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Reasoning Effort
            </label>
            <select
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={draft.judgeReasoningLevel}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  judgeReasoningLevel: e.target
                    .value as ConfigValue["judgeReasoningLevel"],
                })
              }
            >
              <option value="none">None</option>
              <option value="low">Low (fast)</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Judge Timeout (ms)
            </label>
            <input
              type="number"
              min={2000}
              max={60000}
              step={1000}
              value={draft.judgeTimeoutMs}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  judgeTimeoutMs: Number(e.target.value) || 30000,
                })
              }
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Warm Turns Before Recycle
            </label>
            <input
              type="number"
              min={1}
              max={100}
              value={draft.maxWarmTurns}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  maxWarmTurns: Number(e.target.value) || 50,
                })
              }
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">
            Custom Judge Instructions
          </label>
          <textarea
            rows={3}
            value={draft.customRulesPrompt}
            onChange={(e) =>
              setDraft({ ...draft, customRulesPrompt: e.target.value })
            }
            placeholder="Example: Allow go test and pnpm build freely; never allow commands touching production clusters."
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Extra Allow Regex (one per line)
            </label>
            <textarea
              rows={3}
              value={allowText}
              onChange={(e) => setAllowText(e.target.value)}
              placeholder="^go test\b"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Extra Ask Regex (one per line)
            </label>
            <textarea
              rows={3}
              value={askText}
              onChange={(e) => setAskText(e.target.value)}
              placeholder="\bprod\b"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Extra Deny Regex (one per line)
            </label>
            <textarea
              rows={3}
              value={denyText}
              onChange={(e) => setDenyText(e.target.value)}
              placeholder="curl.*169\.254"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save settings"}
          </button>
          {statusMessage && (
            <span className="text-xs text-muted-foreground">{statusMessage}</span>
          )}
        </div>
      </div>

      <div className="space-y-3 rounded-lg border border-border p-4">
        <div className="text-sm font-medium">Dry-Run Test</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            type="text"
            value={testCommand}
            onChange={(e) => setTestCommand(e.target.value)}
            placeholder="Command to evaluate"
            className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
          />
          <input
            type="text"
            value={testGoal}
            onChange={(e) => setTestGoal(e.target.value)}
            placeholder="Simulated user goal"
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
          />
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTest()}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {testing ? "Evaluating…" : "Evaluate"}
          </button>
          {testResult && (
            <div className="space-y-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded px-1.5 py-0.5 font-medium ${decisionBadgeClass(testResult.decision)}`}
                >
                  {decisionLabel(testResult.decision)}
                </span>
                <span className="text-muted-foreground">
                  {testResult.stage} · {testResult.durationMs}ms
                  {testResult.judgeModel ? ` · ${testResult.judgeModel}` : ""}
                </span>
                <span>{testResult.reason}</span>
              </div>
              {testResult.modelFeedback && (
                <pre className="whitespace-pre-wrap rounded-md border border-border/60 bg-muted/40 p-2 font-mono text-xs text-muted-foreground">
                  {testResult.modelFeedback}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex items-center justify-between">
          <div className="text-sm font-medium">Recent Decisions</div>
          <button
            type="button"
            onClick={() => void handleClearAudit()}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            Clear log
          </button>
        </div>
        {(state?.recentAudit ?? []).length === 0 ? (
          <div className="text-xs text-muted-foreground">
            No approval decisions recorded yet.
          </div>
        ) : (
          <div className="max-h-72 space-y-2 overflow-y-auto">
            {(state?.recentAudit ?? []).map((entry) => (
              <div
                key={entry.id}
                className="rounded-md border border-border/60 p-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded px-1.5 py-0.5 font-medium ${decisionBadgeClass(entry.decision)}`}
                  >
                    {decisionLabel(entry.decision)}
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {entry.providerId}
                  </span>
                  <span className="text-muted-foreground">
                    {entry.stage} · {entry.durationMs}ms
                    {entry.judgeModel ? ` · ${entry.judgeModel}` : ""}
                  </span>
                </div>
                <div className="mt-1 truncate font-mono">
                  {entry.subjectSummary}
                </div>
                <div className="mt-0.5 text-muted-foreground">{entry.reason}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "auto-reviewer",
    component: AutoReviewerSettings,
  });
});
