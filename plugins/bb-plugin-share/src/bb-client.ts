export interface BbLoopbackThreadResponse {
  raw: Record<string, unknown>;
  projectId: string | null;
}

export interface BbAttachmentBinary {
  buffer: Buffer;
  contentType: string;
}

export interface BbSendMessageResult {
  delivery: "sent" | "queued";
  messageSequence: number | null;
}

export class BbLoopbackHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BbLoopbackHttpError";
  }
}

const ALLOWED_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

function encodePathSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export class BbLoopbackClient {
  constructor(private readonly getBaseUrl: () => string) {}

  private baseUrl(): string {
    return this.getBaseUrl().replace(/\/+$/, "");
  }

  async getThread(threadId: string): Promise<BbLoopbackThreadResponse | null> {
    const url = `${this.baseUrl()}/api/v1/threads/${encodeURIComponent(threadId)}`;
    const response = await fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`BB getThread failed with ${response.status}`);
    }
    const raw = (await response.json()) as Record<string, unknown>;
    const projectId =
      typeof raw.projectId === "string" && raw.projectId.length > 0
        ? raw.projectId
        : null;
    return { raw, projectId };
  }

  async getDescendantThreadIds(rootThreadId: string): Promise<string[]> {
    const url = `${this.baseUrl()}/api/v1/threads/descendants`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadIds: [rootThreadId],
        includeArchived: true,
        includeHidden: true,
      }),
    });
    if (!response.ok) {
      return [];
    }
    const parsed = (await response.json()) as {
      threads?: Array<{ threadId?: string; descendantIds?: unknown }>;
    };
    const entry = parsed.threads?.find((t) => t.threadId === rootThreadId);
    if (!entry || !Array.isArray(entry.descendantIds)) return [];
    return entry.descendantIds.filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
  }

  async getTimeline(
    threadId: string,
    opts?: {
      beforeAnchorSeq?: number;
      beforeAnchorId?: string;
      segmentLimit?: number;
      includeNestedRows?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const params = new URLSearchParams();
    params.set("deferContent", "false");
    params.set("includeNestedRows", opts?.includeNestedRows ? "true" : "false");
    if (opts?.segmentLimit !== undefined) {
      params.set("segmentLimit", String(opts.segmentLimit));
    }
    if (
      opts?.beforeAnchorSeq !== undefined &&
      opts?.beforeAnchorId !== undefined
    ) {
      params.set("beforeAnchorSeq", String(opts.beforeAnchorSeq));
      params.set("beforeAnchorId", opts.beforeAnchorId);
    }

    const url = `${this.baseUrl()}/api/v1/threads/${encodeURIComponent(threadId)}/timeline?${params.toString()}`;
    const response = await fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`BB getTimeline failed with ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async getTurnSummaryDetails(
    threadId: string,
    query: {
      turnId: string;
      sourceSeqStart: number;
      sourceSeqEnd: number;
      beforeCursor?: string;
    },
  ): Promise<Record<string, unknown> | null> {
    const params = new URLSearchParams();
    params.set("turnId", query.turnId);
    params.set("sourceSeqStart", String(query.sourceSeqStart));
    params.set("sourceSeqEnd", String(query.sourceSeqEnd));
    params.set("deferContent", "false");
    if (query.beforeCursor) {
      params.set("beforeCursor", query.beforeCursor);
    }

    const url = `${this.baseUrl()}/api/v1/threads/${encodeURIComponent(threadId)}/timeline/turn-summary-details?${params.toString()}`;
    const response = await fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`BB getTurnSummaryDetails failed with ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async fetchAllowedAttachment(
    threadId: string,
    projectId: string | null,
    attachmentPath: string,
  ): Promise<BbAttachmentBinary | null> {
    const candidateUrls: string[] = [];
    const normalized = attachmentPath.replace(/\\/g, "/");
    const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);

    if (!isAbsolute && projectId !== null) {
      candidateUrls.push(
        `${this.baseUrl()}/api/v1/projects/${encodeURIComponent(projectId)}/attachments/content?path=${encodeURIComponent(attachmentPath)}`,
      );
    }
    if (isAbsolute) {
      const stripped = normalized.replace(/^\/+/, "");
      candidateUrls.push(
        `${this.baseUrl()}/api/v1/threads/${encodeURIComponent(threadId)}/host-files/${encodePathSegments(stripped)}`,
      );
    }

    for (const url of candidateUrls) {
      const response = await fetch(url);
      if (!response.ok) continue;
      const rawType = (response.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (!ALLOWED_IMAGE_MIME.has(rawType)) {
        return null;
      }
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > 20 * 1024 * 1024) {
        return null;
      }
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: rawType,
      };
    }

    return null;
  }

  async sendThreadMessage(
    threadId: string,
    text: string,
  ): Promise<BbSendMessageResult> {
    const url = `${this.baseUrl()}/api/v1/threads/${encodeURIComponent(threadId)}/send`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: [{ type: "text", text }],
        mode: "queue-if-active",
        originPluginId: "share",
      }),
    });

    const rawText = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(rawText) as unknown;
      if (candidate !== null && typeof candidate === "object") {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {}

    if (!response.ok) {
      let message = `BB sendThreadMessage failed with ${response.status}`;
      if (parsed !== null) {
        if (typeof parsed.message === "string" && parsed.message.trim() !== "") {
          message = parsed.message;
        } else if (
          typeof parsed.error === "string" &&
          parsed.error.trim() !== ""
        ) {
          message = parsed.error;
        } else if (
          parsed.error !== null &&
          typeof parsed.error === "object" &&
          typeof (parsed.error as Record<string, unknown>).message === "string"
        ) {
          message = String((parsed.error as Record<string, unknown>).message);
        }
      }
      throw new BbLoopbackHttpError(response.status, message);
    }

    const delivery = parsed?.delivery === "queued" ? "queued" : "sent";
    const messageSequence =
      typeof parsed?.messageSequence === "number" ? parsed.messageSequence : null;
    return { delivery, messageSequence };
  }
}
