import WebSocket from "ws";
import type { BbLoopbackClient } from "./bb-client.js";
import {
  sanitizeThreadMeta,
  sanitizeTimelinePayload,
  toPublicSharePolicy,
} from "./sanitize.js";
import type { ShareRecord, ViewerWsMessage } from "./shared-types.js";
import type { ShareStore } from "./store.js";
import { resolveShareSubtree } from "./subthreads.js";
import type { WorkflowsReader } from "./workflows-reader.js";

interface ViewerClient {
  socket: WebSocket;
  token: string;
  rootThreadId: string;
  targetThreadId: string;
}

export interface LiveBridgeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const DEBOUNCE_MS = 75;
const HEARTBEAT_MS = 25_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;

function attachmentScopeKey(token: string, threadId: string): string {
  return `${token}\0${threadId}`;
}

export class LiveThreadBridge {
  private readonly clientsByToken = new Map<string, Set<ViewerClient>>();
  private readonly clientsByTargetThread = new Map<string, Set<ViewerClient>>();
  private readonly allowedAttachments = new Map<string, Set<string>>();
  private readonly pendingBroadcasts = new Map<string, NodeJS.Timeout>();
  private readonly inFlightBroadcasts = new Set<string>();
  private readonly rerunBroadcasts = new Set<string>();

  private upstreamSocket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = RECONNECT_BASE_MS;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    private readonly getLoopbackBaseUrl: () => string,
    private readonly bbClient: BbLoopbackClient,
    private readonly store: ShareStore,
    private readonly log: LiveBridgeLogger,
    private readonly onViewerCountChange?: () => void,
    private readonly workflowsReader?: WorkflowsReader,
    private readonly isGlobalWriteReady: () => boolean = () => false,
  ) {}

  start(): void {
    this.disposed = false;
    if (this.heartbeatTimer === null) {
      this.heartbeatTimer = setInterval(() => {
        this.runHeartbeat();
      }, HEARTBEAT_MS);
      this.heartbeatTimer.unref?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const timer of this.pendingBroadcasts.values()) {
      clearTimeout(timer);
    }
    this.pendingBroadcasts.clear();
    this.closeUpstream();
    for (const clients of this.clientsByToken.values()) {
      for (const client of clients) {
        try {
          client.socket.close(1001, "Server shutting down");
        } catch {}
      }
    }
    this.clientsByToken.clear();
    this.clientsByTargetThread.clear();
    this.allowedAttachments.clear();
  }

  recordAllowedAttachments(
    token: string,
    threadId: string,
    paths: Iterable<string>,
  ): void {
    const key = attachmentScopeKey(token, threadId);
    let set = this.allowedAttachments.get(key);
    if (set === undefined) {
      set = new Set<string>();
      this.allowedAttachments.set(key, set);
    }
    for (const p of paths) {
      set.add(p);
    }
  }

  isAttachmentAllowed(token: string, threadId: string, path: string): boolean {
    return (
      this.allowedAttachments
        .get(attachmentScopeKey(token, threadId))
        ?.has(path) === true
    );
  }

  private clearTokenAttachments(token: string): void {
    const prefix = `${token}\0`;
    for (const key of [...this.allowedAttachments.keys()]) {
      if (key.startsWith(prefix)) {
        this.allowedAttachments.delete(key);
      }
    }
  }

  getViewerStats(): {
    totalViewers: number;
    viewersByToken: Record<string, number>;
  } {
    let totalViewers = 0;
    const viewersByToken: Record<string, number> = {};
    for (const [token, set] of this.clientsByToken) {
      if (set.size > 0) {
        viewersByToken[token] = set.size;
        totalViewers += set.size;
      }
    }
    return { totalViewers, viewersByToken };
  }

  addViewer(
    socket: WebSocket,
    share: ShareRecord,
    targetThreadId = share.threadId,
  ): void {
    const client: ViewerClient = {
      socket,
      token: share.token,
      rootThreadId: share.threadId,
      targetThreadId,
    };

    let tokenSet = this.clientsByToken.get(share.token);
    if (tokenSet === undefined) {
      tokenSet = new Set();
      this.clientsByToken.set(share.token, tokenSet);
    }
    tokenSet.add(client);

    let threadSet = this.clientsByTargetThread.get(targetThreadId);
    const isNewThread = threadSet === undefined || threadSet.size === 0;
    if (threadSet === undefined) {
      threadSet = new Set();
      this.clientsByTargetThread.set(targetThreadId, threadSet);
    }
    threadSet.add(client);

    socket.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const parsed = JSON.parse(text) as { type?: unknown };
        if (parsed.type === "ping") {
          this.sendToClient(client, { type: "pong" });
        }
      } catch {}
    });

    socket.on("close", () => {
      this.removeViewer(client);
    });

    socket.on("error", () => {
      this.removeViewer(client);
    });

    this.ensureUpstreamConnected();
    if (isNewThread) {
      this.subscribeUpstreamThread(targetThreadId);
    }
    this.onViewerCountChange?.();
    void this.pushSnapshotToClient(client);
  }

  revokeToken(token: string, reason = "This share link was revoked"): void {
    this.clearTokenAttachments(token);
    const clients = this.clientsByToken.get(token);
    if (clients === undefined) return;
    for (const client of [...clients]) {
      this.sendToClient(client, { type: "revoked", reason });
      try {
        client.socket.close(4403, reason);
      } catch {}
      this.removeViewer(client);
    }
  }

  notifyThreadDeleted(threadId: string): void {
    const affectedTargets = new Set<string>();
    for (const clients of this.clientsByToken.values()) {
      for (const client of [...clients]) {
        if (
          client.rootThreadId === threadId ||
          client.targetThreadId === threadId
        ) {
          this.sendToClient(client, {
            type: "revoked",
            reason: "Thread was deleted",
          });
          try {
            client.socket.close(4404, "Thread deleted");
          } catch {}
          this.removeViewer(client);
        } else {
          affectedTargets.add(client.targetThreadId);
        }
      }
    }
    for (const targetId of affectedTargets) {
      this.scheduleBroadcast(targetId);
    }
  }

  notifyShareUpdated(token: string): void {
    const clients = this.clientsByToken.get(token);
    if (clients === undefined || clients.size === 0) return;
    const share = this.store.getActiveByToken(token);
    if (share === null) {
      this.revokeToken(token, "This share link is no longer active");
      return;
    }

    const targets = new Set<string>();
    for (const client of [...clients]) {
      if (!share.includeSubthreads && client.targetThreadId !== share.threadId) {
        this.sendToClient(client, {
          type: "revoked",
          reason: "Sub-threads were disabled for this share",
        });
        try {
          client.socket.close(4403, "Sub-threads disabled");
        } catch {}
        this.removeViewer(client);
      } else {
        targets.add(client.targetThreadId);
      }
    }
    for (const targetId of targets) {
      this.scheduleBroadcast(targetId);
    }
  }

  notifyAllSharesPolicyChanged(): void {
    if (this.disposed || this.clientsByTargetThread.size === 0) return;
    for (const targetId of this.clientsByTargetThread.keys()) {
      this.scheduleBroadcast(targetId);
    }
  }

  notifyThreadTreeChanged(
    threadId: string,
    parentThreadId: string | null | undefined,
  ): void {
    if (this.disposed || this.clientsByTargetThread.size === 0) return;
    this.scheduleBroadcast(threadId);
    if (parentThreadId) {
      for (const targetId of this.clientsByTargetThread.keys()) {
        this.scheduleBroadcast(targetId);
      }
    }
  }

  scheduleBroadcast(threadId: string): void {
    if (this.disposed) return;
    const clients = this.clientsByTargetThread.get(threadId);
    if (clients === undefined || clients.size === 0) return;
    if (this.pendingBroadcasts.has(threadId)) return;

    const timer = setTimeout(() => {
      this.pendingBroadcasts.delete(threadId);
      void this.broadcastThread(threadId);
    }, DEBOUNCE_MS);
    this.pendingBroadcasts.set(threadId, timer);
  }

  private removeViewer(client: ViewerClient): void {
    const tokenSet = this.clientsByToken.get(client.token);
    if (tokenSet !== undefined) {
      tokenSet.delete(client);
      if (tokenSet.size === 0) {
        this.clientsByToken.delete(client.token);
      }
    }

    const threadSet = this.clientsByTargetThread.get(client.targetThreadId);
    if (threadSet !== undefined) {
      threadSet.delete(client);
      if (threadSet.size === 0) {
        this.clientsByTargetThread.delete(client.targetThreadId);
        this.unsubscribeUpstreamThread(client.targetThreadId);
      }
    }

    if (this.clientsByTargetThread.size === 0) {
      this.closeUpstream();
    }
    this.onViewerCountChange?.();
  }

  private runHeartbeat(): void {
    const now = Date.now();
    for (const [token, clients] of [...this.clientsByToken]) {
      const active = this.store.getActiveByToken(token, now);
      if (active === null) {
        this.revokeToken(token, "This share link has expired");
        continue;
      }
      for (const client of [...clients]) {
        if (client.socket.readyState === WebSocket.OPEN) {
          try {
            client.socket.ping();
          } catch {}
        }
      }
    }
    if (this.upstreamSocket?.readyState === WebSocket.OPEN) {
      try {
        this.upstreamSocket.send(JSON.stringify({ type: "ping" }));
      } catch {}
    }
  }

  private ensureUpstreamConnected(): void {
    if (this.disposed || this.clientsByTargetThread.size === 0) return;
    if (
      this.upstreamSocket !== null &&
      (this.upstreamSocket.readyState === WebSocket.OPEN ||
        this.upstreamSocket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    let wsUrl: string;
    try {
      const base = new URL(this.getLoopbackBaseUrl());
      base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
      base.pathname = "/ws";
      base.search = "";
      wsUrl = base.toString();
    } catch (error) {
      this.log.warn(`Cannot resolve BB loopback WS URL: ${String(error)}`);
      return;
    }

    const socket = new WebSocket(wsUrl);
    this.upstreamSocket = socket;

    socket.on("open", () => {
      this.reconnectDelayMs = RECONNECT_BASE_MS;
      for (const threadId of this.clientsByTargetThread.keys()) {
        this.subscribeUpstreamThread(threadId);
        this.scheduleBroadcast(threadId);
      }
    });

    socket.on("message", (raw) => {
      this.handleUpstreamMessage(raw);
    });

    socket.on("close", () => {
      if (this.upstreamSocket === socket) {
        this.upstreamSocket = null;
      }
      this.scheduleUpstreamReconnect();
    });

    socket.on("error", (error) => {
      this.log.warn(`BB loopback WS error: ${error.message}`);
    });
  }

  private scheduleUpstreamReconnect(): void {
    if (this.disposed || this.clientsByTargetThread.size === 0) return;
    if (this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureUpstreamConnected();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private closeUpstream(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.upstreamSocket !== null) {
      const sock = this.upstreamSocket;
      this.upstreamSocket = null;
      try {
        sock.close();
      } catch {}
    }
  }

  private subscribeUpstreamThread(threadId: string): void {
    if (this.upstreamSocket?.readyState !== WebSocket.OPEN) return;
    const payload = {
      type: "subscribe",
      targets: [
        {
          kind: "thread-timeline",
          threadId,
          segmentLimit: null,
          deferContent: false,
        },
        {
          kind: "thread-detail",
          threadId,
        },
      ],
    };
    try {
      this.upstreamSocket.send(JSON.stringify(payload));
    } catch {}
  }

  private unsubscribeUpstreamThread(threadId: string): void {
    if (this.upstreamSocket?.readyState !== WebSocket.OPEN) return;
    const payload = {
      type: "unsubscribe",
      targets: [
        {
          kind: "thread-timeline",
          threadId,
          segmentLimit: null,
          deferContent: false,
        },
        {
          kind: "thread-detail",
          threadId,
        },
      ],
    };
    try {
      this.upstreamSocket.send(JSON.stringify(payload));
    } catch {}
  }

  private handleUpstreamMessage(raw: WebSocket.RawData): void {
    let parsed: Record<string, unknown>;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === "thread-timeline") {
      const target = parsed.target;
      if (target !== null && typeof target === "object") {
        const threadId = (target as Record<string, unknown>).threadId;
        if (typeof threadId === "string") {
          this.scheduleBroadcast(threadId);
        }
      }
      return;
    }

    if (parsed.type === "changed" && parsed.entity === "thread") {
      const threadId = parsed.id;
      if (typeof threadId === "string") {
        this.scheduleBroadcast(threadId);
      }
    }
  }

  private async broadcastThread(targetThreadId: string): Promise<void> {
    if (this.inFlightBroadcasts.has(targetThreadId)) {
      this.rerunBroadcasts.add(targetThreadId);
      return;
    }
    const clients = this.clientsByTargetThread.get(targetThreadId);
    if (clients === undefined || clients.size === 0) return;

    this.inFlightBroadcasts.add(targetThreadId);
    try {
      const [threadResult, rawTimeline] = await Promise.all([
        this.bbClient.getThread(targetThreadId),
        this.bbClient.getTimeline(targetThreadId),
      ]);

      if (threadResult === null || rawTimeline === null) {
        this.notifyThreadDeleted(targetThreadId);
        return;
      }

      const byToken = new Map<string, ViewerClient[]>();
      for (const client of clients) {
        const list = byToken.get(client.token) ?? [];
        list.push(client);
        byToken.set(client.token, list);
      }

      for (const [token, tokenClients] of byToken) {
        const share = this.store.getActiveByToken(token);
        if (share === null) {
          this.revokeToken(token, "This share link is no longer active");
          continue;
        }
        const subtree = await resolveShareSubtree(
          this.bbClient,
          share,
          this.workflowsReader,
        );
        if (subtree === null || !subtree.allowedIds.has(targetThreadId)) {
          for (const client of tokenClients) {
            this.sendToClient(client, {
              type: "revoked",
              reason: "This thread is no longer accessible via this share",
            });
            try {
              client.socket.close(4403, "Forbidden");
            } catch {}
            this.removeViewer(client);
          }
          continue;
        }

        const thread = sanitizeThreadMeta(threadResult.raw, share);
        const { payload: timeline, allowedLocalPaths } =
          sanitizeTimelinePayload(rawTimeline, share, targetThreadId);
        this.recordAllowedAttachments(token, targetThreadId, allowedLocalPaths);

        const message: ViewerWsMessage = {
          type: "snapshot",
          share: toPublicSharePolicy(share, this.isGlobalWriteReady()),
          rootThreadId: share.threadId,
          thread,
          subthreads: subtree.nodes,
          workflows: subtree.workflows,
          timeline,
        };
        const serialized = JSON.stringify(message);
        for (const client of tokenClients) {
          this.sendRaw(client, serialized);
        }
      }
    } catch (error) {
      this.log.warn(
        `Failed to broadcast thread ${targetThreadId}: ${String(error)}`,
      );
    } finally {
      this.inFlightBroadcasts.delete(targetThreadId);
      if (this.rerunBroadcasts.delete(targetThreadId)) {
        this.scheduleBroadcast(targetThreadId);
      }
    }
  }

  private async pushSnapshotToClient(client: ViewerClient): Promise<void> {
    const share = this.store.getActiveByToken(client.token);
    if (share === null) {
      this.revokeToken(client.token, "This share link is no longer active");
      return;
    }
    try {
      const subtree = await resolveShareSubtree(
        this.bbClient,
        share,
        this.workflowsReader,
      );
      if (subtree === null || !subtree.allowedIds.has(client.targetThreadId)) {
        this.sendToClient(client, {
          type: "revoked",
          reason: "Thread is not accessible via this share",
        });
        try {
          client.socket.close(4403, "Forbidden");
        } catch {}
        return;
      }

      const [threadResult, rawTimeline] = await Promise.all([
        this.bbClient.getThread(client.targetThreadId),
        this.bbClient.getTimeline(client.targetThreadId),
      ]);
      if (threadResult === null || rawTimeline === null) {
        this.sendToClient(client, {
          type: "revoked",
          reason: "Thread no longer exists",
        });
        try {
          client.socket.close(4404, "Thread not found");
        } catch {}
        return;
      }
      const thread = sanitizeThreadMeta(threadResult.raw, share);
      const { payload: timeline, allowedLocalPaths } = sanitizeTimelinePayload(
        rawTimeline,
        share,
        client.targetThreadId,
      );
      this.recordAllowedAttachments(
        share.token,
        client.targetThreadId,
        allowedLocalPaths,
      );
      this.sendToClient(client, {
        type: "snapshot",
        share: toPublicSharePolicy(share, this.isGlobalWriteReady()),
        rootThreadId: share.threadId,
        thread,
        subthreads: subtree.nodes,
        workflows: subtree.workflows,
        timeline,
      });
    } catch (error) {
      this.sendToClient(client, {
        type: "error",
        message: "Failed to load thread snapshot",
      });
      this.log.warn(
        `Initial snapshot failed for ${share.token}: ${String(error)}`,
      );
    }
  }

  private sendToClient(client: ViewerClient, message: ViewerWsMessage): void {
    this.sendRaw(client, JSON.stringify(message));
  }

  private sendRaw(client: ViewerClient, serialized: string): void {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    try {
      client.socket.send(serialized);
    } catch {}
  }
}
