import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked, type Tokens } from "marked";

export type MarkdownSegment =
  | { kind: "html"; content: string }
  | { kind: "inline-vis"; content: string }
  | { kind: "workflow-preview"; runId: string };

const SPECIAL_BLOCK_PATTERN =
  /^```inline-vis[ \t]*\n([\s\S]*?)^```[ \t]*$|^[ \t]*::workflow-preview\{run="([a-zA-Z0-9_-]+)"\}[ \t]*$/gm;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function createMarkedInstance(): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: true,
  });

  instance.use({
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const cleanLang = (lang ?? "").trim().split(/\s+/)[0] ?? "";
        let highlighted: string;
        if (cleanLang && hljs.getLanguage(cleanLang)) {
          highlighted = hljs.highlight(text, { language: cleanLang }).value;
        } else {
          highlighted = escapeHtml(text);
        }
        const label = cleanLang || "text";
        const encoded = encodeURIComponent(text);
        return `<div class="bb-code-block"><div class="bb-code-header"><span>${escapeHtml(label)}</span><button type="button" class="bb-code-copy" data-copy-code="${escapeHtml(encoded)}">Copy</button></div><pre><code class="hljs">${highlighted}</code></pre></div>`;
      },
      link({ href, title, tokens }: Tokens.Link): string {
        const body = this.parser.parseInline(tokens);
        if (!href || !/^(https?:\/\/|mailto:|#)/i.test(href)) {
          return `<span>${body}</span>`;
        }
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${body}</a>`;
      },
    },
  });

  return instance;
}

const markedInstance = createMarkedInstance();

export function renderMarkdownSegments(
  raw: string,
  subthreadTitles?: ReadonlyMap<string, string>,
): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  let cursor = 0;

  SPECIAL_BLOCK_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SPECIAL_BLOCK_PATTERN.exec(raw)) !== null) {
    if (match.index > cursor) {
      const chunk = raw.slice(cursor, match.index);
      if (chunk.trim() !== "") {
        segments.push({
          kind: "html",
          content: renderSafeHtml(chunk, subthreadTitles),
        });
      }
    }
    if (match[1] !== undefined) {
      segments.push({ kind: "inline-vis", content: match[1] });
    } else if (match[2] !== undefined) {
      segments.push({ kind: "workflow-preview", runId: match[2] });
    }
    cursor = match.index + match[0].length;
  }

  if (cursor < raw.length) {
    const tail = raw.slice(cursor);
    if (tail.trim() !== "") {
      segments.push({
        kind: "html",
        content: renderSafeHtml(tail, subthreadTitles),
      });
    }
  }

  return segments;
}

const THREAD_MENTION_PATTERN = /@thread:([a-zA-Z0-9_-]+)(?:#msg=\d+)?/g;

function renderSafeHtml(
  markdown: string,
  subthreadTitles?: ReadonlyMap<string, string>,
): string {
  const preprocessed =
    subthreadTitles && subthreadTitles.size > 0
      ? markdown.replace(THREAD_MENTION_PATTERN, (full, id: string) => {
          const title = subthreadTitles.get(id);
          if (!title) return full;
          return `<button type="button" class="inline-flex cursor-pointer items-center gap-1 rounded border border-border-seam bg-surface-recessed px-1.5 py-0.5 text-xs font-medium text-timeline-accent hover:bg-state-hover" data-thread-id="${escapeHtml(id)}">${escapeHtml(title)}</button>`;
        })
      : markdown;

  const html = markedInstance.parse(preprocessed, { async: false });
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target", "rel", "data-copy-code", "data-thread-id"],
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form"],
  });
}
