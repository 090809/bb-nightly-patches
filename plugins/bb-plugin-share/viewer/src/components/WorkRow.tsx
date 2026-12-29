import { useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Circle,
  FileCode2,
  FileText,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Search,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ViewerWorkRow } from "../../../src/shared-types";
import { TimelineRowView } from "./TimelineRowView";

function formatDuration(startMs: number, endMs: number | null): string | null {
  if (!startMs || !endMs || endMs < startMs) return null;
  const sec = (endMs - startMs) / 1000;
  if (sec < 1) return `${Math.round(endMs - startMs)}ms`;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

function StatusGlyph({ status }: { status: string }) {
  if (status === "pending") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-timeline-accent" />;
  }
  if (status === "error") {
    return <AlertCircle className="size-3.5 shrink-0 text-destructive-text" />;
  }
  return null;
}

function UnifiedDiffBlock({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="max-h-96 overflow-auto rounded-md border border-border-seam bg-surface-recessed-solid p-2 font-mono text-xs leading-5">
      {lines.map((line, i) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        return (
          <div
            key={i}
            className={
              isAdd
                ? "bg-[color-mix(in_oklab,var(--diff-added)_12%,transparent)] px-1.5 text-diff-added"
                : isDel
                  ? "bg-[color-mix(in_oklab,var(--diff-removed)_12%,transparent)] px-1.5 text-diff-removed"
                  : isHunk
                    ? "px-1.5 text-timeline-accent"
                    : "px-1.5 text-muted-foreground"
            }
          >
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

function workRowMeta(row: ViewerWorkRow): {
  icon: React.ReactNode;
  label: string;
  secondary?: string;
  expandable: boolean;
} {
  const iconCls = "size-3.5 shrink-0 text-subtle-foreground";

  if (row.presentation?.title) {
    return {
      icon: <Wrench className={iconCls} />,
      label: row.presentation.title,
      secondary: row.presentation.subtitle ?? undefined,
      expandable: Boolean(
        row.output ||
          row.command ||
          row.toolArgs ||
          row.change?.diff ||
          row.presentation.detail ||
          row.childRows?.length,
      ),
    };
  }

  switch (row.workKind) {
    case "command":
      return {
        icon: <Terminal className={iconCls} />,
        label: row.description || row.command || "Run command",
        secondary:
          row.description && row.command ? row.command : undefined,
        expandable: Boolean(row.command || row.output),
      };
    case "file-change": {
      const target = row.change?.path ?? row.path ?? "Edit file";
      const stats = [
        row.change?.additions !== undefined ? `+${row.change.additions}` : "",
        row.change?.deletions !== undefined ? `-${row.change.deletions}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return {
        icon: <FileCode2 className={iconCls} />,
        label: target,
        secondary: stats || row.change?.kind,
        expandable: Boolean(row.change?.diff || row.stdout || row.stderr),
      };
    }
    case "file-read":
      return {
        icon: <FileText className={iconCls} />,
        label: `Read ${row.path ?? "file"}`,
        expandable: false,
      };
    case "search":
      return {
        icon: <Search className={iconCls} />,
        label: `Search ${row.query ? `“${row.query}”` : ""}`,
        secondary: row.path ?? undefined,
        expandable: false,
      };
    case "web-search":
      return {
        icon: <Globe className={iconCls} />,
        label:
          row.queries && row.queries.length > 0
            ? `Web search: ${row.queries.join(", ")}`
            : "Web search",
        expandable: false,
      };
    case "web-fetch":
      return {
        icon: <Globe className={iconCls} />,
        label: `Fetch ${row.url ?? "URL"}`,
        expandable: false,
      };
    case "image-view":
    case "image-generation":
      return {
        icon: <ImageIcon className={iconCls} />,
        label:
          row.workKind === "image-generation"
            ? row.prompt
              ? `Generate image: ${row.prompt}`
              : "Generate image"
            : `View image ${row.path ?? ""}`,
        expandable: Boolean(row.error),
      };
    case "plan-steps":
      return {
        icon: <ListChecks className={iconCls} />,
        label: row.explanation || `Plan (${row.steps?.length ?? 0} steps)`,
        expandable: Boolean(row.steps && row.steps.length > 0),
      };
    case "question":
      return {
        icon: <HelpCircle className={iconCls} />,
        label:
          row.questions && row.questions.length > 0
            ? row.questions[0]!.question
            : "Question",
        expandable: Boolean(row.questions && row.questions.length > 0),
      };
    case "delegation":
      return {
        icon: <Sparkles className={iconCls} />,
        label:
          row.description ||
          `Subagent${row.subagentType ? ` (${row.subagentType})` : ""}`,
        expandable: Boolean(row.output || row.childRows?.length),
      };
    case "workflow":
      return {
        icon: <Sparkles className={iconCls} />,
        label: row.workflowName || row.description || "Workflow",
        expandable: Boolean(row.summary || row.error),
      };
    default:
      return {
        icon: <Wrench className={iconCls} />,
        label: row.toolName || row.title || row.workKind,
        expandable: Boolean(row.toolArgs || row.output || row.error),
      };
  }
}

export function WorkRow({
  row,
  token,
  activeThreadId,
  showTools,
  showThinking,
  subthreadTitles,
  onSelectThread,
  onSelectImage,
}: {
  row: ViewerWorkRow;
  token: string;
  activeThreadId: string;
  showTools: boolean;
  showThinking: boolean;
  subthreadTitles?: ReadonlyMap<string, string>;
  onSelectThread?: (threadId: string) => void;
  onSelectImage: (url: string) => void;
}) {
  const defaultOpen =
    row.workKind === "plan-steps" ||
    row.workKind === "question" ||
    row.status === "error";
  const [expanded, setExpanded] = useState(defaultOpen);
  const meta = workRowMeta(row);
  const duration = formatDuration(row.startedAt, row.completedAt);
  const linkedSubthreadId =
    row.childRef && subthreadTitles?.has(row.childRef) ? row.childRef : null;

  return (
    <div className="my-1 text-[13px]">
      <button
        type="button"
        disabled={!meta.expandable}
        onClick={() => meta.expandable && setExpanded((prev) => !prev)}
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors ${
          meta.expandable
            ? "cursor-pointer hover:bg-state-hover"
            : "cursor-default"
        }`}
      >
        {meta.expandable ? (
          <ChevronRight
            className={`size-3 shrink-0 text-subtle-foreground transition-transform ${
              expanded ? "rotate-90" : ""
            }`}
          />
        ) : (
          <span className="inline-block size-3 shrink-0" />
        )}
        {meta.icon}
        <span className="min-w-0 truncate text-readback-foreground">
          {meta.label}
        </span>
        {meta.secondary ? (
          <span className="hidden min-w-0 truncate font-mono text-xs text-subtle-foreground sm:inline">
            {meta.secondary}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {linkedSubthreadId && onSelectThread ? (
            <span
              role="link"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onSelectThread(linkedSubthreadId);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  onSelectThread(linkedSubthreadId);
                }
              }}
              className="rounded border border-border-seam bg-surface-recessed px-1.5 py-0.5 text-[11px] font-medium text-timeline-accent hover:bg-state-hover"
            >
              Open sub-thread →
            </span>
          ) : null}
          {row.exitCode !== undefined && row.exitCode !== null && row.exitCode !== 0 ? (
            <span className="rounded bg-[color-mix(in_oklab,var(--destructive)_12%,transparent)] px-1.5 py-0.5 font-mono text-[11px] text-destructive-text">
              exit {row.exitCode}
            </span>
          ) : null}
          {duration ? (
            <span className="font-mono text-[11px] text-subtle-foreground">
              {duration}
            </span>
          ) : null}
          <StatusGlyph status={row.status} />
        </span>
      </button>

      {expanded && meta.expandable ? (
        <div className="mt-1 ml-5 space-y-2 border-l border-border-seam pl-3">
          {row.workKind === "command" && row.command ? (
            <pre className="overflow-x-auto rounded-md border border-border-seam bg-surface-recessed-solid px-2.5 py-1.5 font-mono text-xs text-foreground">
              $ {row.command}
            </pre>
          ) : null}

          {row.change?.diff ? <UnifiedDiffBlock diff={row.change.diff} /> : null}

          {row.toolArgs && Object.keys(row.toolArgs).length > 0 ? (
            <pre className="max-h-60 overflow-auto rounded-md border border-border-seam bg-surface-recessed-solid p-2 font-mono text-xs text-muted-foreground">
              {JSON.stringify(row.toolArgs, null, 2)}
            </pre>
          ) : null}

          {row.output ? (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-seam bg-surface-recessed-solid p-2 font-mono text-xs text-muted-foreground">
              {row.output}
            </pre>
          ) : null}

          {row.stdout ? (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-seam bg-surface-recessed-solid p-2 font-mono text-xs text-muted-foreground">
              {row.stdout}
            </pre>
          ) : null}

          {row.stderr ? (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-seam bg-[color-mix(in_oklab,var(--destructive)_8%,transparent)] p-2 font-mono text-xs text-destructive-text">
              {row.stderr}
            </pre>
          ) : null}

          {row.steps && row.steps.length > 0 ? (
            <ul className="space-y-1 py-1">
              {row.steps.map((step, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2 text-xs text-foreground"
                >
                  {step.status === "completed" ? (
                    <Check className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
                  ) : step.status === "in_progress" ? (
                    <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-timeline-accent" />
                  ) : (
                    <Circle className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground" />
                  )}
                  <span
                    className={
                      step.status === "completed"
                        ? "text-muted-foreground line-through"
                        : ""
                    }
                  >
                    {step.step}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          {row.questions && row.questions.length > 0 ? (
            <div className="space-y-2 py-1">
              {row.questions.map((q, idx) => {
                const answerKey = q.id ?? q.question;
                const answer =
                  row.answers && answerKey in row.answers
                    ? row.answers[answerKey]
                    : undefined;
                return (
                  <div
                    key={idx}
                    className="rounded-md border border-border-seam bg-surface-recessed p-2.5 text-xs"
                  >
                    {q.header ? (
                      <div className="mb-0.5 font-medium text-subtle-foreground">
                        {q.header}
                      </div>
                    ) : null}
                    <div className="font-medium text-foreground">
                      {q.question}
                    </div>
                    {answer !== undefined ? (
                      <div className="mt-1.5 text-timeline-accent">
                        Answer:{" "}
                        {typeof answer === "string"
                          ? answer
                          : JSON.stringify(answer)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {row.summary ? (
            <p className="text-xs text-muted-foreground">{row.summary}</p>
          ) : null}

          {row.error ? (
            <p className="text-xs text-destructive-text">{row.error}</p>
          ) : null}

          {row.presentation?.detail ? (
            <p className="whitespace-pre-wrap text-xs text-muted-foreground">
              {row.presentation.detail}
            </p>
          ) : null}

          {row.childRows && row.childRows.length > 0 ? (
            <div className="space-y-1">
              {row.childRows.map((child) => (
                <TimelineRowView
                  key={child.id}
                  row={child}
                  token={token}
                  activeThreadId={activeThreadId}
                  showTools={showTools}
                  showThinking={showThinking}
                  subthreadTitles={subthreadTitles}
                  onSelectThread={onSelectThread}
                  onSelectImage={onSelectImage}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
