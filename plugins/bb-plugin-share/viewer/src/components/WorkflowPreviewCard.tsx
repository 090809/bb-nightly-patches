import {
  AlertCircle,
  Check,
  ChevronRight,
  Circle,
  Loader2,
  Workflow,
} from "lucide-react";
import type { PublicWorkflowRun } from "../../../src/shared-types";

function formatDuration(startMs: number | null, endMs: number | null): string | null {
  if (!startMs) return null;
  const end = endMs ?? Date.now();
  if (end < startMs) return null;
  const sec = Math.floor((end - startMs) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function StatusIcon({ status }: { status: string }) {
  if (status === "running" || status === "starting" || status === "queued") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-timeline-accent" />;
  }
  if (status === "succeeded" || status === "completed") {
    return <Check className="size-3.5 shrink-0 text-success-foreground" />;
  }
  if (status === "failed" || status === "error") {
    return <AlertCircle className="size-3.5 shrink-0 text-destructive-text" />;
  }
  return <Circle className="size-3 shrink-0 text-subtle-foreground/60" />;
}

function statusBadgeStyle(status: string): string {
  if (status === "running" || status === "starting") {
    return "bg-[color-mix(in_oklab,var(--timeline-accent)_14%,transparent)] text-timeline-accent";
  }
  if (status === "succeeded" || status === "completed") {
    return "bg-[color-mix(in_oklab,var(--success)_14%,transparent)] text-success-foreground";
  }
  if (status === "failed" || status === "error") {
    return "bg-[color-mix(in_oklab,var(--destructive)_14%,transparent)] text-destructive-text";
  }
  return "bg-surface-recessed text-muted-foreground";
}

export function WorkflowPreviewCard({
  runId,
  run,
  onSelectThread,
}: {
  runId: string;
  run?: PublicWorkflowRun;
  onSelectThread?: (threadId: string) => void;
}) {
  if (!run) {
    return (
      <div className="my-3 flex items-center gap-2 rounded-lg border border-border-seam bg-surface-recessed px-3.5 py-2.5 text-xs text-muted-foreground">
        <Workflow className="size-3.5 shrink-0 text-subtle-foreground" />
        <span>Workflow run</span>
        <code className="font-mono text-[11px]">{runId}</code>
      </div>
    );
  }

  const totalDuration = formatDuration(run.startedAt ?? run.createdAt, run.finishedAt);
  const activePhaseIndex = run.phase
    ? run.phases.findIndex((p) => p.title === run.phase)
    : -1;

  const callsByPhase = new Map<string, typeof run.calls>();
  const unphasedCalls: typeof run.calls = [];
  for (const call of run.calls) {
    if (call.phase) {
      const list = callsByPhase.get(call.phase) ?? [];
      list.push(call);
      callsByPhase.set(call.phase, list);
    } else {
      unphasedCalls.push(call);
    }
  }

  const renderCallRow = (call: PublicWorkflowRun["calls"][number]) => {
    const clickable = Boolean(call.childThreadId && onSelectThread);
    const dur = formatDuration(call.startedAt, call.finishedAt);
    return (
      <button
        key={call.id}
        type="button"
        disabled={!clickable}
        onClick={() => {
          if (call.childThreadId && onSelectThread) {
            onSelectThread(call.childThreadId);
          }
        }}
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
          clickable
            ? "cursor-pointer hover:bg-state-hover"
            : "cursor-default"
        }`}
      >
        <StatusIcon status={call.status} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {call.title}
        </span>
        {call.model ? (
          <span className="hidden shrink-0 rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-[10px] text-subtle-foreground sm:inline">
            {call.model}
          </span>
        ) : null}
        {dur ? (
          <span className="shrink-0 font-mono text-[11px] text-subtle-foreground">
            {dur}
          </span>
        ) : null}
        {clickable ? (
          <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
        ) : null}
      </button>
    );
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-border bg-surface-raised">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-seam px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Workflow className="size-4 shrink-0 text-timeline-accent" />
          <span className="truncate text-sm font-medium text-foreground">
            {run.name}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {totalDuration ? (
            <span className="font-mono text-[11px] text-subtle-foreground">
              {totalDuration}
            </span>
          ) : null}
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${statusBadgeStyle(run.status)}`}
          >
            {run.status === "running" ? (
              <span className="size-1.5 animate-pulse rounded-full bg-timeline-accent" />
            ) : null}
            {run.status}
          </span>
        </div>
      </div>

      {run.description ? (
        <p className="border-b border-border-seam px-3.5 py-2 text-xs text-muted-foreground">
          {run.description}
        </p>
      ) : null}

      <div className="space-y-2.5 p-3">
        {run.phases.length > 0 ? (
          run.phases.map((phase, idx) => {
            const phaseCalls = callsByPhase.get(phase.title) ?? [];
            const isDone =
              run.status === "succeeded" ||
              (activePhaseIndex >= 0 && idx < activePhaseIndex) ||
              (phaseCalls.length > 0 &&
                phaseCalls.every(
                  (c) => c.status === "succeeded" || c.status === "completed",
                ) &&
                run.phase !== phase.title);
            const isActive =
              run.status === "running" && run.phase === phase.title;
            const phaseStatus = isActive
              ? "running"
              : isDone
                ? "succeeded"
                : "pending";

            return (
              <div
                key={phase.title}
                className="rounded-lg border border-border-seam bg-card px-2.5 py-2"
              >
                <div className="flex items-center gap-2 text-xs">
                  <StatusIcon status={phaseStatus} />
                  <span className="font-medium text-foreground">
                    {phase.title}
                  </span>
                  {phase.detail ? (
                    <span className="min-w-0 truncate text-subtle-foreground">
                      — {phase.detail}
                    </span>
                  ) : null}
                </div>
                {phaseCalls.length > 0 ? (
                  <div className="mt-1.5 space-y-0.5 border-l border-border-seam pl-2.5">
                    {phaseCalls.map(renderCallRow)}
                  </div>
                ) : null}
              </div>
            );
          })
        ) : null}

        {unphasedCalls.length > 0 ? (
          <div className="space-y-0.5">{unphasedCalls.map(renderCallRow)}</div>
        ) : null}

        {run.error ? (
          <div className="rounded-md bg-[color-mix(in_oklab,var(--destructive)_10%,transparent)] px-2.5 py-2 text-xs text-destructive-text">
            {run.error}
          </div>
        ) : null}
      </div>
    </div>
  );
}
