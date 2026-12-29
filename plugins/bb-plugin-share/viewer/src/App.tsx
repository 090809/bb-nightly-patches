import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  ArrowDown,
  Brain,
  ChevronUp,
  Download,
  Eye,
  GitBranch,
  Loader2,
  Lock,
  LockOpen,
  Monitor,
  Moon,
  SendHorizontal,
  Sun,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import type {
  PublicSharePolicy,
  PublicSubthreadNode,
  PublicThreadMeta,
  PublicWorkflowRun,
  SharedThreadPayload,
  ViewerActiveThinking,
  ViewerPaginationCursor,
  ViewerTimelineRow,
  ViewerWsMessage,
} from "../../src/shared-types";
import {
  SubthreadBreadcrumb,
  SubthreadSidebar,
} from "./components/SubthreadSidebar";
import { TimelineRowView } from "./components/TimelineRowView";

type ConnectionStatus = "connecting" | "live" | "reconnecting" | "revoked";
type ThemeMode = "system" | "light" | "dark";

interface WriteSession {
  sessionToken: string;
  expiresAt: number;
}

function writeSessionStorageKey(token: string): string {
  return `bb-share-write-session:${token}`;
}

function readStoredWriteSession(token: string | null): WriteSession | null {
  if (!token) return null;
  try {
    const raw = sessionStorage.getItem(writeSessionStorageKey(token));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WriteSession>;
    if (
      typeof parsed.sessionToken === "string" &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > Date.now()
    ) {
      return {
        sessionToken: parsed.sessionToken,
        expiresAt: parsed.expiresAt,
      };
    }
    sessionStorage.removeItem(writeSessionStorageKey(token));
  } catch {}
  return null;
}

function saveStoredWriteSession(
  token: string,
  session: WriteSession | null,
): void {
  try {
    const key = writeSessionStorageKey(token);
    if (session === null) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(session));
    }
  } catch {}
}

function readInitialThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem("bb-share-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {}
  return "system";
}

function applyThemeMode(mode: ThemeMode): void {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = mode === "dark" || (mode === "system" && prefersDark);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.classList.toggle("light", mode === "light");
}

function parseLocation(): { token: string | null; subthreadId: string | null } {
  const subMatch = /^\/s\/([^/]+)\/t\/([^/]+)/.exec(window.location.pathname);
  if (subMatch) {
    try {
      return {
        token: decodeURIComponent(subMatch[1]!),
        subthreadId: decodeURIComponent(subMatch[2]!),
      };
    } catch {
      return { token: null, subthreadId: null };
    }
  }
  const rootMatch = /^\/s\/([^/]+)/.exec(window.location.pathname);
  if (!rootMatch) return { token: null, subthreadId: null };
  try {
    return { token: decodeURIComponent(rootMatch[1]!), subthreadId: null };
  } catch {
    return { token: null, subthreadId: null };
  }
}

function mergeRows(
  olderRows: readonly ViewerTimelineRow[],
  liveRows: readonly ViewerTimelineRow[],
): ViewerTimelineRow[] {
  if (olderRows.length === 0) return [...liveRows];
  const liveIds = new Set(liveRows.map((r) => r.id));
  const preservedOlder = olderRows.filter((r) => !liveIds.has(r.id));
  return [...preservedOlder, ...liveRows];
}

function formatThreadTitle(raw: string): string {
  return raw
    .replace(/@thread:[a-zA-Z0-9_-]+/g, "thread")
    .replace(/@project:[a-zA-Z0-9_-]+/g, "project")
    .trim();
}

export function App() {
  const initialRoute = useMemo(() => parseLocation(), []);
  const token = initialRoute.token;
  const [selectedSubthreadId, setSelectedSubthreadId] = useState<string | null>(
    initialRoute.subthreadId,
  );
  const [rootThreadId, setRootThreadId] = useState<string | null>(null);
  const [subthreads, setSubthreads] = useState<PublicSubthreadNode[]>([]);
  const [workflows, setWorkflows] = useState<Record<string, PublicWorkflowRun>>(
    {},
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [share, setShare] = useState<PublicSharePolicy | null>(null);
  const [thread, setThread] = useState<PublicThreadMeta | null>(null);
  const [olderRows, setOlderRows] = useState<ViewerTimelineRow[]>([]);
  const [liveRows, setLiveRows] = useState<ViewerTimelineRow[]>([]);
  const [olderCursor, setOlderCursor] = useState<ViewerPaginationCursor | null>(
    null,
  );
  const [activeThinking, setActiveThinking] =
    useState<ViewerActiveThinking | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>("connecting");
  const [revokedReason, setRevokedReason] = useState<string | null>(null);

  const [localShowTools, setLocalShowTools] = useState(true);
  const [localShowThinking, setLocalShowThinking] = useState(true);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialThemeMode);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const [writeSession, setWriteSession] = useState<WriteSession | null>(() =>
    readStoredWriteSession(token),
  );
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [passphraseInput, setPassphraseInput] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [sendingMessage, setSendingMessage] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sendNoticeTimerRef = useRef<number | null>(null);
  const stickyBottomRef = useRef(true);
  const initializedOlderCursorRef = useRef(false);

  const activeThreadId = selectedSubthreadId ?? rootThreadId ?? thread?.id ?? "";
  const hasSubthreads = subthreads.length > 1;

  const subthreadTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of subthreads) {
      map.set(node.id, formatThreadTitle(node.title) || "Untitled thread");
    }
    return map;
  }, [subthreads]);

  const rows = useMemo(
    () => mergeRows(olderRows, liveRows),
    [olderRows, liveRows],
  );

  useEffect(() => {
    applyThemeMode(themeMode);
    if (themeMode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyThemeMode("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themeMode]);

  useEffect(() => {
    const onPopState = () => {
      const next = parseLocation();
      setSelectedSubthreadId(next.subthreadId);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const handleSelectThread = useCallback(
    (nextThreadId: string) => {
      if (!token) return;
      const isRoot = rootThreadId !== null && nextThreadId === rootThreadId;
      const nextSubId = isRoot ? null : nextThreadId;
      if (nextSubId === selectedSubthreadId) return;

      const nextPath = isRoot
        ? `/s/${encodeURIComponent(token)}`
        : `/s/${encodeURIComponent(token)}/t/${encodeURIComponent(nextThreadId)}`;
      window.history.pushState({}, "", nextPath);
      setSelectedSubthreadId(nextSubId);
      setOlderRows([]);
      setLiveRows([]);
      setOlderCursor(null);
      setActiveThinking(null);
      setLoadingInitial(true);
      setError(null);
      initializedOlderCursorRef.current = false;
      stickyBottomRef.current = true;
    },
    [token, rootThreadId, selectedSubthreadId],
  );

  const toggleTheme = useCallback(() => {
    setThemeMode((prev) => {
      const next: ThemeMode =
        prev === "system" ? "light" : prev === "light" ? "dark" : "system";
      try {
        if (next === "system") {
          localStorage.removeItem("bb-share-theme");
        } else {
          localStorage.setItem("bb-share-theme", next);
        }
      } catch {}
      return next;
    });
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickyBottomRef.current = true;
    setShowJumpBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 96;
    stickyBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && el.scrollHeight > el.clientHeight + 200);
  }, []);

  const applySnapshot = useCallback(
    (payload: {
      share: PublicSharePolicy;
      rootThreadId: string;
      thread: PublicThreadMeta;
      subthreads: PublicSubthreadNode[];
      workflows?: Record<string, PublicWorkflowRun>;
      timeline: SharedThreadPayload["timeline"];
    }) => {
      setShare(payload.share);
      setRootThreadId(payload.rootThreadId);
      setThread(payload.thread);
      setSubthreads(payload.subthreads);
      if (payload.workflows) {
        setWorkflows(payload.workflows);
      }
      setLiveRows(payload.timeline.rows);
      setActiveThinking(payload.timeline.activeThinking);
      if (!initializedOlderCursorRef.current) {
        setOlderCursor(payload.timeline.olderCursor);
        initializedOlderCursorRef.current = true;
      }
      document.title = `${formatThreadTitle(payload.thread.title)} · bb`;
    },
    [],
  );

  useEffect(() => {
    if (!token) {
      setError("Missing share token in URL.");
      setLoadingInitial(false);
      return;
    }

    let cancelled = false;
    initializedOlderCursorRef.current = false;
    const params = new URLSearchParams();
    if (selectedSubthreadId) {
      params.set("thread", selectedSubthreadId);
    }
    const qs = params.toString();

    void fetch(`/s/${encodeURIComponent(token)}/api/thread${qs ? `?${qs}` : ""}`)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(
            res.status === 404 || res.status === 403
              ? "This share link or sub-thread does not exist, has expired, or was revoked."
              : `Could not load thread (${res.status})`,
          );
        }
        return (await res.json()) as SharedThreadPayload;
      })
      .then((data) => {
        if (cancelled) return;
        applySnapshot(data);
        setError(null);
        setLoadingInitial(false);
        requestAnimationFrame(() => scrollToBottom("instant"));
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoadingInitial(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token, selectedSubthreadId, applySnapshot, scrollToBottom]);

  useEffect(() => {
    if (!token) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let retryMs = 700;

    setConnStatus("connecting");

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const qs = selectedSubthreadId
        ? `?thread=${encodeURIComponent(selectedSubthreadId)}`
        : "";
      const wsUrl = `${proto}//${window.location.host}/s/${encodeURIComponent(token)}/ws${qs}`;
      socket = new WebSocket(wsUrl);

      socket.onopen = () => {
        retryMs = 700;
        setConnStatus("live");
        pingTimer = window.setInterval(() => {
          if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping" }));
          }
        }, 20_000);
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as ViewerWsMessage;
          if (msg.type === "snapshot") {
            applySnapshot(msg);
            setLoadingInitial(false);
            setError(null);
          } else if (msg.type === "revoked") {
            setConnStatus("revoked");
            setRevokedReason(msg.reason);
            disposed = true;
          }
        } catch {}
      };

      socket.onclose = (event) => {
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (event.code === 4403 || event.code === 4404) {
          setConnStatus("revoked");
          setRevokedReason(event.reason || "This share link is no longer active");
          disposed = true;
          return;
        }
        if (!disposed) {
          setConnStatus("reconnecting");
          const wait = retryMs;
          retryMs = Math.min(retryMs * 2, 10_000);
          reconnectTimer = window.setTimeout(connect, wait);
        }
      };

      socket.onerror = () => {
        try {
          socket?.close();
        } catch {}
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      if (pingTimer !== null) clearInterval(pingTimer);
      try {
        socket?.close();
      } catch {}
    };
  }, [token, selectedSubthreadId, applySnapshot]);

  useEffect(() => {
    if (stickyBottomRef.current) {
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [rows, activeThinking]);

  const loadOlder = useCallback(async () => {
    if (!token || !olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    const el = scrollRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;

    try {
      const params = new URLSearchParams({
        beforeAnchorSeq: String(olderCursor.anchorSeq),
        beforeAnchorId: olderCursor.anchorId,
      });
      if (selectedSubthreadId) {
        params.set("thread", selectedSubthreadId);
      }
      const res = await fetch(
        `/s/${encodeURIComponent(token)}/api/thread?${params.toString()}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as SharedThreadPayload;
      setOlderRows((prev) => {
        const existingIds = new Set(prev.map((r) => r.id));
        const fresh = data.timeline.rows.filter((r) => !existingIds.has(r.id));
        return [...fresh, ...prev];
      });
      setOlderCursor(data.timeline.olderCursor);

      requestAnimationFrame(() => {
        if (el) {
          const delta = el.scrollHeight - prevScrollHeight;
          el.scrollTop += delta;
        }
      });
    } catch {} finally {
      setLoadingOlder(false);
    }
  }, [token, selectedSubthreadId, olderCursor, loadingOlder]);

  const effectiveShowTools = Boolean(share?.showTools && localShowTools);
  const effectiveShowThinking = Boolean(
    share?.showThinking && localShowThinking,
  );
  const exportHref = useMemo(() => {
    if (!token) return null;
    const params = new URLSearchParams();
    if (selectedSubthreadId) params.set("thread", selectedSubthreadId);
    if (!effectiveShowTools) params.set("tools", "0");
    if (!effectiveShowThinking) params.set("thinking", "0");
    const qs = params.toString();
    return `/s/${encodeURIComponent(token)}/export.md${qs ? `?${qs}` : ""}`;
  }, [token, selectedSubthreadId, effectiveShowTools, effectiveShowThinking]);

  const isWorking =
    thread?.status === "active" ||
    thread?.runtimeStatus === "running" ||
    activeThinking !== null;

  const canWrite = Boolean(share?.allowWrite && !revokedReason);
  const isRootThread =
    selectedSubthreadId === null ||
    (rootThreadId !== null && activeThreadId === rootThreadId);
  const isWriteUnlocked = canWrite && writeSession !== null;

  const lockWriteSession = useCallback(() => {
    setWriteSession(null);
    setUnlockModalOpen(false);
    setPassphraseInput("");
    setUnlockError(null);
    setSendError(null);
    if (token) {
      saveStoredWriteSession(token, null);
    }
  }, [token]);

  useEffect(() => {
    if (share && !share.allowWrite) {
      lockWriteSession();
    }
  }, [share, lockWriteSession]);

  useEffect(() => {
    if (!writeSession) return;
    const remaining = writeSession.expiresAt - Date.now();
    if (remaining <= 0) {
      lockWriteSession();
      return;
    }
    const timer = window.setTimeout(() => {
      lockWriteSession();
    }, remaining);
    return () => clearTimeout(timer);
  }, [writeSession, lockWriteSession]);

  useEffect(() => {
    return () => {
      if (sendNoticeTimerRef.current !== null) {
        clearTimeout(sendNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draftText, isWriteUnlocked, isRootThread]);

  const handleUnlockSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!token || unlocking) return;
      if (passphraseInput.length === 0) {
        setUnlockError("Enter your write passphrase.");
        return;
      }
      setUnlocking(true);
      setUnlockError(null);
      try {
        const res = await fetch(
          `/s/${encodeURIComponent(token)}/api/write/unlock`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ passphrase: passphraseInput }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          sessionToken?: string;
          expiresAt?: number;
          error?: string;
          remainingAttempts?: number;
        };
        if (!res.ok || !body.sessionToken || !body.expiresAt) {
          const suffix =
            res.status === 401 && typeof body.remainingAttempts === "number"
              ? ` (${body.remainingAttempts} attempt${body.remainingAttempts === 1 ? "" : "s"} left)`
              : "";
          setUnlockError((body.error ?? `Unlock failed (${res.status})`) + suffix);
          return;
        }
        const nextSession: WriteSession = {
          sessionToken: body.sessionToken,
          expiresAt: body.expiresAt,
        };
        setWriteSession(nextSession);
        saveStoredWriteSession(token, nextSession);
        setPassphraseInput("");
        setUnlockError(null);
        setUnlockModalOpen(false);
        setSendError(null);
        requestAnimationFrame(() => textareaRef.current?.focus());
      } catch (cause) {
        setUnlockError(
          cause instanceof Error ? cause.message : "Network error while unlocking",
        );
      } finally {
        setUnlocking(false);
      }
    },
    [token, unlocking, passphraseInput],
  );

  const handleSendMessage = useCallback(async () => {
    if (!token || !writeSession || !canWrite || !isRootThread || sendingMessage) {
      return;
    }
    const text = draftText.trim();
    if (!text) return;

    setSendingMessage(true);
    setSendError(null);
    setSendNotice(null);
    try {
      const res = await fetch(
        `/s/${encodeURIComponent(token)}/api/write/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${writeSession.sessionToken}`,
          },
          body: JSON.stringify({ text }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        delivery?: "sent" | "queued";
        error?: string;
      };

      if (res.status === 401) {
        setWriteSession(null);
        saveStoredWriteSession(token, null);
        setUnlockError(
          body.error ?? "Write session expired — unlock again to send.",
        );
        setUnlockModalOpen(true);
        return;
      }

      if (res.status === 403) {
        setSendError(body.error ?? "Writing is disabled for this share.");
        return;
      }

      if (!res.ok) {
        setSendError(body.error ?? `Could not send message (${res.status})`);
        return;
      }

      setDraftText("");
      const notice =
        body.delivery === "queued"
          ? "Queued — will run when current turn finishes"
          : "Sent";
      setSendNotice(notice);
      if (sendNoticeTimerRef.current !== null) {
        clearTimeout(sendNoticeTimerRef.current);
      }
      sendNoticeTimerRef.current = window.setTimeout(() => {
        setSendNotice(null);
      }, 2500);
      requestAnimationFrame(() => scrollToBottom("smooth"));
    } catch (cause) {
      setSendError(
        cause instanceof Error ? cause.message : "Network error while sending",
      );
    } finally {
      setSendingMessage(false);
    }
  }, [
    token,
    writeSession,
    canWrite,
    isRootThread,
    sendingMessage,
    draftText,
    scrollToBottom,
  ]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing
      ) {
        event.preventDefault();
        void handleSendMessage();
      }
    },
    [handleSendMessage],
  );

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="sticky top-0 z-20 flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border-seam bg-[var(--surface-scrim)] px-4 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2">
          {hasSubthreads ? (
            <button
              type="button"
              title="Toggle sub-threads sidebar"
              onClick={() => {
                if (window.innerWidth < 1024) {
                  setMobileSidebarOpen((v) => !v);
                } else {
                  setSidebarOpen((v) => !v);
                }
              }}
              className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
                sidebarOpen
                  ? "border-border bg-secondary text-foreground"
                  : "border-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              <GitBranch className="size-3.5" />
              <span className="font-mono text-[11px]">
                {subthreads.length - 1}
              </span>
            </button>
          ) : null}

          {isWriteUnlocked && isRootThread ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-seam bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] font-medium text-warning-text">
              <LockOpen className="size-3" />
              <span className="hidden xs:inline sm:inline">write</span>
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-seam bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
              <Eye className="size-3" />
              <span className="hidden xs:inline sm:inline">read-only</span>
            </span>
          )}
          <h1 className="truncate text-sm font-medium text-foreground">
            {thread ? formatThreadTitle(thread.title) : "Shared Thread"}
          </h1>
          {thread?.model ? (
            <span className="hidden shrink-0 rounded-md bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] text-subtle-foreground md:inline">
              {thread.model}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {connStatus === "live" ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2 py-0.5 text-xs text-muted-foreground">
              <span className="size-1.5 animate-pulse rounded-full bg-success" />
              <span className="hidden sm:inline">Live</span>
            </span>
          ) : connStatus === "reconnecting" ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2 py-0.5 text-xs text-warning-text">
              <WifiOff className="size-3" />
              <span className="hidden sm:inline">Reconnecting</span>
            </span>
          ) : connStatus === "revoked" ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2 py-0.5 text-xs text-destructive-text">
              Disconnected
            </span>
          ) : null}

          {share?.showTools ? (
            <button
              type="button"
              title={
                localShowTools
                  ? "Hide tool calls & diffs"
                  : "Show tool calls & diffs"
              }
              onClick={() => setLocalShowTools((v) => !v)}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors ${
                localShowTools
                  ? "border-border bg-secondary text-foreground"
                  : "border-transparent text-subtle-foreground hover:bg-state-hover"
              }`}
            >
              <Wrench className="size-3" />
              <span className="hidden sm:inline">Tools</span>
            </button>
          ) : null}

          {share?.showThinking ? (
            <button
              type="button"
              title={localShowThinking ? "Hide thinking" : "Show thinking"}
              onClick={() => setLocalShowThinking((v) => !v)}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors ${
                localShowThinking
                  ? "border-border bg-secondary text-foreground"
                  : "border-transparent text-subtle-foreground hover:bg-state-hover"
              }`}
            >
              <Brain className="size-3" />
              <span className="hidden sm:inline">Thinking</span>
            </button>
          ) : null}

          {canWrite ? (
            isWriteUnlocked ? (
              <button
                type="button"
                title="Lock writing and return to read-only"
                onClick={lockWriteSession}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-secondary px-2 text-xs text-warning-text transition-colors hover:bg-state-hover"
              >
                <LockOpen className="size-3" />
                <span className="hidden sm:inline">Lock</span>
              </button>
            ) : (
              <button
                type="button"
                title="Unlock writing with your passphrase"
                onClick={() => {
                  setUnlockError(null);
                  setUnlockModalOpen(true);
                }}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-transparent px-2 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
              >
                <Lock className="size-3" />
                <span className="hidden sm:inline">Unlock</span>
              </button>
            )
          ) : null}

          {exportHref && thread ? (
            <a
              href={exportHref}
              download
              title="Export transcript as Markdown (.md)"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-transparent px-2 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <Download className="size-3.5" />
              <span className="hidden sm:inline">.md</span>
            </a>
          ) : null}

          <button
            type="button"
            aria-label={`Theme: ${themeMode}`}
            title={`Theme: ${themeMode === "system" ? "System" : themeMode === "light" ? "Light" : "Dark"} (click to switch)`}
            onClick={toggleTheme}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            {themeMode === "system" ? (
              <Monitor className="size-3.5" />
            ) : themeMode === "dark" ? (
              <Moon className="size-3.5" />
            ) : (
              <Sun className="size-3.5" />
            )}
          </button>
        </div>
      </header>

      {revokedReason ? (
        <div className="border-b border-border-seam bg-[color-mix(in_oklab,var(--destructive)_10%,transparent)] px-4 py-2 text-center text-xs text-destructive-text">
          {revokedReason}. Live updates have stopped.
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1">
        {hasSubthreads && sidebarOpen && rootThreadId ? (
          <div className="hidden h-full lg:block">
            <SubthreadSidebar
              nodes={subthreads}
              rootThreadId={rootThreadId}
              activeThreadId={activeThreadId}
              onSelectThread={handleSelectThread}
            />
          </div>
        ) : null}

        {hasSubthreads && mobileSidebarOpen && rootThreadId ? (
          <div
            className="fixed inset-0 z-40 flex bg-black/40 lg:hidden"
            onClick={() => setMobileSidebarOpen(false)}
          >
            <div
              className="h-full bg-background shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <SubthreadSidebar
                nodes={subthreads}
                rootThreadId={rootThreadId}
                activeThreadId={activeThreadId}
                onSelectThread={handleSelectThread}
                onCloseMobile={() => setMobileSidebarOpen(false)}
              />
            </div>
          </div>
        ) : null}

        <div className="relative flex min-w-0 flex-1 flex-col">
          <main
            ref={scrollRef}
            onScroll={handleScroll}
            className="relative flex-1 overflow-y-auto"
          >
            <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-6 sm:px-6">
              {hasSubthreads && rootThreadId ? (
                <SubthreadBreadcrumb
                  nodes={subthreads}
                  rootThreadId={rootThreadId}
                  activeThreadId={activeThreadId}
                  onSelectThread={handleSelectThread}
                />
              ) : null}

              {loadingInitial ? (
                <div className="flex items-center justify-center gap-2 py-20 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  Loading conversation…
                </div>
              ) : error ? (
                <div className="mx-auto my-16 max-w-md rounded-xl border border-border bg-card p-6 text-center">
                  <p className="text-sm font-medium text-foreground">
                    Unable to open shared chat
                  </p>
                  <p className="mt-1.5 text-xs text-muted-foreground">{error}</p>
                </div>
              ) : (
                <>
                  {olderCursor ? (
                    <div className="mb-6 flex justify-center">
                      <button
                        type="button"
                        disabled={loadingOlder}
                        onClick={() => void loadOlder()}
                        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-50"
                      >
                        {loadingOlder ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <ChevronUp className="size-3.5" />
                        )}
                        {loadingOlder ? "Loading…" : "Load older messages"}
                      </button>
                    </div>
                  ) : null}

                  {rows.length === 0 ? (
                    <p className="py-16 text-center text-sm text-muted-foreground">
                      This conversation has no messages yet.
                    </p>
                  ) : (
                    rows.map((row) => (
                      <TimelineRowView
                        key={row.id}
                        row={row}
                        token={token!}
                        activeThreadId={activeThreadId}
                        showTools={effectiveShowTools}
                        showThinking={effectiveShowThinking}
                        subthreadTitles={subthreadTitles}
                        workflows={workflows}
                        onSelectThread={handleSelectThread}
                        onSelectImage={setLightboxUrl}
                      />
                    ))
                  )}

                  {isWorking ? (
                    <div className="mt-4 rounded-lg border border-border-seam bg-surface-recessed px-3.5 py-2.5 text-xs text-muted-foreground">
                      <div className="flex items-center gap-2">
                        <Loader2 className="size-3.5 animate-spin text-timeline-accent" />
                        <span className="font-medium text-foreground">
                          {activeThinking ? "Thinking…" : "Working…"}
                        </span>
                      </div>
                      {effectiveShowThinking &&
                      activeThinking?.text &&
                      activeThinking.text.trim() !== "" ? (
                        <p className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-subtle-foreground">
                          {activeThinking.text}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </main>

          {isWriteUnlocked ? (
            <div className="shrink-0 border-t border-border-seam bg-[var(--surface-scrim)] px-4 py-3 backdrop-blur-sm sm:px-6">
              <div className="mx-auto w-full max-w-3xl">
                {!isRootThread && rootThreadId ? (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-recessed px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      Viewing a sub-thread — writing is only allowed on the root
                      thread.
                    </span>
                    <button
                      type="button"
                      onClick={() => handleSelectThread(rootThreadId)}
                      className="shrink-0 cursor-pointer rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-state-hover"
                    >
                      Go to root thread
                    </button>
                  </div>
                ) : (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSendMessage();
                    }}
                    className="space-y-1.5"
                  >
                    <div className="flex items-end gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-xs focus-within:border-foreground/40">
                      <textarea
                        ref={textareaRef}
                        rows={1}
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={handleComposerKeyDown}
                        disabled={sendingMessage}
                        placeholder={
                          isWorking
                            ? "Agent is working — message will be queued… (Enter to send)"
                            : "Message the agent… (Enter to send, Shift+Enter for newline)"
                        }
                        className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent text-sm leading-relaxed text-foreground placeholder:text-subtle-foreground focus:outline-none disabled:opacity-60"
                      />
                      <button
                        type="submit"
                        disabled={sendingMessage || draftText.trim().length === 0}
                        aria-label="Send message"
                        className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-foreground text-background transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        {sendingMessage ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <SendHorizontal className="size-4" />
                        )}
                      </button>
                    </div>
                    {sendError ? (
                      <p role="alert" className="text-xs text-destructive-text">
                        {sendError}
                      </p>
                    ) : sendNotice ? (
                      <p className="text-xs text-muted-foreground">{sendNotice}</p>
                    ) : null}
                  </form>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {showJumpBottom ? (
        <button
          type="button"
          onClick={() => scrollToBottom("smooth")}
          className={`fixed right-5 z-20 inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-md transition-colors hover:bg-state-hover ${
            isWriteUnlocked ? "bottom-24" : "bottom-5"
          }`}
        >
          <ArrowDown className="size-3.5" />
          Latest
        </button>
      ) : null}

      {unlockModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlock-write-heading"
          onClick={() => {
            if (!unlocking) setUnlockModalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lock className="size-4 text-muted-foreground" />
                <h2
                  id="unlock-write-heading"
                  className="text-sm font-semibold text-foreground"
                >
                  Unlock writing
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close unlock dialog"
                onClick={() => setUnlockModalOpen(false)}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground">
              Enter your personal BB Share write passphrase to send messages to
              this root thread from this browser tab.
            </p>
            <form
              onSubmit={(e) => void handleUnlockSubmit(e)}
              className="mt-4 space-y-3"
            >
              <input
                type="password"
                autoFocus
                autoComplete="current-password"
                value={passphraseInput}
                onChange={(e) => setPassphraseInput(e.target.value)}
                placeholder="Write passphrase"
                className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-subtle-foreground focus:border-foreground/50 focus:outline-none"
              />
              {unlockError ? (
                <p role="alert" className="text-xs text-destructive-text">
                  {unlockError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={unlocking}
                  onClick={() => setUnlockModalOpen(false)}
                  className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-border px-3 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={unlocking || passphraseInput.length === 0}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {unlocking ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <LockOpen className="size-3.5" />
                  )}
                  {unlocking ? "Unlocking…" : "Unlock"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {lightboxUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
        >
          <button
            type="button"
            aria-label="Close image preview"
            onClick={() => setLightboxUrl(null)}
            className="absolute right-4 top-4 inline-flex size-9 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
          >
            <X className="size-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="Attachment preview"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
          />
        </div>
      ) : null}
    </div>
  );
}
