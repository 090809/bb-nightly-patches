import type { BbLoopbackClient } from "./bb-client.js";
import { sanitizeThreadMeta, sanitizeTimelinePayload } from "./sanitize.js";
import type {
  PublicThreadMeta,
  ShareRecord,
  ViewerTimelineRow,
  ViewerWorkRow,
} from "./shared-types.js";
import { resolveShareSubtree } from "./subthreads.js";
import type { WorkflowsReader } from "./workflows-reader.js";

const MAX_EXPORT_PAGES = 100;

function formatTimestamp(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  } catch {
    return "";
  }
}

function safeFence(content: string, lang = ""): string {
  const matches = content.match(/`{3,}/g);
  const longest = matches
    ? Math.max(...matches.map((m) => m.length))
    : 2;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${content.replace(/\n$/, "")}\n${fence}`;
}

function escapeSummary(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n+/g, " ");
}

function formatWorkRowMarkdown(row: ViewerWorkRow): string {
  const parts: string[] = [];

  switch (row.workKind) {
    case "command": {
      const summary = row.description || row.command || "Command";
      const exitSuffix =
        row.exitCode !== undefined && row.exitCode !== null && row.exitCode !== 0
          ? ` (exit ${row.exitCode})`
          : "";
      const body: string[] = [];
      if (row.command) body.push(safeFence(`$ ${row.command}`, "bash"));
      if (row.output && row.output.trim() !== "") {
        body.push(safeFence(row.output, "text"));
      }
      if (body.length === 0) {
        parts.push(`- **Command:** \`${row.command ?? summary}\`${exitSuffix}`);
      } else {
        parts.push(
          `<details>\n<summary>Command: ${escapeSummary(summary)}${exitSuffix}</summary>\n\n${body.join("\n\n")}\n\n</details>`,
        );
      }
      break;
    }
    case "file-change": {
      const target = row.change?.path ?? row.path ?? "file";
      const stats = [
        row.change?.additions !== undefined ? `+${row.change.additions}` : "",
        row.change?.deletions !== undefined ? `-${row.change.deletions}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const label = stats ? `${target} (${stats})` : target;
      if (row.change?.diff) {
        parts.push(
          `<details>\n<summary>Edit: ${escapeSummary(label)}</summary>\n\n${safeFence(row.change.diff, "diff")}\n\n</details>`,
        );
      } else {
        parts.push(`- **Edit:** \`${label}\``);
      }
      break;
    }
    case "file-read":
      parts.push(`- **Read:** \`${row.path ?? "file"}\``);
      break;
    case "search":
      parts.push(
        `- **Search:** \`${row.query ?? ""}\`${row.path ? ` in \`${row.path}\`` : ""}`,
      );
      break;
    case "web-search":
      parts.push(
        `- **Web search:** ${(row.queries ?? []).map((q) => `\`${q}\``).join(", ") || "query"}`,
      );
      break;
    case "web-fetch":
      parts.push(`- **Fetch:** ${row.url ?? ""}`);
      break;
    case "plan-steps": {
      const lines = (row.steps ?? []).map((s) => {
        const mark = s.status === "completed" ? "x" : " ";
        return `- [${mark}] ${s.step}`;
      });
      parts.push(
        `${row.explanation ? `**Plan:** ${row.explanation}\n\n` : ""}${lines.join("\n")}`,
      );
      break;
    }
    case "question": {
      const blocks = (row.questions ?? []).map((q) => {
        const answerKey = q.id ?? q.question;
        const answer =
          row.answers && answerKey in row.answers
            ? row.answers[answerKey]
            : undefined;
        const answerText =
          answer === undefined
            ? ""
            : `\n  - **Answer:** ${typeof answer === "string" ? answer : JSON.stringify(answer)}`;
        return `- **Question:** ${q.question}${answerText}`;
      });
      parts.push(blocks.join("\n"));
      break;
    }
    case "delegation":
    case "workflow": {
      const title =
        row.workflowName ||
        row.description ||
        (row.subagentType ? `Subagent (${row.subagentType})` : row.workKind);
      const body: string[] = [];
      if (row.summary) body.push(row.summary);
      if (row.output && row.output.trim() !== "") {
        body.push(safeFence(row.output, "text"));
      }
      if (row.error) body.push(`> Error: ${row.error}`);
      if (row.childRows && row.childRows.length > 0) {
        body.push(renderRowsToMarkdown(row.childRows));
      }
      if (body.length === 0) {
        parts.push(`- **${escapeSummary(title)}**`);
      } else {
        parts.push(
          `<details>\n<summary>${escapeSummary(title)}</summary>\n\n${body.join("\n\n")}\n\n</details>`,
        );
      }
      break;
    }
    default: {
      const title =
        row.presentation?.title || row.toolName || row.title || row.workKind;
      const body: string[] = [];
      if (row.toolArgs && Object.keys(row.toolArgs).length > 0) {
        body.push(safeFence(JSON.stringify(row.toolArgs, null, 2), "json"));
      }
      if (row.output && row.output.trim() !== "") {
        body.push(safeFence(row.output, "text"));
      }
      if (row.error) body.push(`> Error: ${row.error}`);
      if (body.length === 0) {
        parts.push(`- **Tool:** ${title}`);
      } else {
        parts.push(
          `<details>\n<summary>Tool: ${escapeSummary(title)}</summary>\n\n${body.join("\n\n")}\n\n</details>`,
        );
      }
    }
  }

  return parts.join("\n\n");
}

function renderRowToMarkdown(row: ViewerTimelineRow): string | null {
  if (row.kind === "conversation") {
    const roleLabel = row.role === "user" ? "User" : "Assistant";
    const ts = formatTimestamp(row.createdAt || row.startedAt);
    const heading = ts ? `## ${roleLabel} · ${ts}` : `## ${roleLabel}`;
    const bodyParts: string[] = [];

    if (row.attachments) {
      const files = row.attachments.fileNames.map((f) => `\`${f.name}\``);
      if (files.length > 0) {
        bodyParts.push(`_Attachments: ${files.join(", ")}_`);
      }
      if (row.attachments.imageUrls.length > 0) {
        bodyParts.push(
          `_Attached images: ${row.attachments.imageUrls.length}_`,
        );
      }
    }

    if (row.text.trim() !== "") {
      bodyParts.push(row.text.trim());
    }

    return `${heading}\n\n${bodyParts.join("\n\n")}`;
  }

  if (row.kind === "system") {
    if (row.operationKind === "reasoning") {
      if (!row.detail || row.detail.trim() === "") {
        return `_${row.title || "Thought"}_`;
      }
      return `<details>\n<summary>${escapeSummary(row.title || "Thinking")}</summary>\n\n${row.detail.trim()}\n\n</details>`;
    }
    return `> _${row.title}${row.detail ? `: ${row.detail}` : ""}_`;
  }

  if (row.kind === "turn") {
    if (row.children && row.children.length > 0) {
      const inner = renderRowsToMarkdown(row.children);
      if (!inner) return null;
      const count = row.summaryCount || row.children.length;
      const label = count === 1 ? "1 step" : `${count} steps`;
      return `<details>\n<summary>Activity (${label})</summary>\n\n${inner}\n\n</details>`;
    }
    if (row.summaryCount > 0) {
      return `_Activity: ${row.summaryCount} step(s)_`;
    }
    return null;
  }

  if (row.kind === "work") {
    return formatWorkRowMarkdown(row);
  }

  return null;
}

export function renderRowsToMarkdown(rows: readonly ViewerTimelineRow[]): string {
  const chunks: string[] = [];
  for (const row of rows) {
    const rendered = renderRowToMarkdown(row);
    if (rendered !== null && rendered.trim() !== "") {
      chunks.push(rendered);
    }
  }
  return chunks.join("\n\n");
}

export function renderTranscriptMarkdown(
  thread: PublicThreadMeta,
  rows: readonly ViewerTimelineRow[],
  exportedAt = Date.now(),
): string {
  const cleanTitle = thread.title
    .replace(/@thread:[a-zA-Z0-9_-]+/g, "thread")
    .replace(/@project:[a-zA-Z0-9_-]+/g, "project")
    .trim();

  const metaLines: string[] = [
    `- **Exported:** ${formatTimestamp(exportedAt)}`,
    `- **Status:** ${thread.status}`,
  ];
  if (thread.model) {
    metaLines.push(`- **Model:** \`${thread.model}\``);
  }

  const body = renderRowsToMarkdown(rows);
  return `# ${cleanTitle || "Shared Thread"}\n\n${metaLines.join("\n")}\n\n---\n\n${body}\n`;
}

export function buildExportFilename(title: string): {
  ascii: string;
  utf8: string;
} {
  const cleaned = title
    .replace(/[/\\?%*:|"<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const utf8Base = cleaned || "bb-thread";
  const asciiBase =
    utf8Base
      .replace(/[^\x20-\x7E]/g, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "bb-thread";
  return {
    ascii: `${asciiBase}.md`,
    utf8: `${utf8Base}.md`,
  };
}

async function collectThreadRows(
  bbClient: BbLoopbackClient,
  share: ShareRecord,
  targetThreadId: string,
): Promise<ViewerTimelineRow[]> {
  const collected: ViewerTimelineRow[] = [];
  const seenIds = new Set<string>();

  let cursor: { anchorSeq: number; anchorId: string } | null = null;
  for (let page = 0; page < MAX_EXPORT_PAGES; page++) {
    const rawTimeline = await bbClient.getTimeline(targetThreadId, {
      includeNestedRows: share.showTools || share.showThinking,
      ...(cursor !== null
        ? {
            beforeAnchorSeq: cursor.anchorSeq,
            beforeAnchorId: cursor.anchorId,
          }
        : {}),
    });
    if (rawTimeline === null) break;

    const { payload } = sanitizeTimelinePayload(rawTimeline, share, targetThreadId);
    const fresh = payload.rows.filter((r) => !seenIds.has(r.id));
    for (const r of fresh) seenIds.add(r.id);
    collected.unshift(...fresh);

    if (
      payload.olderCursor === null ||
      (cursor !== null &&
        payload.olderCursor.anchorSeq === cursor.anchorSeq &&
        payload.olderCursor.anchorId === cursor.anchorId)
    ) {
      break;
    }
    cursor = payload.olderCursor;
  }

  return collected;
}

export async function exportFullThreadMarkdown(
  bbClient: BbLoopbackClient,
  share: ShareRecord,
  targetThreadId = share.threadId,
  workflowsReader?: WorkflowsReader,
): Promise<{ markdown: string; filename: { ascii: string; utf8: string } } | null> {
  const threadResult = await bbClient.getThread(targetThreadId);
  if (threadResult === null) return null;

  const thread = sanitizeThreadMeta(threadResult.raw, share);
  const collected = await collectThreadRows(bbClient, share, targetThreadId);
  let markdown = renderTranscriptMarkdown(thread, collected);

  if (targetThreadId === share.threadId && share.includeSubthreads) {
    const subtree = await resolveShareSubtree(bbClient, share, workflowsReader);
    const childNodes = (subtree?.nodes ?? []).filter(
      (node) => node.id !== share.threadId,
    );
    if (childNodes.length > 0) {
      const childSections: string[] = [];
      for (const child of childNodes) {
        const childRows = await collectThreadRows(bbClient, share, child.id);
        const childBody = renderRowsToMarkdown(childRows);
        childSections.push(
          `## Sub-thread: ${child.title}\n\n- **Status:** ${child.status}${child.model ? `\n- **Model:** \`${child.model}\`` : ""}\n\n${childBody || "_No messages._"}`,
        );
      }
      markdown = `${markdown.trimEnd()}\n\n---\n\n# Sub-threads (${childNodes.length})\n\n${childSections.join("\n\n---\n\n")}\n`;
    }
  }

  return {
    markdown,
    filename: buildExportFilename(thread.title),
  };
}
