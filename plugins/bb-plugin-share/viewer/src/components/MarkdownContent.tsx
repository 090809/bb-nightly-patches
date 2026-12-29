import { useCallback, useMemo, useRef } from "react";
import type { PublicWorkflowRun } from "../../../src/shared-types";
import { renderMarkdownSegments } from "../markdown";
import { WorkflowPreviewCard } from "./WorkflowPreviewCard";

function InlineVisFrame({ html }: { html: string }) {
  const srcDoc = useMemo(() => {
    const isDark = document.documentElement.classList.contains("dark");
    const themeScript = `<style>:root{color-scheme:${isDark ? "dark" : "light"};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}</style>`;
    if (/<head[^>]*>/i.test(html)) {
      return html.replace(/<head[^>]*>/i, (m) => `${m}${themeScript}`);
    }
    return `<!doctype html><html><head><meta charset="utf-8">${themeScript}</head><body>${html}</body></html>`;
  }, [html]);

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-border-seam bg-card">
      <iframe
        title="Inline visualization"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="h-[360px] w-full border-0 bg-transparent"
      />
    </div>
  );
}

export function MarkdownContent({
  text,
  subthreadTitles,
  workflows,
  onSelectThread,
}: {
  text: string;
  subthreadTitles?: ReadonlyMap<string, string>;
  workflows?: Readonly<Record<string, PublicWorkflowRun>>;
  onSelectThread?: (threadId: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const segments = useMemo(
    () => renderMarkdownSegments(text, subthreadTitles),
    [text, subthreadTitles],
  );

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

      const threadBtn = target.closest<HTMLButtonElement>("[data-thread-id]");
      if (threadBtn && onSelectThread) {
        const threadId = threadBtn.getAttribute("data-thread-id");
        if (threadId) {
          onSelectThread(threadId);
          return;
        }
      }

      const button = target.closest<HTMLButtonElement>("[data-copy-code]");
      if (!button) return;
      const encoded = button.getAttribute("data-copy-code");
      if (!encoded) return;
      try {
        const code = decodeURIComponent(encoded);
        void navigator.clipboard.writeText(code).then(() => {
          const original = button.textContent;
          button.textContent = "Copied";
          setTimeout(() => {
            button.textContent = original ?? "Copy";
          }, 1400);
        });
      } catch {}
    },
    [onSelectThread],
  );

  return (
    <div ref={containerRef} onClick={handleClick} className="bb-prose">
      {segments.map((seg, index) =>
        seg.kind === "inline-vis" ? (
          <InlineVisFrame key={index} html={seg.content} />
        ) : seg.kind === "workflow-preview" ? (
          <WorkflowPreviewCard
            key={index}
            runId={seg.runId}
            run={workflows?.[seg.runId]}
            onSelectThread={onSelectThread}
          />
        ) : (
          <div key={index} dangerouslySetInnerHTML={{ __html: seg.content }} />
        ),
      )}
    </div>
  );
}
