import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { BbLoopbackHttpError, type BbLoopbackClient } from "./bb-client.js";
import { exportFullThreadMarkdown } from "./export-markdown.js";
import type { LiveBridgeLogger, LiveThreadBridge } from "./live-bridge.js";
import {
  sanitizeThreadMeta,
  sanitizeTimelinePayload,
  sanitizeTimelineRows,
  toPublicSharePolicy,
} from "./sanitize.js";
import type {
  SharedThreadPayload,
  SharedTurnSummaryPayload,
} from "./shared-types.js";
import type { ShareStore } from "./store.js";
import { isThreadAllowedForShare, resolveShareSubtree } from "./subthreads.js";
import type { WorkflowsReader } from "./workflows-reader.js";
import {
  validateMessageText,
  type WriteAuthManager,
} from "./write-auth.js";

const CONTENT_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const ASSET_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-src blob: data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

export function resolveViewerDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../viewer-dist"),
    path.resolve(here, "../../viewer-dist"),
    path.resolve(here, "viewer-dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setSecurityHeaders(res: ServerResponse, cacheControl = "no-store"): void {
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("Content-Security-Policy", CSP_HEADER);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setSecurityHeaders(res, "no-store");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  setSecurityHeaders(res, "no-store");
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
}

function renderMinimalPage(title: string, heading: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow, noarchive" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; --bg: oklch(1 0 0); --fg: oklch(0.3211 0 0); --muted: oklch(0.44 0 0); --border: oklch(0.88 0 0); }
    @media (prefers-color-scheme: dark) { :root { --bg: oklch(0.195 0 0); --fg: oklch(0.81 0 0); --muted: oklch(0.68 0 0); --border: oklch(0.3 0 0); } }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; }
    main { max-width: 420px; width: 100%; border: 1px solid var(--border); border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(body)}</p>
  </main>
</body>
</html>`;
}

const MAX_JSON_BODY_BYTES = 32 * 1024;

function isPrivateOrLoopbackIp(raw: string): boolean {
  const ip = raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
  if (ip === "127.0.0.1" || ip === "::1") return true;
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  const match172 = /^172\.(\d+)\./.exec(ip);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function resolveClientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (isPrivateOrLoopbackIp(remote)) {
    const xRealIp = req.headers["x-real-ip"];
    if (typeof xRealIp === "string" && xRealIp.trim() !== "") {
      return xRealIp.trim();
    }
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim() !== "") {
      const first = xff.split(",")[0]?.trim();
      if (first) return first;
    }
  }
  return remote;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const contentType = (req.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return {
      ok: false,
      status: 415,
      error: "Content-Type must be application/json",
    };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result:
        | { ok: true; data: Record<string, unknown> }
        | { ok: false; status: number; error: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        finish({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(text) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: "Request body must be a JSON object" });
          return;
        }
        finish({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });

    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Failed to read request body" });
    });
  });
}

export interface ViewerServerOptions {
  bindHost: string;
  port: number;
  viewerDistDir?: string;
  store: ShareStore;
  bbClient: BbLoopbackClient;
  liveBridge: LiveThreadBridge;
  workflowsReader?: WorkflowsReader;
  writeAuth?: WriteAuthManager;
  isGlobalWriteEnabled?: () => boolean;
  log: LiveBridgeLogger;
}

export class ReadOnlyViewerServer {
  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly viewerDistDir: string;
  private listeningPort: number | null = null;
  private listeningHost: string | null = null;

  constructor(private readonly opts: ViewerServerOptions) {
    this.viewerDistDir = opts.viewerDistDir ?? resolveViewerDistDir();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  get address(): { host: string; port: number } | null {
    if (this.listeningHost === null || this.listeningPort === null) return null;
    return { host: this.listeningHost, port: this.listeningPort };
  }

  async start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.listeningHost = addr.address;
          this.listeningPort = addr.port;
        } else {
          this.listeningHost = this.opts.bindHost;
          this.listeningPort = this.opts.port;
        }
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.opts.port, this.opts.bindHost);
    });

    this.opts.liveBridge.start();
    const addr = this.address!;
    this.opts.log.info(
      `Read-only share viewer listening on http://${addr.host}:${addr.port}`,
    );
    return addr;
  }

  async stop(): Promise<void> {
    this.opts.liveBridge.dispose();
    this.wss.close();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
    this.listeningHost = null;
    this.listeningPort = null;
  }

  private parseRequestUrl(req: IncomingMessage): URL | null {
    try {
      return new URL(req.url ?? "/", "http://localhost");
    } catch {
      return null;
    }
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = this.parseRequestUrl(req);
    if (url === null) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const match = /^\/s\/([^/]+)\/ws$/.exec(url.pathname);
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    let token: string;
    try {
      token = decodeURIComponent(match[1]!);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const share = this.opts.store.getActiveByToken(token);
    if (share === null) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const requestedThread = url.searchParams.get("thread") ?? share.threadId;
    void isThreadAllowedForShare(
      this.opts.bbClient,
      share,
      requestedThread,
      this.opts.workflowsReader,
    )
      .then((allowed) => {
        if (!allowed) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.opts.liveBridge.addViewer(ws, share, requestedThread);
        });
      })
      .catch(() => {
        socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        socket.destroy();
      });
  }

  private isGlobalWriteReady(): boolean {
    return (
      this.opts.isGlobalWriteEnabled?.() === true &&
      this.opts.writeAuth?.isConfigured() === true
    );
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = this.parseRequestUrl(req);
    if (url === null) {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    const pathname = url.pathname;

    if (req.method === "POST") {
      const unlockMatch = /^\/s\/([^/]+)\/api\/write\/unlock$/.exec(pathname);
      if (unlockMatch) {
        await this.handleApiWriteUnlock(unlockMatch[1]!, req, res);
        return;
      }

      const messagesMatch = /^\/s\/([^/]+)\/api\/write\/messages$/.exec(pathname);
      if (messagesMatch) {
        await this.handleApiWriteMessage(messagesMatch[1]!, req, res);
        return;
      }

      setSecurityHeaders(res, "no-store");
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      res.end("Method Not Allowed");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      setSecurityHeaders(res, "no-store");
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      res.end("Method Not Allowed");
      return;
    }

    if (pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/" || pathname === "") {
      sendHtml(
        res,
        200,
        renderMinimalPage(
          "bb · Shared Threads",
          "Shared BB Threads",
          "Open a direct share link (/s/<token>) to view a live read-only conversation.",
        ),
      );
      return;
    }

    if (pathname.startsWith("/assets/")) {
      this.serveStaticAsset(pathname.slice("/assets/".length), res);
      return;
    }

    const apiThreadMatch = /^\/s\/([^/]+)\/api\/thread$/.exec(pathname);
    if (apiThreadMatch) {
      await this.handleApiThread(apiThreadMatch[1]!, url, res);
      return;
    }

    const apiTurnSummaryMatch = /^\/s\/([^/]+)\/api\/turn-summary$/.exec(pathname);
    if (apiTurnSummaryMatch) {
      await this.handleApiTurnSummary(apiTurnSummaryMatch[1]!, url, res);
      return;
    }

    const apiAttachmentMatch = /^\/s\/([^/]+)\/api\/attachment$/.exec(pathname);
    if (apiAttachmentMatch) {
      await this.handleApiAttachment(apiAttachmentMatch[1]!, url, res);
      return;
    }

    const exportMdMatch = /^\/s\/([^/]+)\/export\.md$/.exec(pathname);
    if (exportMdMatch) {
      await this.handleExportMarkdown(exportMdMatch[1]!, url, res);
      return;
    }

    const subPageMatch = /^\/s\/([^/]+)\/t\/([^/]+)\/?$/.exec(pathname);
    if (subPageMatch) {
      await this.handleViewerPage(subPageMatch[1]!, res, subPageMatch[2]!);
      return;
    }

    const pageMatch = /^\/s\/([^/]+)\/?$/.exec(pathname);
    if (pageMatch) {
      await this.handleViewerPage(pageMatch[1]!, res);
      return;
    }

    sendHtml(
      res,
      404,
      renderMinimalPage(
        "Not Found · bb",
        "Page not found",
        "This link does not exist or has been revoked.",
      ),
    );
  }

  private serveStaticAsset(assetName: string, res: ServerResponse): void {
    if (!ASSET_NAME_PATTERN.test(assetName) || assetName.includes("..")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const assetsRoot = path.resolve(this.viewerDistDir, "assets");
    const targetPath = path.resolve(assetsRoot, assetName);
    if (!targetPath.startsWith(assetsRoot + path.sep) || !existsSync(targetPath)) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const ext = path.extname(assetName).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    const body = readFileSync(targetPath);
    setSecurityHeaders(res, "public, max-age=31536000, immutable");
    res.statusCode = 200;
    res.setHeader("Content-Type", contentType);
    res.end(body);
  }

  private decodeToken(raw: string): string | null {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }

  private async handleViewerPage(
    rawToken: string,
    res: ServerResponse,
    rawSubthreadId?: string,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendHtml(
        res,
        404,
        renderMinimalPage(
          "Link unavailable · bb",
          "Share link unavailable",
          "This read-only chat link does not exist, has expired, or was revoked by its owner.",
        ),
      );
      return;
    }

    const subthreadId =
      rawSubthreadId !== undefined ? this.decodeToken(rawSubthreadId) : null;
    if (rawSubthreadId !== undefined && subthreadId === null) {
      sendHtml(
        res,
        400,
        renderMinimalPage("Bad request · bb", "Invalid link", "Malformed thread ID."),
      );
      return;
    }

    const targetThreadId = subthreadId ?? share.threadId;
    if (targetThreadId !== share.threadId) {
      const allowed = await isThreadAllowedForShare(
        this.opts.bbClient,
        share,
        targetThreadId,
        this.opts.workflowsReader,
      );
      if (!allowed) {
        sendHtml(
          res,
          404,
          renderMinimalPage(
            "Sub-thread unavailable · bb",
            "Sub-thread unavailable",
            "This sub-thread is not part of the shared conversation or sub-threads are disabled.",
          ),
        );
        return;
      }
    }

    const indexPath = path.join(this.viewerDistDir, "index.html");
    if (!existsSync(indexPath)) {
      sendHtml(
        res,
        503,
        renderMinimalPage(
          "Viewer not built · bb",
          "Viewer bundle missing",
          "Run `npm run build:viewer` inside bb-plugin-share to build the viewer assets.",
        ),
      );
      return;
    }

    let title = share.titleOverride ?? "Shared Thread";
    try {
      const threadResult = await this.opts.bbClient.getThread(targetThreadId);
      if (threadResult !== null) {
        title = sanitizeThreadMeta(threadResult.raw, share).title;
      }
    } catch {}

    const html = readFileSync(indexPath, "utf8").replace(
      /<title>[^<]*<\/title>/,
      `<title>${escapeHtml(title)} · bb</title>`,
    );
    sendHtml(res, 200, html);
  }

  private async handleApiThread(
    rawToken: string,
    url: URL,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendJson(res, 404, { error: "Share link unavailable" });
      return;
    }

    const targetThreadId = url.searchParams.get("thread") ?? share.threadId;
    const beforeSeqRaw = url.searchParams.get("beforeAnchorSeq");
    const beforeIdRaw = url.searchParams.get("beforeAnchorId");
    let beforeAnchorSeq: number | undefined;
    let beforeAnchorId: string | undefined;

    if (beforeSeqRaw !== null || beforeIdRaw !== null) {
      if (
        beforeSeqRaw === null ||
        beforeIdRaw === null ||
        !/^\d+$/.test(beforeSeqRaw) ||
        beforeIdRaw.trim() === ""
      ) {
        sendJson(res, 400, {
          error: "beforeAnchorSeq and beforeAnchorId must be valid together",
        });
        return;
      }
      beforeAnchorSeq = Number(beforeSeqRaw);
      beforeAnchorId = beforeIdRaw;
    }

    try {
      const subtree = await resolveShareSubtree(
        this.opts.bbClient,
        share,
        this.opts.workflowsReader,
      );
      if (subtree === null) {
        sendJson(res, 404, { error: "Thread not found" });
        return;
      }
      if (!subtree.allowedIds.has(targetThreadId)) {
        sendJson(res, 403, { error: "Thread is not part of this share" });
        return;
      }

      const [threadResult, rawTimeline] = await Promise.all([
        targetThreadId === share.threadId
          ? Promise.resolve({ raw: subtree.rootRaw, projectId: null })
          : this.opts.bbClient.getThread(targetThreadId),
        this.opts.bbClient.getTimeline(targetThreadId, {
          beforeAnchorSeq,
          beforeAnchorId,
        }),
      ]);

      if (threadResult === null || rawTimeline === null) {
        sendJson(res, 404, { error: "Thread not found" });
        return;
      }

      const thread = sanitizeThreadMeta(threadResult.raw, share);
      const { payload: timeline, allowedLocalPaths } = sanitizeTimelinePayload(
        rawTimeline,
        share,
        targetThreadId,
      );
      this.opts.liveBridge.recordAllowedAttachments(
        share.token,
        targetThreadId,
        allowedLocalPaths,
      );

      const response: SharedThreadPayload = {
        share: toPublicSharePolicy(share, this.isGlobalWriteReady()),
        rootThreadId: share.threadId,
        thread,
        subthreads: subtree.nodes,
        workflows: subtree.workflows,
        timeline,
      };
      sendJson(res, 200, response);
    } catch (error) {
      this.opts.log.warn(`Failed to serve /api/thread for ${share.token}: ${String(error)}`);
      sendJson(res, 502, { error: "Failed to read thread" });
    }
  }

  private async handleApiTurnSummary(
    rawToken: string,
    url: URL,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendJson(res, 404, { error: "Share link unavailable" });
      return;
    }
    if (!share.showTools && !share.showThinking) {
      sendJson(res, 403, { error: "Turn details are hidden for this share" });
      return;
    }

    const targetThreadId = url.searchParams.get("thread") ?? share.threadId;
    if (
      !(await isThreadAllowedForShare(
        this.opts.bbClient,
        share,
        targetThreadId,
        this.opts.workflowsReader,
      ))
    ) {
      sendJson(res, 403, { error: "Thread is not part of this share" });
      return;
    }

    const turnId = url.searchParams.get("turnId");
    const seqStartRaw = url.searchParams.get("sourceSeqStart");
    const seqEndRaw = url.searchParams.get("sourceSeqEnd");
    const beforeCursor = url.searchParams.get("beforeCursor") ?? undefined;

    if (
      !turnId ||
      !seqStartRaw ||
      !seqEndRaw ||
      !/^\d+$/.test(seqStartRaw) ||
      !/^\d+$/.test(seqEndRaw)
    ) {
      sendJson(res, 400, { error: "Invalid turn summary parameters" });
      return;
    }

    try {
      const raw = await this.opts.bbClient.getTurnSummaryDetails(targetThreadId, {
        turnId,
        sourceSeqStart: Number(seqStartRaw),
        sourceSeqEnd: Number(seqEndRaw),
        beforeCursor,
      });
      if (raw === null) {
        sendJson(res, 404, { error: "Turn summary not found" });
        return;
      }
      const allowedLocalPaths = new Set<string>();
      const rows = sanitizeTimelineRows(
        Array.isArray(raw.rows) ? raw.rows : [],
        share,
        allowedLocalPaths,
        targetThreadId,
      );
      this.opts.liveBridge.recordAllowedAttachments(
        share.token,
        targetThreadId,
        allowedLocalPaths,
      );
      const response: SharedTurnSummaryPayload = {
        rows,
        olderCursor:
          typeof raw.olderCursor === "string" ? raw.olderCursor : null,
      };
      sendJson(res, 200, response);
    } catch (error) {
      this.opts.log.warn(
        `Failed to serve /api/turn-summary for ${share.token}: ${String(error)}`,
      );
      sendJson(res, 502, { error: "Failed to read turn details" });
    }
  }

  private async handleApiAttachment(
    rawToken: string,
    url: URL,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null || !share.showAttachments) {
      sendJson(res, 404, { error: "Attachment unavailable" });
      return;
    }

    const targetThreadId = url.searchParams.get("thread") ?? share.threadId;
    if (
      !(await isThreadAllowedForShare(
        this.opts.bbClient,
        share,
        targetThreadId,
        this.opts.workflowsReader,
      ))
    ) {
      sendJson(res, 403, { error: "Thread is not part of this share" });
      return;
    }

    const attachmentPath = url.searchParams.get("path");
    if (!attachmentPath || attachmentPath.length > 2048) {
      sendJson(res, 400, { error: "Missing attachment path" });
      return;
    }

    if (
      !this.opts.liveBridge.isAttachmentAllowed(
        share.token,
        targetThreadId,
        attachmentPath,
      )
    ) {
      const rawTimeline = await this.opts.bbClient.getTimeline(targetThreadId);
      if (rawTimeline !== null) {
        const { allowedLocalPaths } = sanitizeTimelinePayload(
          rawTimeline,
          share,
          targetThreadId,
        );
        this.opts.liveBridge.recordAllowedAttachments(
          share.token,
          targetThreadId,
          allowedLocalPaths,
        );
      }
    }

    if (
      !this.opts.liveBridge.isAttachmentAllowed(
        share.token,
        targetThreadId,
        attachmentPath,
      )
    ) {
      sendJson(res, 403, { error: "Attachment not part of this thread" });
      return;
    }

    try {
      const threadResult = await this.opts.bbClient.getThread(targetThreadId);
      if (threadResult === null) {
        sendJson(res, 404, { error: "Thread not found" });
        return;
      }
      const binary = await this.opts.bbClient.fetchAllowedAttachment(
        targetThreadId,
        threadResult.projectId,
        attachmentPath,
      );
      if (binary === null) {
        sendJson(res, 404, { error: "Image not found" });
        return;
      }
      setSecurityHeaders(res, "private, max-age=300");
      res.statusCode = 200;
      res.setHeader("Content-Type", binary.contentType);
      res.end(binary.buffer);
    } catch (error) {
      this.opts.log.warn(
        `Failed to serve attachment for ${share.token}: ${String(error)}`,
      );
      sendJson(res, 502, { error: "Failed to read attachment" });
    }
  }

  private async handleExportMarkdown(
    rawToken: string,
    url: URL,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendJson(res, 404, { error: "Share link unavailable" });
      return;
    }

    const targetThreadId = url.searchParams.get("thread") ?? share.threadId;
    if (
      !(await isThreadAllowedForShare(
        this.opts.bbClient,
        share,
        targetThreadId,
        this.opts.workflowsReader,
      ))
    ) {
      sendJson(res, 403, { error: "Thread is not part of this share" });
      return;
    }

    const hideTools = url.searchParams.get("tools") === "0";
    const hideThinking = url.searchParams.get("thinking") === "0";
    const hideSubthreads = url.searchParams.get("subthreads") === "0";
    const effectiveShare = {
      ...share,
      showTools: share.showTools && !hideTools,
      showThinking: share.showThinking && !hideThinking,
      includeSubthreads: share.includeSubthreads && !hideSubthreads,
    };

    try {
      const exported = await exportFullThreadMarkdown(
        this.opts.bbClient,
        effectiveShare,
        targetThreadId,
        this.opts.workflowsReader,
      );
      if (exported === null) {
        sendJson(res, 404, { error: "Thread not found" });
        return;
      }
      setSecurityHeaders(res, "no-store");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${exported.filename.ascii}"; filename*=UTF-8''${encodeURIComponent(exported.filename.utf8)}`,
      );
      res.end(exported.markdown);
    } catch (error) {
      this.opts.log.warn(
        `Failed to export markdown for ${share.token}: ${String(error)}`,
      );
      sendJson(res, 502, { error: "Failed to export transcript" });
    }
  }

  private async handleApiWriteUnlock(
    rawToken: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendJson(res, 404, { error: "Share link unavailable" });
      return;
    }

    if (!this.isGlobalWriteReady() || !share.allowWrite || !this.opts.writeAuth) {
      sendJson(res, 403, { error: "Writing is disabled for this share" });
      return;
    }

    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, parsed.status, { error: parsed.error });
      return;
    }

    const passphrase =
      typeof parsed.data.passphrase === "string" ? parsed.data.passphrase : "";
    const clientIp = resolveClientIp(req);
    const result = this.opts.writeAuth.unlock(share.token, clientIp, passphrase);

    if (result.ok) {
      sendJson(res, 200, {
        ok: true,
        sessionToken: result.sessionToken,
        expiresAt: result.expiresAt,
      });
      return;
    }

    if (result.code === "not_configured") {
      sendJson(res, 403, { error: "Write passphrase is not configured" });
      return;
    }

    if (result.code === "locked") {
      res.setHeader("Retry-After", String(result.retryAfterSec));
      sendJson(res, 429, {
        error: `Too many failed attempts. Try again in ${result.retryAfterSec}s.`,
        retryAfterSec: result.retryAfterSec,
      });
      return;
    }

    sendJson(res, 401, {
      error: "Invalid passphrase",
      remainingAttempts: result.remainingAttempts ?? 0,
    });
  }

  private async handleApiWriteMessage(
    rawToken: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const token = this.decodeToken(rawToken);
    const share = token === null ? null : this.opts.store.getActiveByToken(token);
    if (share === null) {
      sendJson(res, 404, { error: "Share link unavailable" });
      return;
    }

    if (!this.isGlobalWriteReady() || !share.allowWrite || !this.opts.writeAuth) {
      sendJson(res, 403, { error: "Writing is disabled for this share" });
      return;
    }

    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : "";
    if (!this.opts.writeAuth.verifySessionToken(bearer, share.token)) {
      sendJson(res, 401, { error: "Write session expired or invalid" });
      return;
    }

    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, parsed.status, { error: parsed.error });
      return;
    }

    if (
      typeof parsed.data.threadId === "string" &&
      parsed.data.threadId !== share.threadId
    ) {
      sendJson(res, 403, { error: "Writing is only allowed on the root thread" });
      return;
    }

    const validated = validateMessageText(parsed.data.text);
    if (!validated.ok) {
      sendJson(res, 400, { error: validated.error });
      return;
    }

    const clientIp = resolveClientIp(req);
    const limit = this.opts.writeAuth.consumeMessageRateLimit(
      share.token,
      clientIp,
    );
    if (!limit.ok) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      sendJson(res, 429, {
        error: `Rate limit exceeded. Try again in ${limit.retryAfterSec}s.`,
        retryAfterSec: limit.retryAfterSec,
      });
      return;
    }

    try {
      const sent = await this.opts.bbClient.sendThreadMessage(
        share.threadId,
        validated.text,
      );
      this.opts.liveBridge.scheduleBroadcast(share.threadId);
      sendJson(res, 200, {
        ok: true,
        delivery: sent.delivery,
        messageSequence: sent.messageSequence,
      });
    } catch (error) {
      if (error instanceof BbLoopbackHttpError) {
        const status =
          error.status >= 400 && error.status < 500 ? error.status : 502;
        sendJson(res, status, { error: error.message });
        return;
      }
      this.opts.log.warn(
        `Failed to send shared message for ${share.token}: ${String(error)}`,
      );
      sendJson(res, 502, { error: "Failed to deliver message to thread" });
    }
  }
}
