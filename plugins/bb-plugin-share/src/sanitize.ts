import type {
  PublicSharePolicy,
  PublicThreadMeta,
  ShareRecord,
  ViewerActiveThinking,
  ViewerAttachmentSummary,
  ViewerConversationRow,
  ViewerFileChange,
  ViewerSystemRow,
  ViewerTimelinePayload,
  ViewerTimelineRow,
  ViewerTurnRow,
  ViewerWorkRow,
} from "./shared-types.js";

const HOME_PATH_POSIX = /\/(?:Users|home)\/[^/\s"'`<>|]+/g;
const HOME_PATH_WIN = /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/g;
const FILE_URL_LINK = /\[([^\]]+)\]\(file:\/\/[^)]+\)/g;
const RAW_FILE_URL = /file:\/\/\/[^\s)"'<>]+/g;

export function maskLocalPathsInString(value: string, mask: boolean): string {
  if (!mask) return value;
  return value
    .replace(FILE_URL_LINK, (_, label: string) => `\`${label}\``)
    .replace(RAW_FILE_URL, (matched) => {
      const cleaned = decodeSafeUri(matched.replace(/^file:\/\//, ""));
      return maskRawPath(cleaned);
    })
    .replace(HOME_PATH_POSIX, "~")
    .replace(HOME_PATH_WIN, "~");
}

function decodeSafeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function maskRawPath(value: string): string {
  return value.replace(HOME_PATH_POSIX, "~").replace(HOME_PATH_WIN, "~");
}

function maskOptionalString(
  value: unknown,
  mask: boolean,
): string | null {
  if (typeof value !== "string") return null;
  return maskLocalPathsInString(value, mask);
}

function maskUnknownDeep(value: unknown, mask: boolean): unknown {
  if (!mask) return value;
  if (typeof value === "string") return maskLocalPathsInString(value, true);
  if (Array.isArray(value)) return value.map((item) => maskUnknownDeep(item, true));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskUnknownDeep(v, true);
    }
    return out;
  }
  return value;
}

export function toPublicSharePolicy(
  record: ShareRecord,
  effectiveAllowWrite = false,
): PublicSharePolicy {
  return {
    token: record.token,
    showTools: record.showTools,
    showThinking: record.showThinking,
    maskLocalPaths: record.maskLocalPaths,
    showAttachments: record.showAttachments,
    includeSubthreads: record.includeSubthreads,
    allowWrite: effectiveAllowWrite && record.allowWrite,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

export function sanitizeThreadMeta(
  rawThread: Record<string, unknown>,
  share: ShareRecord,
): PublicThreadMeta {
  const id = typeof rawThread.id === "string" ? rawThread.id : share.threadId;
  const isRoot = id === share.threadId;
  const rawTitle =
    (isRoot ? share.titleOverride : null) ??
    (typeof rawThread.title === "string" && rawThread.title.trim() !== ""
      ? rawThread.title
      : typeof rawThread.titleFallback === "string" &&
          rawThread.titleFallback.trim() !== ""
        ? rawThread.titleFallback
        : "Untitled thread");

  let runtimeStatus: string | null = null;
  if (typeof rawThread.runtimeStatus === "string") {
    runtimeStatus = rawThread.runtimeStatus;
  } else if (
    rawThread.runtime !== null &&
    typeof rawThread.runtime === "object"
  ) {
    const rt = rawThread.runtime as Record<string, unknown>;
    if (typeof rt.displayStatus === "string") {
      runtimeStatus = rt.displayStatus;
    } else if (typeof rt.status === "string") {
      runtimeStatus = rt.status;
    }
  }

  return {
    id,
    parentThreadId:
      !isRoot && typeof rawThread.parentThreadId === "string"
        ? rawThread.parentThreadId
        : null,
    title: maskLocalPathsInString(rawTitle, share.maskLocalPaths),
    status: typeof rawThread.status === "string" ? rawThread.status : "idle",
    runtimeStatus,
    model: typeof rawThread.model === "string" ? rawThread.model : null,
    providerId:
      typeof rawThread.providerId === "string" ? rawThread.providerId : null,
    createdAt:
      typeof rawThread.createdAt === "number" ? rawThread.createdAt : Date.now(),
    updatedAt:
      typeof rawThread.updatedAt === "number" ? rawThread.updatedAt : Date.now(),
  };
}

function sanitizeAttachments(
  raw: unknown,
  share: ShareRecord,
  allowedLocalPaths: Set<string>,
  targetThreadId: string,
): ViewerAttachmentSummary | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const imageUrls: string[] = [];
  const threadQuery =
    targetThreadId !== share.threadId
      ? `&thread=${encodeURIComponent(targetThreadId)}`
      : "";

  if (share.showAttachments) {
    if (Array.isArray(obj.imageUrls)) {
      for (const url of obj.imageUrls) {
        if (typeof url === "string" && /^https?:\/\//i.test(url)) {
          imageUrls.push(url);
        }
      }
    }
    if (Array.isArray(obj.localImagePaths)) {
      for (const localPath of obj.localImagePaths) {
        if (typeof localPath === "string" && localPath.length > 0) {
          allowedLocalPaths.add(localPath);
          imageUrls.push(
            `/s/${encodeURIComponent(share.token)}/api/attachment?path=${encodeURIComponent(localPath)}${threadQuery}`,
          );
        }
      }
    }
  }

  const fileNames: Array<{ name: string; sizeBytes: number | null }> = [];
  if (Array.isArray(obj.localFileDetails)) {
    for (const detail of obj.localFileDetails) {
      if (detail !== null && typeof detail === "object") {
        const d = detail as Record<string, unknown>;
        if (typeof d.name === "string" && d.name.length > 0) {
          fileNames.push({
            name: d.name,
            sizeBytes: typeof d.sizeBytes === "number" ? d.sizeBytes : null,
          });
        }
      }
    }
  }

  if (imageUrls.length === 0 && fileNames.length === 0) return null;
  return { imageUrls, fileNames };
}

function sanitizeFileChange(
  raw: unknown,
  mask: boolean,
): ViewerFileChange | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawPath =
    typeof obj.path === "string"
      ? obj.path
      : typeof obj.newPath === "string"
        ? obj.newPath
        : typeof obj.filePath === "string"
          ? obj.filePath
          : "file";
  const diff =
    typeof obj.diff === "string"
      ? maskLocalPathsInString(obj.diff, mask)
      : typeof obj.patch === "string"
        ? maskLocalPathsInString(obj.patch, mask)
        : null;
  return {
    path: maskLocalPathsInString(rawPath, mask),
    kind: typeof obj.kind === "string" ? obj.kind : "modify",
    diff,
    additions: typeof obj.additions === "number" ? obj.additions : undefined,
    deletions: typeof obj.deletions === "number" ? obj.deletions : undefined,
  };
}

function sanitizePresentation(
  raw: unknown,
  mask: boolean,
): ViewerWorkRow["presentation"] | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const title =
    typeof obj.title === "string"
      ? maskLocalPathsInString(obj.title, mask)
      : undefined;
  const subtitle = maskOptionalString(obj.subtitle, mask);
  const badge = maskOptionalString(obj.badge, mask);
  const detail = maskOptionalString(obj.detail, mask);
  if (!title && !subtitle && !badge && !detail) return undefined;
  return { title, subtitle, badge, detail };
}

export function sanitizeTimelineRows(
  rawRows: readonly unknown[],
  share: ShareRecord,
  allowedLocalPaths: Set<string>,
  targetThreadId = share.threadId,
): ViewerTimelineRow[] {
  const result: ViewerTimelineRow[] = [];

  for (const item of rawRows) {
    const sanitized = sanitizeSingleRow(
      item,
      share,
      allowedLocalPaths,
      targetThreadId,
    );
    if (sanitized !== null) {
      result.push(sanitized);
    }
  }

  return result;
}

function sanitizeSingleRow(
  item: unknown,
  share: ShareRecord,
  allowedLocalPaths: Set<string>,
  targetThreadId: string,
): ViewerTimelineRow | null {
  if (item === null || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  const kind = row.kind;
  const mask = share.maskLocalPaths;

  const base = {
    id:
      typeof row.id === "string"
        ? maskLocalPathsInString(row.id, mask)
        : "",
    turnId: typeof row.turnId === "string" ? row.turnId : null,
    sourceSeqStart:
      typeof row.sourceSeqStart === "number" ? row.sourceSeqStart : 0,
    sourceSeqEnd: typeof row.sourceSeqEnd === "number" ? row.sourceSeqEnd : 0,
    startedAt: typeof row.startedAt === "number" ? row.startedAt : 0,
    createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
  };

  if (kind === "conversation") {
    const role = row.role === "user" ? "user" : "assistant";
    const text =
      typeof row.text === "string" ? maskLocalPathsInString(row.text, mask) : "";
    const out: ViewerConversationRow = {
      ...base,
      kind: "conversation",
      role,
      messageSeq: typeof row.messageSeq === "number" ? row.messageSeq : 0,
      text,
      attachments: sanitizeAttachments(
        row.attachments,
        share,
        allowedLocalPaths,
        targetThreadId,
      ),
      ...(typeof row.systemMessageKind === "string"
        ? { systemMessageKind: row.systemMessageKind }
        : {}),
    };
    return out;
  }

  if (kind === "system") {
    const systemKind =
      typeof row.systemKind === "string" ? row.systemKind : "operation";
    const operationKind =
      typeof row.operationKind === "string" ? row.operationKind : undefined;

    if (operationKind === "reasoning" && !share.showThinking) {
      return null;
    }

    const out: ViewerSystemRow = {
      ...base,
      kind: "system",
      systemKind,
      ...(operationKind !== undefined ? { operationKind } : {}),
      title:
        typeof row.title === "string"
          ? maskLocalPathsInString(row.title, mask)
          : systemKind,
      detail: maskOptionalString(row.detail, mask),
      status: typeof row.status === "string" ? row.status : "completed",
      completedAt: typeof row.completedAt === "number" ? row.completedAt : null,
    };
    return out;
  }

  if (kind === "turn") {
    if (!share.showTools && !share.showThinking) {
      return null;
    }
    const children = Array.isArray(row.children)
      ? sanitizeTimelineRows(
          row.children,
          share,
          allowedLocalPaths,
          targetThreadId,
        )
      : null;

    if (children !== null && children.length === 0) {
      return null;
    }

    const out: ViewerTurnRow = {
      ...base,
      kind: "turn",
      turnId: typeof row.turnId === "string" ? row.turnId : base.id,
      status: typeof row.status === "string" ? row.status : "completed",
      summaryCount: typeof row.summaryCount === "number" ? row.summaryCount : 0,
      completedAt: typeof row.completedAt === "number" ? row.completedAt : null,
      children,
    };
    return out;
  }

  if (kind === "work") {
    if (!share.showTools) {
      return null;
    }
    const workKind =
      typeof row.workKind === "string" ? row.workKind : "tool";

    const out: ViewerWorkRow = {
      ...base,
      kind: "work",
      workKind,
      status: typeof row.status === "string" ? row.status : "completed",
      completedAt: typeof row.completedAt === "number" ? row.completedAt : null,
      ...(typeof row.title === "string"
        ? { title: maskLocalPathsInString(row.title, mask) }
        : {}),
      ...(typeof row.command === "string"
        ? { command: maskLocalPathsInString(row.command, mask) }
        : {}),
      ...(row.description !== undefined
        ? { description: maskOptionalString(row.description, mask) }
        : {}),
      ...(row.cwd !== undefined ? { cwd: maskOptionalString(row.cwd, mask) } : {}),
      ...(typeof row.output === "string"
        ? { output: maskLocalPathsInString(row.output, mask) }
        : {}),
      ...(row.exitCode !== undefined
        ? { exitCode: typeof row.exitCode === "number" ? row.exitCode : null }
        : {}),
      ...(typeof row.toolName === "string" ? { toolName: row.toolName } : {}),
      ...(row.toolArgs !== undefined && row.toolArgs !== null && typeof row.toolArgs === "object"
        ? {
            toolArgs: maskUnknownDeep(
              row.toolArgs,
              mask,
            ) as Record<string, unknown>,
          }
        : {}),
      ...(row.path !== undefined ? { path: maskOptionalString(row.path, mask) } : {}),
      ...(row.query !== undefined
        ? { query: maskOptionalString(row.query, mask) }
        : {}),
      ...(Array.isArray(row.queries)
        ? {
            queries: row.queries
              .filter((q): q is string => typeof q === "string")
              .map((q) => maskLocalPathsInString(q, mask)),
          }
        : {}),
      ...(row.url !== undefined ? { url: maskOptionalString(row.url, mask) } : {}),
      ...(row.prompt !== undefined
        ? { prompt: maskOptionalString(row.prompt, mask) }
        : {}),
      ...(row.change !== undefined
        ? { change: sanitizeFileChange(row.change, mask) }
        : {}),
      ...(row.stdout !== undefined
        ? { stdout: maskOptionalString(row.stdout, mask) }
        : {}),
      ...(row.stderr !== undefined
        ? { stderr: maskOptionalString(row.stderr, mask) }
        : {}),
      ...(Array.isArray(row.steps)
        ? {
            steps: row.steps
              .filter(
                (s): s is Record<string, unknown> =>
                  s !== null && typeof s === "object",
              )
              .map((s) => ({
                step:
                  typeof s.step === "string"
                    ? maskLocalPathsInString(s.step, mask)
                    : "",
                status: typeof s.status === "string" ? s.status : "pending",
              })),
          }
        : {}),
      ...(row.explanation !== undefined
        ? { explanation: maskOptionalString(row.explanation, mask) }
        : {}),
      ...(Array.isArray(row.questions)
        ? {
            questions: row.questions
              .filter(
                (q): q is Record<string, unknown> =>
                  q !== null && typeof q === "object",
              )
              .map((q) => ({
                id: typeof q.id === "string" ? q.id : undefined,
                header: typeof q.header === "string" ? q.header : undefined,
                question:
                  typeof q.question === "string"
                    ? maskLocalPathsInString(q.question, mask)
                    : "",
                options: Array.isArray(q.options)
                  ? q.options
                      .filter(
                        (o): o is Record<string, unknown> =>
                          o !== null && typeof o === "object",
                      )
                      .map((o) => ({
                        label: typeof o.label === "string" ? o.label : "",
                        description:
                          typeof o.description === "string"
                            ? maskLocalPathsInString(o.description, mask)
                            : undefined,
                      }))
                  : undefined,
              })),
          }
        : {}),
      ...(row.answers !== undefined && row.answers !== null && typeof row.answers === "object"
        ? {
            answers: maskUnknownDeep(
              row.answers,
              mask,
            ) as Record<string, unknown>,
          }
        : {}),
      ...(row.subagentType !== undefined
        ? { subagentType: maskOptionalString(row.subagentType, mask) }
        : {}),
      ...(typeof row.childRef === "string" && row.childRef.length > 0
        ? { childRef: row.childRef }
        : {}),
      ...(Array.isArray(row.childRows)
        ? {
            childRows: sanitizeTimelineRows(
              row.childRows,
              share,
              allowedLocalPaths,
              targetThreadId,
            ),
          }
        : {}),
      ...(row.workflowName !== undefined
        ? { workflowName: maskOptionalString(row.workflowName, mask) }
        : {}),
      ...(row.summary !== undefined
        ? { summary: maskOptionalString(row.summary, mask) }
        : {}),
      ...(row.error !== undefined
        ? { error: maskOptionalString(row.error, mask) }
        : {}),
    };

    const presentation = sanitizePresentation(row.presentation, mask);
    if (presentation !== undefined) {
      out.presentation = presentation;
    }

    return out;
  }

  return null;
}

export function sanitizeTimelinePayload(
  rawTimeline: Record<string, unknown>,
  share: ShareRecord,
  targetThreadId = share.threadId,
): { payload: ViewerTimelinePayload; allowedLocalPaths: Set<string> } {
  const allowedLocalPaths = new Set<string>();
  const rawRows = Array.isArray(rawTimeline.rows) ? rawTimeline.rows : [];
  const rows = sanitizeTimelineRows(
    rawRows,
    share,
    allowedLocalPaths,
    targetThreadId,
  );

  let olderCursor: ViewerTimelinePayload["olderCursor"] = null;
  const page = rawTimeline.timelinePage;
  if (page !== null && typeof page === "object") {
    const cursor = (page as Record<string, unknown>).olderCursor;
    if (cursor !== null && typeof cursor === "object") {
      const c = cursor as Record<string, unknown>;
      if (typeof c.anchorSeq === "number" && typeof c.anchorId === "string") {
        olderCursor = { anchorSeq: c.anchorSeq, anchorId: c.anchorId };
      }
    }
  }

  let activeThinking: ViewerActiveThinking | null = null;
  const rawThinking = rawTimeline.activeThinking;
  if (rawThinking !== null && typeof rawThinking === "object") {
    const t = rawThinking as Record<string, unknown>;
    const text =
      share.showThinking && typeof t.text === "string"
        ? maskLocalPathsInString(t.text, share.maskLocalPaths)
        : null;
    const startedAt = typeof t.startedAt === "number" ? t.startedAt : null;
    activeThinking = { text, startedAt };
  }

  return {
    payload: {
      tag: typeof rawTimeline.tag === "string" ? rawTimeline.tag : "",
      maxSeq: typeof rawTimeline.maxSeq === "number" ? rawTimeline.maxSeq : 0,
      rows,
      olderCursor,
      activeThinking,
    },
    allowedLocalPaths,
  };
}
