import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BbLoopbackClient } from "./bb-client.js";
import { LiveThreadBridge } from "./live-bridge.js";
import {
  maskLocalPathsInString,
  sanitizeThreadMeta,
  sanitizeTimelinePayload,
} from "./sanitize.js";
import type {
  SharedThreadPayload,
  ShareRecord,
  ViewerWsMessage,
} from "./shared-types.js";
import { SHARE_MIGRATIONS, ShareStore } from "./store.js";
import { ReadOnlyViewerServer } from "./viewer-server.js";
import { WorkflowsReader } from "./workflows-reader.js";
import { validateMessageText, WriteAuthManager } from "./write-auth.js";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of SHARE_MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

describe("ShareStore", () => {
  let db: Database.Database;
  let store: ShareStore;

  beforeEach(() => {
    db = createTestDb();
    store = new ShareStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it("creates random tokens and validates custom slugs", () => {
    const a = store.create({
      threadId: "thr_1",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });
    expect(a.token.length).toBeGreaterThanOrEqual(20);
    expect(store.getActiveByToken(a.token)).not.toBeNull();

    const custom = store.create({
      threadId: "thr_1",
      customSlug: "demo-chat_1",
      showTools: false,
      showThinking: false,
      maskLocalPaths: true,
      showAttachments: false,
      includeSubthreads: false,
      titleOverride: "Demo",
      expiresAt: null,
    });
    expect(custom.token).toBe("demo-chat_1");

    expect(() =>
      store.create({
        threadId: "thr_2",
        customSlug: "demo-chat_1",
        showTools: true,
        showThinking: true,
        maskLocalPaths: true,
        showAttachments: true,
        includeSubthreads: true,
        titleOverride: null,
        expiresAt: null,
      }),
    ).toThrow(/already exists/i);

    expect(() =>
      store.create({
        threadId: "thr_2",
        customSlug: "../bad",
        showTools: true,
        showThinking: true,
        maskLocalPaths: true,
        showAttachments: true,
        includeSubthreads: true,
        titleOverride: null,
        expiresAt: null,
      }),
    ).toThrow(/Custom slug/i);
  });

  it("enforces expiry and revokes by token or threadId", () => {
    const expired = store.create({
      threadId: "thr_exp",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: Date.now() - 1000,
    });
    expect(store.getActiveByToken(expired.token)).toBeNull();
    expect(store.list({ includeRevoked: false })).toHaveLength(0);
    expect(store.list({ includeRevoked: true })).toHaveLength(1);

    const active1 = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: Date.now() + 60_000,
    });
    const active2 = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });

    const grouped = store.listActiveTokensByThreadIds(["thr_live", "thr_exp"]);
    expect(grouped.thr_live?.map((r) => r.token).sort()).toEqual(
      [active1.token, active2.token].sort(),
    );
    expect(grouped.thr_exp).toBeUndefined();

    const revoked = store.revokeByThreadId("thr_live");
    expect(revoked).toHaveLength(2);
    expect(store.getActiveByToken(active1.token)).toBeNull();
    expect(store.getActiveByToken(active2.token)).toBeNull();
  });
});

describe("sanitize", () => {
  const baseShare: ShareRecord = {
    token: "tok_test",
    threadId: "thr_1",
    showTools: true,
    showThinking: true,
    maskLocalPaths: true,
    showAttachments: true,
    includeSubthreads: true,
    allowWrite: false,
    titleOverride: null,
    createdAt: 1000,
    expiresAt: null,
    revokedAt: null,
  };

  it("masks local paths and strips file:// links", () => {
    const masked = maskLocalPathsInString(
      "Check [server.ts](file:///Users/alice/code/server.ts) and /Users/alice/secret.txt",
      true,
    );
    expect(masked).toBe("Check `server.ts` and ~/secret.txt");
    expect(masked).not.toContain("/Users/alice");
    expect(masked).not.toContain("file://");
  });

  it("strips private thread fields and enforces showTools / showThinking flags", () => {
    const meta = sanitizeThreadMeta(
      {
        id: "thr_1",
        projectId: "proj_secret",
        environmentId: "env_secret",
        hostId: "host_secret",
        title: "Work in /Users/alice/repo",
        status: "active",
        model: "claude-opus-4-6",
        createdAt: 100,
        updatedAt: 200,
      },
      baseShare,
    );
    expect(meta).toEqual({
      id: "thr_1",
      parentThreadId: null,
      title: "Work in ~/repo",
      status: "active",
      runtimeStatus: null,
      model: "claude-opus-4-6",
      providerId: null,
      createdAt: 100,
      updatedAt: 200,
    });
    expect("projectId" in meta).toBe(false);

    const rawTimeline = {
      tag: "v1",
      maxSeq: 10,
      activeThinking: { text: "Secret thought in /Users/alice", startedAt: 500 },
      timelinePage: { olderCursor: { anchorSeq: 2, anchorId: "r1" } },
      rows: [
        {
          id: "u1",
          kind: "conversation",
          role: "user",
          messageSeq: 1,
          text: "Hello",
          attachments: {
            imageUrls: ["https://example.com/a.png"],
            localImagePaths: ["attachments/pic.png"],
            localFileDetails: [{ name: "spec.md", sizeBytes: 120 }],
          },
        },
        {
          id: "t1",
          kind: "system",
          systemKind: "operation",
          operationKind: "reasoning",
          title: "Thought",
          detail: "Private thinking",
          status: "completed",
        },
        {
          id: "thr_1:file-edit:/Users/alice/file.txt:0",
          kind: "work",
          workKind: "command",
          command: "cat /Users/alice/file.txt",
          output: "ok",
          status: "completed",
        },
        {
          id: "a1",
          kind: "conversation",
          role: "assistant",
          messageSeq: 2,
          text: "Done",
          attachments: null,
        },
      ],
    };

    const full = sanitizeTimelinePayload(rawTimeline, baseShare);
    expect(full.payload.rows.map((r) => r.id)).toEqual([
      "u1",
      "t1",
      "thr_1:file-edit:~/file.txt:0",
      "a1",
    ]);
    expect(JSON.stringify(full.payload)).not.toContain("/Users/alice");
    expect(full.allowedLocalPaths.has("attachments/pic.png")).toBe(true);
    expect(full.payload.activeThinking?.text).toBe("Secret thought in ~");
    const cmdRow = full.payload.rows[2];
    expect(cmdRow?.kind === "work" && cmdRow.command).toBe("cat ~/file.txt");

    const dialogueOnly = sanitizeTimelinePayload(rawTimeline, {
      ...baseShare,
      showTools: false,
      showThinking: false,
      showAttachments: false,
    });
    expect(dialogueOnly.payload.rows.map((r) => r.id)).toEqual(["u1", "a1"]);
    expect(dialogueOnly.payload.activeThinking?.text).toBeNull();
    expect(dialogueOnly.allowedLocalPaths.size).toBe(0);
  });
});

describe("ReadOnlyViewerServer + LiveThreadBridge integration", () => {
  let db: Database.Database;
  let store: ShareStore;
  let mockBbServer: Server;
  let mockBbWss: WebSocketServer;
  let mockBbBaseUrl: string;
  let mockBbClients: Set<WebSocket>;
  let mockTimelineRows: Array<Record<string, unknown>>;
  let mockSentMessages: Array<{ threadId: string; body: Record<string, unknown> }>;
  let globalWriteEnabled: boolean;
  let writeAuth: WriteAuthManager;
  let viewerServer: ReadOnlyViewerServer;
  let liveBridge: LiveThreadBridge;
  let viewerBaseUrl: string;
  let tempDir: string;
  let workflowsReader: WorkflowsReader;

  beforeEach(async () => {
    db = createTestDb();
    store = new ShareStore(db);
    globalWriteEnabled = false;
    writeAuth = new WriteAuthManager(store, {
      unlockMaxAttempts: 3,
      messageRateMax: 5,
    });
    mockSentMessages = [];
    tempDir = mkdtempSync(path.join(tmpdir(), "bb-share-wf-test-"));
    const wfDbPath = path.join(tempDir, "workflows.db");
    const wfDb = new Database(wfDbPath);
    wfDb.exec(`
      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY,
        origin_thread_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE TABLE workflow_calls (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        call_index INTEGER NOT NULL,
        options_json TEXT NOT NULL,
        resolved_model TEXT NOT NULL,
        status TEXT NOT NULL,
        child_thread_id TEXT,
        error TEXT,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE TABLE workflow_workers (
        thread_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        origin_thread_id TEXT NOT NULL
      );
    `);
    wfDb
      .prepare(
        `INSERT INTO workflow_runs VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        "wfr_demo",
        "thr_live",
        "demo-workflow",
        `export const meta = { name: "demo-workflow", description: "Run checks in /Users/alice", phases: [{ title: "Research", detail: "Inspect code" }] };`,
        "running",
        "Research",
        1000,
        1001,
      );
    wfDb
      .prepare(
        `INSERT INTO workflow_calls VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        "wfc_1",
        "wfr_demo",
        0,
        JSON.stringify({ title: "research:api", phase: "Research" }),
        "gemini-4-neon",
        "running",
        "thr_wf_worker_1",
        1002,
      );
    wfDb
      .prepare(`INSERT INTO workflow_workers VALUES (?, ?, ?, ?)`)
      .run("thr_wf_worker_1", "wfr_demo", "wfc_1", "thr_live");
    wfDb.close();
    workflowsReader = new WorkflowsReader(wfDbPath);
    mockBbClients = new Set();
    mockTimelineRows = [
      {
        id: "m1",
        kind: "conversation",
        role: "user",
        messageSeq: 1,
        text: "Initial question",
        attachments: {
          imageUrls: [],
          localImagePaths: ["img/ok.png"],
          localFileDetails: [],
        },
        startedAt: 1000,
        createdAt: 1000,
      },
    ];

    mockBbWss = new WebSocketServer({ noServer: true });
    mockBbServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/v1/threads/descendants" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { threadIds?: string[] };
          const threads = (parsed.threadIds ?? []).map((id) => ({
            threadId: id,
            descendantIds: id === "thr_live" ? ["thr_child_1"] : [],
          }));
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ threads }));
        });
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_live") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "thr_live",
            projectId: "proj_1",
            parentThreadId: null,
            title: "Live test chat",
            status: "active",
            model: "gemini-4-neon",
            createdAt: 1000,
            updatedAt: 2000,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_child_1") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "thr_child_1",
            projectId: "proj_1",
            parentThreadId: "thr_live",
            title: "Sub-thread worker",
            status: "idle",
            model: "gemini-4-neon",
            createdAt: 1500,
            updatedAt: 2500,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_wf_worker_1") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "thr_wf_worker_1",
            projectId: "proj_1",
            parentThreadId: null,
            lifecycleOwnerThreadId: "thr_live",
            originPluginId: "workflows",
            visibility: "hidden",
            title: "research:api",
            status: "active",
            model: "gemini-4-neon",
            createdAt: 1700,
            updatedAt: 2700,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_unrelated") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "thr_unrelated",
            projectId: "proj_1",
            parentThreadId: null,
            title: "Private unrelated thread",
            status: "idle",
            createdAt: 1000,
            updatedAt: 2000,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_live/timeline") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag: `tag-${mockTimelineRows.length}`,
            maxSeq: mockTimelineRows.length,
            rows: mockTimelineRows,
            timelinePage: { olderCursor: null },
            activeThinking: null,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_child_1/timeline") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag: "child-tag-1",
            maxSeq: 1,
            rows: [
              {
                id: "cm1",
                kind: "conversation",
                role: "assistant",
                messageSeq: 1,
                text: "Hello from child sub-thread",
                attachments: null,
                startedAt: 1600,
                createdAt: 1600,
              },
            ],
            timelinePage: { olderCursor: null },
            activeThinking: null,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/threads/thr_wf_worker_1/timeline") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag: "wf-tag-1",
            maxSeq: 1,
            rows: [
              {
                id: "wfm1",
                kind: "conversation",
                role: "assistant",
                messageSeq: 1,
                text: "Findings from workflow worker",
                attachments: null,
                startedAt: 1800,
                createdAt: 1800,
              },
            ],
            timelinePage: { olderCursor: null },
            activeThinking: null,
          }),
        );
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname === "/api/v1/threads/thr_live/send"
      ) {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          ) as Record<string, unknown>;
          mockSentMessages.push({ threadId: "thr_live", body });
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              ok: true,
              delivery: "sent",
              messageSequence: mockTimelineRows.length + 1,
            }),
          );
        });
        return;
      }
      if (
        url.pathname === "/api/v1/projects/proj_1/attachments/content" &&
        url.searchParams.get("path") === "img/ok.png"
      ) {
        res.setHeader("Content-Type", "image/png");
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    mockBbServer.on("upgrade", (req, socket, head) => {
      mockBbWss.handleUpgrade(req, socket, head, (ws) => {
        mockBbClients.add(ws);
        ws.on("close", () => mockBbClients.delete(ws));
      });
    });

    await new Promise<void>((resolve) => {
      mockBbServer.listen(0, "127.0.0.1", () => resolve());
    });
    const bbAddr = mockBbServer.address() as { port: number };
    mockBbBaseUrl = `http://127.0.0.1:${bbAddr.port}`;

    const bbClient = new BbLoopbackClient(() => mockBbBaseUrl);
    liveBridge = new LiveThreadBridge(
      () => mockBbBaseUrl,
      bbClient,
      store,
      silentLogger,
      undefined,
      workflowsReader,
      () => globalWriteEnabled && writeAuth.isConfigured(),
    );
    viewerServer = new ReadOnlyViewerServer({
      bindHost: "127.0.0.1",
      port: 0,
      viewerDistDir: path.resolve(import.meta.dirname, "../viewer-dist"),
      store,
      bbClient,
      liveBridge,
      workflowsReader,
      writeAuth,
      isGlobalWriteEnabled: () => globalWriteEnabled,
      log: silentLogger,
    });
    const viewerAddr = await viewerServer.start();
    viewerBaseUrl = `http://127.0.0.1:${viewerAddr.port}`;
  });

  afterEach(async () => {
    await viewerServer.stop();
    mockBbWss.close();
    await new Promise<void>((resolve) => {
      mockBbServer.close(() => resolve());
      mockBbServer.closeAllConnections?.();
    });
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("enforces read-only HTTP methods, security headers, and attachment allowlist", async () => {
    const share = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });

    const postRes = await fetch(`${viewerBaseUrl}/s/${share.token}`, {
      method: "POST",
    });
    expect(postRes.status).toBe(405);

    const missingRes = await fetch(`${viewerBaseUrl}/s/nonexistent/api/thread`);
    expect(missingRes.status).toBe(404);

    const htmlRes = await fetch(`${viewerBaseUrl}/s/${share.token}`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("x-robots-tag")).toContain("noindex");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    const html = await htmlRes.text();
    expect(html).toContain("<title>Live test chat · bb</title>");

    const apiRes = await fetch(`${viewerBaseUrl}/s/${share.token}/api/thread`);
    expect(apiRes.status).toBe(200);
    const payload = (await apiRes.json()) as SharedThreadPayload;
    expect(payload.thread.title).toBe("Live test chat");
    expect(payload.timeline.rows).toHaveLength(1);

    const okImg = await fetch(
      `${viewerBaseUrl}/s/${share.token}/api/attachment?path=${encodeURIComponent("img/ok.png")}`,
    );
    expect(okImg.status).toBe(200);
    expect(okImg.headers.get("content-type")).toBe("image/png");

    const blockedImg = await fetch(
      `${viewerBaseUrl}/s/${share.token}/api/attachment?path=${encodeURIComponent("/etc/passwd")}`,
    );
    expect(blockedImg.status).toBe(403);
  });

  it("exports full sanitized Markdown transcript and respects narrowing query params", async () => {
    mockTimelineRows.push(
      {
        id: "t1",
        kind: "system",
        systemKind: "operation",
        operationKind: "reasoning",
        title: "Thought",
        detail: "Checking /Users/alice/app",
        status: "completed",
        startedAt: 1100,
        createdAt: 1100,
      },
      {
        id: "w1",
        kind: "work",
        workKind: "command",
        command: "ls /Users/alice/app",
        output: "ok",
        status: "completed",
        startedAt: 1200,
        createdAt: 1200,
      },
      {
        id: "a1",
        kind: "conversation",
        role: "assistant",
        messageSeq: 2,
        text: "All set!",
        attachments: null,
        startedAt: 1300,
        createdAt: 1300,
      },
    );

    const share = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: "Чат про BB",
      expiresAt: null,
    });

    const fullRes = await fetch(`${viewerBaseUrl}/s/${share.token}/export.md`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toContain("text/markdown");
    expect(fullRes.headers.get("content-disposition")).toContain("attachment;");
    const fullMd = await fullRes.text();
    expect(fullMd).toContain("# Чат про BB");
    expect(fullMd).toContain("## User");
    expect(fullMd).toContain("## Assistant");
    expect(fullMd).toContain("Command:");
    expect(fullMd).toContain("Checking ~/app");
    expect(fullMd).toContain("## Sub-thread: Sub-thread worker");
    expect(fullMd).toContain("Hello from child sub-thread");
    expect(fullMd).not.toContain("/Users/alice");

    const dialogueOnlyRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/export.md?tools=0&thinking=0&subthreads=0`,
    );
    expect(dialogueOnlyRes.status).toBe(200);
    const dialogueMd = await dialogueOnlyRes.text();
    expect(dialogueMd).toContain("Initial question");
    expect(dialogueMd).toContain("All set!");
    expect(dialogueMd).not.toContain("Command:");
    expect(dialogueMd).not.toContain("Checking ~/app");
    expect(dialogueMd).not.toContain("Hello from child sub-thread");

    const noToolsShare = store.create({
      threadId: "thr_live",
      showTools: false,
      showThinking: false,
      maskLocalPaths: true,
      showAttachments: false,
      includeSubthreads: false,
      titleOverride: null,
      expiresAt: null,
    });
    const cannotWidenRes = await fetch(
      `${viewerBaseUrl}/s/${noToolsShare.token}/export.md?tools=1&thinking=1`,
    );
    expect(cannotWidenRes.status).toBe(200);
    const cannotWidenMd = await cannotWidenRes.text();
    expect(cannotWidenMd).not.toContain("Command:");
    expect(cannotWidenMd).not.toContain("Checking ~/app");
    expect(cannotWidenMd).not.toContain("Hello from child sub-thread");
  });

  it("allows browsing descendant sub-threads and strictly blocks unrelated threads", async () => {
    const share = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });

    const rootRes = await fetch(`${viewerBaseUrl}/s/${share.token}/api/thread`);
    expect(rootRes.status).toBe(200);
    const rootPayload = (await rootRes.json()) as SharedThreadPayload;
    expect(rootPayload.rootThreadId).toBe("thr_live");
    expect(rootPayload.subthreads.map((n) => n.id)).toEqual([
      "thr_live",
      "thr_child_1",
      "thr_wf_worker_1",
    ]);
    expect(rootPayload.workflows.wfr_demo?.name).toBe("demo-workflow");
    expect(rootPayload.workflows.wfr_demo?.description).toBe("Run checks in ~");
    expect(rootPayload.workflows.wfr_demo?.calls[0]?.childThreadId).toBe(
      "thr_wf_worker_1",
    );

    const wfWorkerApiRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/api/thread?thread=thr_wf_worker_1`,
    );
    expect(wfWorkerApiRes.status).toBe(200);
    const wfWorkerPayload = (await wfWorkerApiRes.json()) as SharedThreadPayload;
    expect(
      wfWorkerPayload.timeline.rows[0]?.kind === "conversation" &&
        wfWorkerPayload.timeline.rows[0].text,
    ).toBe("Findings from workflow worker");

    const childPageRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/t/thr_child_1`,
    );
    expect(childPageRes.status).toBe(200);
    expect(await childPageRes.text()).toContain(
      "<title>Sub-thread worker · bb</title>",
    );

    const childApiRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/api/thread?thread=thr_child_1`,
    );
    expect(childApiRes.status).toBe(200);
    const childPayload = (await childApiRes.json()) as SharedThreadPayload;
    expect(childPayload.thread.id).toBe("thr_child_1");
    expect(childPayload.timeline.rows[0]?.kind === "conversation" && childPayload.timeline.rows[0].text).toBe(
      "Hello from child sub-thread",
    );

    const unrelatedApiRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/api/thread?thread=thr_unrelated`,
    );
    expect(unrelatedApiRes.status).toBe(403);

    const unrelatedPageRes = await fetch(
      `${viewerBaseUrl}/s/${share.token}/t/thr_unrelated`,
    );
    expect(unrelatedPageRes.status).toBe(404);

    const noSubShare = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: false,
      titleOverride: null,
      expiresAt: null,
    });
    const blockedChildRes = await fetch(
      `${viewerBaseUrl}/s/${noSubShare.token}/api/thread?thread=thr_child_1`,
    );
    expect(blockedChildRes.status).toBe(403);
  });

  it("streams live timeline updates over WebSocket and disconnects immediately on revoke", async () => {
    const share = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });

    const wsUrl = viewerBaseUrl.replace("http://", "ws://") + `/s/${share.token}/ws`;
    const ws = new WebSocket(wsUrl);
    const received: ViewerWsMessage[] = [];
    const waitForMessage = (predicate: (msg: ViewerWsMessage) => boolean) =>
      new Promise<ViewerWsMessage>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for WS message")),
          4000,
        );
        const check = (msg: ViewerWsMessage) => {
          if (predicate(msg)) {
            clearTimeout(timeout);
            ws.off("message", onMsg);
            resolve(msg);
          }
        };
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString("utf8")) as ViewerWsMessage;
          received.push(parsed);
          check(parsed);
        };
        ws.on("message", onMsg);
        for (const existing of received) check(existing);
      });

    const first = await waitForMessage((m) => m.type === "snapshot");
    expect(first.type === "snapshot" && first.timeline.rows).toHaveLength(1);
    expect(liveBridge.getViewerStats().totalViewers).toBe(1);

    const secondPromise = waitForMessage(
      (m) => m.type === "snapshot" && m.timeline.rows.length === 2,
    );
    mockTimelineRows.push({
      id: "m2",
      kind: "conversation",
      role: "assistant",
      messageSeq: 2,
      text: "Live streamed reply!",
      attachments: null,
      startedAt: 2000,
      createdAt: 2000,
    });
    for (const upstream of mockBbClients) {
      upstream.send(
        JSON.stringify({
          type: "thread-timeline",
          target: {
            kind: "thread-timeline",
            threadId: "thr_live",
            segmentLimit: null,
            deferContent: false,
          },
          timeline: null,
        }),
      );
    }

    const second = await secondPromise;
    expect(second.type === "snapshot" && second.timeline.rows[1]?.kind).toBe(
      "conversation",
    );

    const closed = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    store.revokeByToken(share.token);
    liveBridge.revokeToken(share.token);
    expect(await closed).toBe(4403);
  });

  it("enforces triple default-deny, passphrase unlock, root-only messaging, and instant revocation", async () => {
    const readOnlyShare = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      titleOverride: null,
      expiresAt: null,
    });
    expect(readOnlyShare.allowWrite).toBe(false);

    const initialPayload = (await (
      await fetch(`${viewerBaseUrl}/s/${readOnlyShare.token}/api/thread`)
    ).json()) as SharedThreadPayload;
    expect(initialPayload.share.allowWrite).toBe(false);

    const deniedUnlock = await fetch(
      `${viewerBaseUrl}/s/${readOnlyShare.token}/api/write/unlock`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: "super-secret-passphrase" }),
      },
    );
    expect(deniedUnlock.status).toBe(403);

    const writeShare = store.create({
      threadId: "thr_live",
      showTools: true,
      showThinking: true,
      maskLocalPaths: true,
      showAttachments: true,
      includeSubthreads: true,
      allowWrite: true,
      titleOverride: null,
      expiresAt: null,
    });

    const payloadGlobalOff = (await (
      await fetch(`${viewerBaseUrl}/s/${writeShare.token}/api/thread`)
    ).json()) as SharedThreadPayload;
    expect(payloadGlobalOff.share.allowWrite).toBe(false);

    globalWriteEnabled = true;
    const payloadNoSecret = (await (
      await fetch(`${viewerBaseUrl}/s/${writeShare.token}/api/thread`)
    ).json()) as SharedThreadPayload;
    expect(payloadNoSecret.share.allowWrite).toBe(false);

    writeAuth.setPassphrase("correct-horse-battery");
    const payloadReady = (await (
      await fetch(`${viewerBaseUrl}/s/${writeShare.token}/api/thread`)
    ).json()) as SharedThreadPayload;
    expect(payloadReady.share.allowWrite).toBe(true);

    const readOnlyStillOff = (await (
      await fetch(`${viewerBaseUrl}/s/${readOnlyShare.token}/api/thread`)
    ).json()) as SharedThreadPayload;
    expect(readOnlyStillOff.share.allowWrite).toBe(false);

    const bad1 = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/unlock`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Real-IP": "203.0.113.10",
        },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      },
    );
    expect(bad1.status).toBe(401);

    const bad2 = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/unlock`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Real-IP": "203.0.113.10",
        },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      },
    );
    expect(bad2.status).toBe(401);

    const bad3Locked = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/unlock`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Real-IP": "203.0.113.10",
        },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      },
    );
    expect(bad3Locked.status).toBe(429);
    expect(Number(bad3Locked.headers.get("retry-after"))).toBeGreaterThan(0);

    const unlockedRes = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/unlock`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Real-IP": "203.0.113.20",
        },
        body: JSON.stringify({ passphrase: "correct-horse-battery" }),
      },
    );
    expect(unlockedRes.status).toBe(200);
    const unlocked = (await unlockedRes.json()) as {
      ok: boolean;
      sessionToken: string;
      expiresAt: number;
    };
    expect(unlocked.ok).toBe(true);
    expect(unlocked.sessionToken.length).toBeGreaterThan(20);

    const unauthMsg = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello without token" }),
      },
    );
    expect(unauthMsg.status).toBe(401);

    const subthreadDenied = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unlocked.sessionToken}`,
        },
        body: JSON.stringify({
          text: "try child",
          threadId: "thr_child_1",
        }),
      },
    );
    expect(subthreadDenied.status).toBe(403);

    const clearBlocked = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unlocked.sessionToken}`,
        },
        body: JSON.stringify({ text: "/clear" }),
      },
    );
    expect(clearBlocked.status).toBe(400);

    const sentRes = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unlocked.sessionToken}`,
        },
        body: JSON.stringify({ text: "Please check /etc/nginx/sites-available" }),
      },
    );
    expect(sentRes.status).toBe(200);
    const sentBody = (await sentRes.json()) as {
      ok: boolean;
      delivery: string;
    };
    expect(sentBody.ok).toBe(true);
    expect(sentBody.delivery).toBe("sent");
    expect(mockSentMessages).toHaveLength(1);
    expect(mockSentMessages[0]).toEqual({
      threadId: "thr_live",
      body: {
        input: [
          { type: "text", text: "Please check /etc/nginx/sites-available" },
        ],
        mode: "queue-if-active",
        originPluginId: "share",
      },
    });

    writeAuth.setPassphrase("rotated-passphrase-2");
    const afterRotate = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unlocked.sessionToken}`,
        },
        body: JSON.stringify({ text: "stale session" }),
      },
    );
    expect(afterRotate.status).toBe(401);

    const unlocked2 = (await (
      await fetch(`${viewerBaseUrl}/s/${writeShare.token}/api/write/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: "rotated-passphrase-2" }),
      })
    ).json()) as { sessionToken: string };

    const wsUrl =
      viewerBaseUrl.replace("http://", "ws://") + `/s/${writeShare.token}/ws`;
    const ws = new WebSocket(wsUrl);
    const waitSnapshot = (predicate: (msg: ViewerWsMessage) => boolean) =>
      new Promise<ViewerWsMessage>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for WS policy update")),
          4000,
        );
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString("utf8")) as ViewerWsMessage;
          if (predicate(parsed)) {
            clearTimeout(timeout);
            ws.off("message", onMsg);
            resolve(parsed);
          }
        };
        ws.on("message", onMsg);
      });

    await waitSnapshot((m) => m.type === "snapshot" && m.share.allowWrite === true);

    const lockSnapshotPromise = waitSnapshot(
      (m) => m.type === "snapshot" && m.share.allowWrite === false,
    );
    store.update({ token: writeShare.token, allowWrite: false });
    liveBridge.notifyShareUpdated(writeShare.token);
    await lockSnapshotPromise;

    const afterToggleOff = await fetch(
      `${viewerBaseUrl}/s/${writeShare.token}/api/write/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unlocked2.sessionToken}`,
        },
        body: JSON.stringify({ text: "should be blocked" }),
      },
    );
    expect(afterToggleOff.status).toBe(403);
    ws.close();
  });
});

describe("WriteAuthManager", () => {
  it("validates messages, enforces TTL, binds tokens to share, and rate limits", () => {
    const db = createTestDb();
    const store = new ShareStore(db);
    let now = 1_000_000;
    const auth = new WriteAuthManager(store, {
      sessionTtlMs: 10_000,
      messageRateMax: 2,
      messageRateWindowMs: 60_000,
      now: () => now,
    });

    expect(() => auth.setPassphrase("short")).toThrow(/at least/i);
    expect(() => auth.setPassphrase("      ")).toThrow(/empty/i);
    const status = auth.setPassphrase("valid-secret-123");
    expect(status.configured).toBe(true);
    expect(status.version).toBe(1);

    const unlock = auth.unlock("tok_a", "198.51.100.1", "valid-secret-123");
    expect(unlock.ok).toBe(true);
    if (!unlock.ok) throw new Error("Expected unlock to succeed");

    expect(auth.verifySessionToken(unlock.sessionToken, "tok_a")).toBe(true);
    expect(auth.verifySessionToken(unlock.sessionToken, "tok_b")).toBe(false);

    now += 15_000;
    expect(auth.verifySessionToken(unlock.sessionToken, "tok_a")).toBe(false);

    expect(validateMessageText("   ").ok).toBe(false);
    expect(validateMessageText("/clear").ok).toBe(false);
    expect(validateMessageText("/COMPACT now").ok).toBe(false);
    expect(validateMessageText("Check /clear in docs").ok).toBe(true);
    expect(validateMessageText("/etc/hosts").ok).toBe(true);

    expect(auth.consumeMessageRateLimit("tok_a", "198.51.100.1").ok).toBe(true);
    expect(auth.consumeMessageRateLimit("tok_a", "198.51.100.1").ok).toBe(true);
    const limited = auth.consumeMessageRateLimit("tok_a", "198.51.100.1");
    expect(limited.ok).toBe(false);

    auth.clearPassphrase();
    expect(auth.isConfigured()).toBe(false);
    db.close();
  });
});
