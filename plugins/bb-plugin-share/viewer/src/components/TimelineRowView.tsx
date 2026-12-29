import { useState } from "react";
import {
  Brain,
  ChevronRight,
  GitBranch,
  Layers,
  Loader2,
  Paperclip,
} from "lucide-react";
import type {
  PublicWorkflowRun,
  SharedTurnSummaryPayload,
  ViewerConversationRow,
  ViewerSystemRow,
  ViewerTimelineRow,
  ViewerTurnRow,
} from "../../../src/shared-types";
import { MarkdownContent } from "./MarkdownContent";
import { WorkRow } from "./WorkRow";

function formatTime(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatDuration(startMs: number, endMs: number | null): string | null {
  if (!startMs || !endMs || endMs < startMs) return null;
  const sec = (endMs - startMs) / 1000;
  if (sec < 1) return null;
  if (sec < 60) return `${Math.round(sec)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

function GeneratedSystemConversationRow({
  row,
  subthreadTitles,
  workflows,
  onSelectThread,
}: {
  row: ViewerConversationRow;
  subthreadTitles?: ReadonlyMap<string, string>;
  workflows?: Readonly<Record<string, PublicWorkflowRun>>;
  onSelectThread?: (threadId: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const time = formatTime(row.createdAt || row.startedAt);
  const cleaned = row.text.replace(/^\[bb system\]\s*\n+/i, "").trim();
  const firstLineBreak = cleaned.indexOf("\n");
  const firstLine =
    firstLineBreak >= 0 ? cleaned.slice(0, firstLineBreak).trim() : cleaned;
  const body =
    firstLineBreak >= 0 ? cleaned.slice(firstLineBreak + 1).trim() : "";

  const threadRefMatch = /^@thread:([a-zA-Z0-9_-]+)\s*(.*)$/.exec(firstLine);
  const linkedThreadId = threadRefMatch?.[1] ?? null;
  const linkedTitle =
    linkedThreadId && subthreadTitles?.get(linkedThreadId)
      ? subthreadTitles.get(linkedThreadId)!
      : null;
  const headerSuffix = threadRefMatch?.[2]?.replace(/:$/, "").trim() ?? "";

  return (
    <div className="my-3 rounded-lg border border-border-seam bg-surface-raised">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-state-hover"
      >
        <ChevronRight
          className={`size-3 shrink-0 text-subtle-foreground transition-transform ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <GitBranch className="size-3.5 shrink-0 text-subtle-foreground" />
        {linkedThreadId && linkedTitle && onSelectThread ? (
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              role="link"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onSelectThread(linkedThreadId);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  onSelectThread(linkedThreadId);
                }
              }}
              className="truncate font-medium text-timeline-accent hover:underline"
            >
              {linkedTitle}
            </span>
            {headerSuffix ? (
              <span className="text-subtle-foreground">{headerSuffix}</span>
            ) : null}
          </span>
        ) : (
          <span className="min-w-0 truncate text-muted-foreground">
            {firstLine || row.systemMessageKind || "System update"}
          </span>
        )}
        {time ? (
          <span className="ml-auto shrink-0 text-[11px] text-subtle-foreground">
            {time}
          </span>
        ) : null}
      </button>
      {expanded && (body || (!linkedTitle && cleaned)) ? (
        <div className="border-t border-border-seam px-3.5 py-2.5 text-sm">
          <MarkdownContent
            text={body || cleaned}
            subthreadTitles={subthreadTitles}
            workflows={workflows}
            onSelectThread={onSelectThread}
          />
        </div>
      ) : null}
    </div>
  );
}

function ConversationRowView({
  row,
  subthreadTitles,
  workflows,
  onSelectThread,
  onSelectImage,
}: {
  row: ViewerConversationRow;
  subthreadTitles?: ReadonlyMap<string, string>;
  workflows?: Readonly<Record<string, PublicWorkflowRun>>;
  onSelectThread?: (threadId: string) => void;
  onSelectImage: (url: string) => void;
}) {
  const time = formatTime(row.createdAt || row.startedAt);

  if (row.role === "user") {
    const isSystemGenerated =
      (row.systemMessageKind !== undefined &&
        row.systemMessageKind !== "unlabeled") ||
      /^\[bb system\]/i.test(row.text.trimStart());
    if (isSystemGenerated) {
      return (
        <GeneratedSystemConversationRow
          row={row}
          subthreadTitles={subthreadTitles}
          workflows={workflows}
          onSelectThread={onSelectThread}
        />
      );
    }

    return (
      <div className="group my-4 flex flex-col items-end">
        <div className="max-w-[85%] rounded-2xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-foreground sm:max-w-[78%]">
          {row.attachments && row.attachments.imageUrls.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {row.attachments.imageUrls.map((url, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onSelectImage(url)}
                  className="overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-90"
                >
                  <img
                    src={url}
                    alt={`Attachment ${idx + 1}`}
                    loading="lazy"
                    className="max-h-44 max-w-60 object-cover"
                  />
                </button>
              ))}
            </div>
          ) : null}

          {row.attachments && row.attachments.fileNames.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {row.attachments.fileNames.map((file, idx) => (
                <span
                  key={idx}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground"
                >
                  <Paperclip className="size-3" />
                  {file.name}
                </span>
              ))}
            </div>
          ) : null}

          {row.text.trim() !== "" ? (
            <div className="whitespace-pre-wrap break-words text-[0.9375rem] leading-relaxed">
              {row.text}
            </div>
          ) : null}
        </div>
        {time ? (
          <span className="mt-1 px-1 text-[11px] text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100">
            {time}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="group my-4">
      <div className="min-w-0">
        {row.attachments && row.attachments.imageUrls.length > 0 ? (
          <div className="mb-3 flex flex-wrap gap-2">
            {row.attachments.imageUrls.map((url, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onSelectImage(url)}
                className="overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-90"
              >
                <img
                  src={url}
                  alt={`Image ${idx + 1}`}
                  loading="lazy"
                  className="max-h-72 max-w-full object-contain"
                />
              </button>
            ))}
          </div>
        ) : null}
        <MarkdownContent
          text={row.text}
          subthreadTitles={subthreadTitles}
          workflows={workflows}
          onSelectThread={onSelectThread}
        />
      </div>
      {time ? (
        <div className="mt-1.5 text-[11px] text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100">
          {time}
        </div>
      ) : null}
    </div>
  );
}

function SystemRowView({
  row,
  showThinking,
}: {
  row: ViewerSystemRow;
  showThinking: boolean;
}) {
  const [open, setOpen] = useState(false);

  if (row.operationKind === "reasoning") {
    if (!showThinking) return null;
    const duration = formatDuration(row.startedAt, row.completedAt);
    const hasDetail = Boolean(row.detail && row.detail.trim() !== "");
    return (
      <div className="my-1.5 text-[13px]">
        <button
          type="button"
          disabled={!hasDetail}
          onClick={() => hasDetail && setOpen((v) => !v)}
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors ${
            hasDetail ? "cursor-pointer hover:bg-state-hover" : "cursor-default"
          }`}
        >
          {hasDetail ? (
            <ChevronRight
              className={`size-3 shrink-0 text-subtle-foreground transition-transform ${
                open ? "rotate-90" : ""
              }`}
            />
          ) : (
            <span className="inline-block size-3 shrink-0" />
          )}
          <Brain className="size-3.5 shrink-0 text-subtle-foreground" />
          <span className="text-readback-foreground">
            {row.title || "Thought"}
            {duration ? ` for ${duration}` : ""}
          </span>
        </button>
        {open && row.detail ? (
          <div className="mt-1 ml-5 border-l border-border-seam pl-3 text-xs leading-relaxed text-muted-foreground">
            <div className="whitespace-pre-wrap break-words">{row.detail}</div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="my-4 flex items-center gap-3">
      <div className="h-px flex-1 bg-border-seam" />
      <span className="text-xs text-subtle-foreground">
        {row.title}
        {row.detail ? ` — ${row.detail}` : ""}
      </span>
      <div className="h-px flex-1 bg-border-seam" />
    </div>
  );
}

function TurnRowView({
  row,
  token,
  activeThreadId,
  showTools,
  showThinking,
  subthreadTitles,
  onSelectThread,
  onSelectImage,
}: {
  row: ViewerTurnRow;
  token: string;
  activeThreadId: string;
  showTools: boolean;
  showThinking: boolean;
  subthreadTitles?: ReadonlyMap<string, string>;
  onSelectThread?: (threadId: string) => void;
  onSelectImage: (url: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedRows, setLoadedRows] = useState<ViewerTimelineRow[] | null>(
    row.children,
  );
  const [error, setError] = useState<string | null>(null);

  if (!showTools && !showThinking) return null;

  const duration = formatDuration(row.startedAt, row.completedAt);

  const handleToggle = async () => {
    const next = !expanded;
    setExpanded(next);
    if (!next || loadedRows !== null || loading) return;

    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        thread: activeThreadId,
        turnId: row.turnId,
        sourceSeqStart: String(row.sourceSeqStart),
        sourceSeqEnd: String(row.sourceSeqEnd),
      });
      const res = await fetch(
        `/s/${encodeURIComponent(token)}/api/turn-summary?${params.toString()}`,
      );
      if (!res.ok) {
        throw new Error(`Failed to load turn details (${res.status})`);
      }
      const data = (await res.json()) as SharedTurnSummaryPayload;
      setLoadedRows(data.rows);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  const count = row.summaryCount || loadedRows?.length || 0;
  const label =
    count === 1 ? "1 step" : count > 1 ? `${count} steps` : "Activity";

  return (
    <div className="my-1.5 text-[13px]">
      <button
        type="button"
        onClick={() => void handleToggle()}
        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-state-hover"
      >
        <ChevronRight
          className={`size-3 shrink-0 text-subtle-foreground transition-transform ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <Layers className="size-3.5 shrink-0 text-subtle-foreground" />
        <span className="text-readback-foreground">{label}</span>
        {duration ? (
          <span className="font-mono text-[11px] text-subtle-foreground">
            · {duration}
          </span>
        ) : null}
        {loading ? (
          <Loader2 className="ml-auto size-3.5 animate-spin text-subtle-foreground" />
        ) : null}
      </button>

      {expanded ? (
        <div className="mt-1 ml-5 border-l border-border-seam pl-3">
          {error ? (
            <p className="py-1 text-xs text-destructive-text">{error}</p>
          ) : loadedRows === null ? (
            <p className="py-1 text-xs text-subtle-foreground">Loading…</p>
          ) : loadedRows.length === 0 ? (
            <p className="py-1 text-xs text-subtle-foreground">
              No visible steps
            </p>
          ) : (
            loadedRows.map((child) => (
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
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

export function TimelineRowView({
  row,
  token,
  activeThreadId,
  showTools,
  showThinking,
  subthreadTitles,
  workflows,
  onSelectThread,
  onSelectImage,
}: {
  row: ViewerTimelineRow;
  token: string;
  activeThreadId: string;
  showTools: boolean;
  showThinking: boolean;
  subthreadTitles?: ReadonlyMap<string, string>;
  workflows?: Readonly<Record<string, PublicWorkflowRun>>;
  onSelectThread?: (threadId: string) => void;
  onSelectImage: (url: string) => void;
}) {
  if (row.kind === "conversation") {
    return (
      <ConversationRowView
        row={row}
        subthreadTitles={subthreadTitles}
        workflows={workflows}
        onSelectThread={onSelectThread}
        onSelectImage={onSelectImage}
      />
    );
  }
  if (row.kind === "system") {
    return <SystemRowView row={row} showThinking={showThinking} />;
  }
  if (row.kind === "turn") {
    return (
      <TurnRowView
        row={row}
        token={token}
        activeThreadId={activeThreadId}
        showTools={showTools}
        showThinking={showThinking}
        subthreadTitles={subthreadTitles}
        onSelectThread={onSelectThread}
        onSelectImage={onSelectImage}
      />
    );
  }
  if (row.kind === "work") {
    if (!showTools) return null;
    return (
      <WorkRow
        row={row}
        token={token}
        activeThreadId={activeThreadId}
        showTools={showTools}
        showThinking={showThinking}
        subthreadTitles={subthreadTitles}
        onSelectThread={onSelectThread}
        onSelectImage={onSelectImage}
      />
    );
  }
  return null;
}
