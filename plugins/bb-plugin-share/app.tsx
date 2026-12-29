import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_copyToClipboard,
  experimental_saveFile,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  ShareDefaults,
  ShareStatus,
  ShareSummary,
  rpcContract,
} from "./server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const SHARES_CHANGED = "shares-changed";

interface ShareDialogTarget {
  threadId: string;
}

type DialogListener = (target: ShareDialogTarget | null) => void;
const dialogListeners = new Set<DialogListener>();

function openShareDialog(target: ShareDialogTarget): void {
  for (const listener of dialogListeners) {
    listener(target);
  }
}

const EXPIRY_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  ms: number | null;
}> = [
  { id: "never", label: "No expiry", ms: null },
  { id: "24h", label: "24 hours", ms: 24 * 60 * 60 * 1000 },
  { id: "7d", label: "7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "30d", label: "30 days", ms: 30 * 24 * 60 * 60 * 1000 },
];

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function formatExpiry(expiresAt: number | null): string | null {
  if (expiresAt === null) return null;
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) return "expired";
  const hours = Math.ceil(remainingMs / (60 * 60 * 1000));
  if (hours < 48) return `expires in ${hours}h`;
  return `expires in ${Math.ceil(hours / 24)}d`;
}

async function copyShareUrl(url: string): Promise<void> {
  const ok = await experimental_copyToClipboard({ text: url });
  if (ok) {
    toast.success("Share link copied to clipboard");
  } else {
    toast.error("Could not copy link to clipboard");
  }
}

function useThreadShareMap(
  threadIds: readonly string[],
): ReadonlyMap<string, ShareSummary[]> {
  const rpc = useRpc<typeof rpcContract>();
  const [byThread, setByThread] = useState<ReadonlyMap<string, ShareSummary[]>>(
    () => new Map(),
  );
  const key = useMemo(() => threadIds.join(","), [threadIds]);

  const refresh = useCallback(() => {
    if (threadIds.length === 0) {
      setByThread(new Map());
      return;
    }
    void rpc
      .call("shares_by_threads", { threadIds: [...threadIds] })
      .then((res) => {
        const next = new Map<string, ShareSummary[]>();
        for (const [id, list] of Object.entries(res.byThread)) {
          if (list.length > 0) next.set(id, list);
        }
        setByThread(next);
      })
      .catch(() => {});
  }, [rpc, key]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime(SHARES_CHANGED, refresh);
  const connState = useRealtimeConnectionState();
  useEffect(() => {
    if (connState === "connected") refresh();
  }, [connState, refresh]);

  return byThread;
}

function ToggleField({
  checked,
  label,
  description,
  onCheckedChange,
}: {
  checked: boolean;
  label: string;
  description?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm">
      <Checkbox
        className="mt-0.5"
        checked={checked}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-foreground">{label}</span>
        {description ? (
          <span className="block text-xs text-muted-foreground">
            {description}
          </span>
        ) : null}
      </span>
    </label>
  );
}

function ShareLinkCard({
  share,
  writeReady = false,
  onToggleOption,
  onRevoke,
  onOpenExternal,
  onOpenThread,
}: {
  share: ShareSummary;
  writeReady?: boolean;
  onToggleOption?: (
    share: ShareSummary,
    patch: Partial<
      Pick<
        ShareSummary,
        | "showTools"
        | "showThinking"
        | "maskLocalPaths"
        | "showAttachments"
        | "includeSubthreads"
        | "allowWrite"
      >
    >,
  ) => void;
  onRevoke: (token: string) => void;
  onOpenExternal: (url: string) => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const expiry = formatExpiry(share.expiresAt);
  const heading = share.titleOverride ?? share.threadTitle ?? share.threadId;

  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {onOpenThread ? (
            <button
              type="button"
              onClick={() => onOpenThread(share.threadId)}
              className="block max-w-full truncate text-left text-sm font-medium text-foreground hover:underline"
            >
              {heading}
            </button>
          ) : null}
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              {share.url}
            </code>
            {share.allowWrite ? (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
                  writeReady
                    ? "bg-surface-attention text-warning-text"
                    : "bg-surface-recessed text-muted-foreground",
                )}
              >
                <Icon name="Lock" className="size-3" />
                {writeReady ? "Write enabled" : "Write paused"}
              </span>
            ) : null}
            {share.activeViewers > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-surface-recessed px-2 py-0.5 text-xs font-medium text-success-foreground">
                <span className="size-1.5 rounded-full bg-success" />
                {share.activeViewers} live
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Created {formatRelativeTime(share.createdAt)}
            {expiry ? ` · ${expiry}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="Copy share link"
            onClick={() => void copyShareUrl(share.url)}
          >
            <Icon name="Copy" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="Open in browser"
            onClick={() => onOpenExternal(share.url)}
          >
            <Icon name="ExternalLink" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground hover:text-destructive-text"
            aria-label="Revoke share link"
            onClick={() => onRevoke(share.token)}
          >
            <Icon name="Trash2" className="size-3.5" />
          </Button>
        </div>
      </div>

      {onToggleOption ? (
        <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border-hairline pt-2.5">
          {(
            [
              ["showTools", "Tools & diffs"],
              ["showThinking", "Thinking"],
              ["maskLocalPaths", "Mask paths"],
              ["showAttachments", "Images"],
              ["includeSubthreads", "Sub-threads"],
            ] as const
          ).map(([field, label]) => {
            const active = share[field];
            return (
              <button
                key={field}
                type="button"
                onClick={() => onToggleOption(share, { [field]: !active })}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-xs transition-colors",
                  active
                    ? "border-border bg-secondary text-foreground"
                    : "border-transparent bg-transparent text-muted-foreground hover:bg-state-hover",
                )}
              >
                {active ? "✓ " : ""}
                {label}
              </button>
            );
          })}
          <button
            type="button"
            disabled={!share.allowWrite && !writeReady}
            title={
              !share.allowWrite && !writeReady
                ? "Enable master switch and set a write passphrase in Share settings first"
                : share.allowWrite
                  ? "Disable writing and return this link to read-only"
                  : "Allow passphrase-unlocked text messages on this root thread"
            }
            onClick={() =>
              onToggleOption(share, { allowWrite: !share.allowWrite })
            }
            className={cn(
              "rounded-md border px-2 py-0.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45",
              share.allowWrite
                ? "border-border bg-surface-attention font-medium text-warning-text"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-state-hover",
            )}
          >
            {share.allowWrite ? "✓ " : ""}
            Allow writing
          </button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {share.showTools ? <span>Tools</span> : <span>No tools</span>}
          <span>·</span>
          {share.showThinking ? <span>Thinking</span> : <span>No thinking</span>}
          <span>·</span>
          {share.maskLocalPaths ? <span>Paths masked</span> : <span>Raw paths</span>}
          <span>·</span>
          {share.includeSubthreads ? <span>Sub-threads</span> : <span>No sub-threads</span>}
          <span>·</span>
          {share.allowWrite ? (
            <span className="text-warning-text">Write enabled</span>
          ) : (
            <span>Read-only</span>
          )}
        </div>
      )}
    </div>
  );
}

function ShareThreadDialogOverlay() {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [target, setTarget] = useState<ShareDialogTarget | null>(null);
  const [threadTitle, setThreadTitle] = useState<string | null>(null);
  const [shares, setShares] = useState<ShareSummary[]>([]);
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [exporting, setExporting] = useState(false);

  const [showTools, setShowTools] = useState(true);
  const [showThinking, setShowThinking] = useState(true);
  const [maskLocalPaths, setMaskLocalPaths] = useState(true);
  const [showAttachments, setShowAttachments] = useState(true);
  const [includeSubthreads, setIncludeSubthreads] = useState(true);
  const [allowWrite, setAllowWrite] = useState(false);
  const [titleOverride, setTitleOverride] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [expiryId, setExpiryId] = useState("never");
  const [error, setError] = useState<string | null>(null);

  const writeReady = Boolean(
    status?.writeEnabled && status?.writeSecret.configured,
  );

  useEffect(() => {
    const listener: DialogListener = (next) => {
      setTarget(next);
      setThreadTitle(null);
      setError(null);
      setAllowWrite(false);
      setTitleOverride("");
      setCustomSlug("");
      setExpiryId("never");
    };
    dialogListeners.add(listener);
    return () => {
      dialogListeners.delete(listener);
    };
  }, []);

  const loadData = useCallback(
    async (threadId: string, applyDefaults: boolean) => {
      setLoading(true);
      try {
        const [listRes, statusRes] = await Promise.all([
          rpc.call("shares_list", { threadId }),
          rpc.call("shares_status"),
        ]);
        setShares(listRes.shares);
        setStatus(statusRes);
        if (applyDefaults) {
          const d: ShareDefaults = statusRes.defaults;
          setShowTools(d.showTools);
          setShowThinking(d.showThinking);
          setMaskLocalPaths(d.maskLocalPaths);
          setShowAttachments(d.showAttachments);
          setIncludeSubthreads(d.includeSubthreads);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    },
    [rpc],
  );

  useEffect(() => {
    if (target !== null) {
      void loadData(target.threadId, true);
      void sdk.threads
        .get({ threadId: target.threadId })
        .then((t) => setThreadTitle(t.title ?? null))
        .catch(() => {});
    }
  }, [target, loadData, sdk]);

  useRealtime(SHARES_CHANGED, () => {
    if (target !== null) {
      void loadData(target.threadId, false);
    }
  });

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (target === null || creating) return;
    setCreating(true);
    setError(null);
    try {
      const preset = EXPIRY_PRESETS.find((p) => p.id === expiryId);
      const created = await rpc.call("shares_create", {
        threadId: target.threadId,
        showTools,
        showThinking,
        maskLocalPaths,
        showAttachments,
        includeSubthreads,
        allowWrite: writeReady && allowWrite,
        titleOverride: titleOverride.trim() === "" ? null : titleOverride.trim(),
        customSlug: customSlug.trim() === "" ? null : customSlug.trim(),
        expiresInMs: preset?.ms ?? null,
      });
      setAllowWrite(false);
      setTitleOverride("");
      setCustomSlug("");
      await copyShareUrl(created.url);
      await loadData(target.threadId, false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };

  const handleToggleOption = async (
    share: ShareSummary,
    patch: Partial<
      Pick<
        ShareSummary,
        | "showTools"
        | "showThinking"
        | "maskLocalPaths"
        | "showAttachments"
        | "includeSubthreads"
        | "allowWrite"
      >
    >,
  ) => {
    try {
      await rpc.call("shares_update", { token: share.token, ...patch });
      if (target !== null) {
        await loadData(target.threadId, false);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleRevoke = async (token: string) => {
    try {
      await rpc.call("shares_revoke", { token });
      toast.success("Share link revoked");
      if (target !== null) {
        await loadData(target.threadId, false);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleExportMarkdown = async () => {
    if (target === null || exporting) return;
    setExporting(true);
    try {
      const result = await rpc.call("shares_export_markdown", {
        threadId: target.threadId,
        showTools,
        showThinking,
        maskLocalPaths,
        includeSubthreads,
        titleOverride: titleOverride.trim() === "" ? null : titleOverride.trim(),
      });
      const blob = new Blob([result.markdown], {
        type: "text/markdown;charset=utf-8",
      });
      await experimental_saveFile({ fileName: result.filename, blob });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) setTarget(null);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Share live read-only chat</DialogTitle>
          <DialogDescription>
            {threadTitle
              ? `Create or manage live read-only links for “${threadTitle}”.`
              : "Create a live read-only link served on your dedicated share port."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {status && !status.running ? (
            <div className="rounded-md border border-border bg-surface-attention px-3 py-2 text-xs text-foreground">
              The read-only viewer server is currently stopped. Check plugin
              settings or logs.
            </div>
          ) : null}

          {shares.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                Active links ({shares.length})
              </p>
              <div className="space-y-2">
                {shares.map((share) => (
                  <ShareLinkCard
                    key={share.token}
                    share={share}
                    writeReady={writeReady}
                    onToggleOption={(s, patch) =>
                      void handleToggleOption(s, patch)
                    }
                    onRevoke={(token) => void handleRevoke(token)}
                    onOpenExternal={(url) => void navigate.openUrl(url)}
                  />
                ))}
              </div>
            </div>
          ) : loading ? (
            <p className="text-xs text-muted-foreground">Loading share links…</p>
          ) : null}

          <form
            onSubmit={(e) => void handleCreate(e)}
            className="space-y-3 rounded-lg border border-border bg-surface-recessed p-3.5"
          >
            <p className="text-xs font-medium text-foreground">
              New live read-only link
            </p>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <ToggleField
                checked={showTools}
                label="Tool calls & diffs"
                description="Show commands, searches & code diffs"
                onCheckedChange={setShowTools}
              />
              <ToggleField
                checked={showThinking}
                label="Reasoning / thinking"
                description="Show model thinking blocks"
                onCheckedChange={setShowThinking}
              />
              <ToggleField
                checked={maskLocalPaths}
                label="Mask local paths"
                description="Replace /Users/... with ~"
                onCheckedChange={setMaskLocalPaths}
              />
              <ToggleField
                checked={showAttachments}
                label="Image attachments"
                description="Allow images attached in this chat"
                onCheckedChange={setShowAttachments}
              />
              <ToggleField
                checked={includeSubthreads}
                label="Sub-threads"
                description="Let viewers browse child & worker threads"
                onCheckedChange={setIncludeSubthreads}
              />
              {writeReady ? (
                <ToggleField
                  checked={allowWrite}
                  label="Allow writing (passphrase)"
                  description="Off by default; unlocks text replies on root thread"
                  onCheckedChange={setAllowWrite}
                />
              ) : null}
            </div>

            {!writeReady ? (
              <p className="text-xs text-muted-foreground">
                Writing is disabled by default. To allow passphrase-protected
                replies on a link, turn on the master switch and set a write
                passphrase in Settings → Plugins → Share.
              </p>
            ) : null}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">
                  Custom title (optional)
                </label>
                <Input
                  value={titleOverride}
                  onChange={(e) => setTitleOverride(e.target.value)}
                  placeholder="Keep thread title"
                  className="h-8 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">
                  Custom slug (optional)
                </label>
                <Input
                  value={customSlug}
                  onChange={(e) => setCustomSlug(e.target.value)}
                  placeholder="Random secret token"
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>

            <div>
              <span className="mb-1 block text-xs text-muted-foreground">
                Expiration
              </span>
              <div className="flex flex-wrap gap-1.5">
                {EXPIRY_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setExpiryId(preset.id)}
                    className={cn(
                      "rounded-md border px-2.5 py-1 text-xs transition-colors",
                      expiryId === preset.id
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-state-hover",
                    )}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive-text">
                {error}
              </p>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={exporting}
                onClick={() => void handleExportMarkdown()}
              >
                <Icon name="FileText" className="size-3.5" />
                {exporting ? "Exporting…" : "Export .md"}
              </Button>
              <Button type="submit" size="sm" disabled={creating}>
                <Icon name="Link" className="size-3.5" />
                {creating ? "Creating…" : "Create & copy link"}
              </Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SharesSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [shares, setShares] = useState<ShareSummary[] | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [savingSecret, setSavingSecret] = useState(false);
  const [clearingSecret, setClearingSecret] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);

  const loadAll = useCallback(() => {
    void Promise.all([
      rpc.call("shares_status"),
      rpc.call("shares_list", { includeRevoked: false }),
    ])
      .then(([s, l]) => {
        setStatus(s);
        setShares(l.shares);
      })
      .catch(() => {});
  }, [rpc]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useRealtime(SHARES_CHANGED, loadAll);

  const handleToggleOption = async (
    share: ShareSummary,
    patch: Partial<
      Pick<
        ShareSummary,
        | "showTools"
        | "showThinking"
        | "maskLocalPaths"
        | "showAttachments"
        | "includeSubthreads"
        | "allowWrite"
      >
    >,
  ) => {
    try {
      await rpc.call("shares_update", { token: share.token, ...patch });
      loadAll();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleRevoke = async (token: string) => {
    try {
      await rpc.call("shares_revoke", { token });
      toast.success("Share link revoked");
      loadAll();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleSaveSecret = async (event: FormEvent) => {
    event.preventDefault();
    if (savingSecret) return;
    setSecretError(null);
    if (passphrase.length < 6) {
      setSecretError("Passphrase must be at least 6 characters.");
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setSecretError("Passphrases do not match.");
      return;
    }
    setSavingSecret(true);
    try {
      await rpc.call("shares_write_secret_set", { passphrase });
      setPassphrase("");
      setConfirmPassphrase("");
      toast.success(
        "Write passphrase saved. Previous browser write sessions were invalidated.",
      );
      loadAll();
    } catch (cause) {
      setSecretError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingSecret(false);
    }
  };

  const handleClearSecret = async () => {
    if (clearingSecret) return;
    setClearingSecret(true);
    setSecretError(null);
    try {
      await rpc.call("shares_write_secret_clear", null);
      toast.success(
        "Write passphrase cleared. All share links are now strictly read-only.",
      );
      loadAll();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClearingSecret(false);
    }
  };

  const writeReady = Boolean(
    status?.writeEnabled && status?.writeSecret.configured,
  );

  const listenUrl = status
    ? `http://${status.bindHost}:${status.port}`
    : "http://127.0.0.1:38890";
  const publicHost = (() => {
    try {
      return new URL(status?.publicBaseUrl ?? "https://share.example.com").host;
    } catch {
      return "share.example.com";
    }
  })();

  const caddySnippet = `${publicHost} {\n  reverse_proxy ${listenUrl}\n}`;

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-card p-3.5 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "size-2 rounded-full",
                status?.running ? "bg-success" : "bg-muted-foreground",
              )}
            />
            <span className="font-medium text-foreground">
              Share viewer server: {status?.running ? "Running" : "Stopped"}
            </span>
          </div>
          <code className="rounded bg-muted px-2 py-0.5 font-mono text-xs">
            {listenUrl}
          </code>
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground">
          Active links: {shares?.length ?? 0} · Live viewers:{" "}
          {status?.totalViewers ?? 0}. Point your reverse proxy or Cloudflare
          Tunnel for <code>{publicHost}</code> strictly at{" "}
          <code>{listenUrl}</code> (never at the main BB port).
        </p>
        <div className="mt-3 rounded-md border border-border-hairline bg-surface-recessed p-2.5">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Caddy / Reverse Proxy example
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => void copyShareUrl(caddySnippet)}
            >
              <Icon name="Copy" className="size-3" />
              Copy
            </Button>
          </div>
          <pre className="overflow-x-auto font-mono text-xs text-foreground">
            {caddySnippet}
          </pre>
        </div>
      </div>

      <div className="rounded-lg border border-border bg-card p-3.5 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon name="Lock" className="size-4 text-muted-foreground" />
            <span className="font-medium text-foreground">
              Write access passphrase
            </span>
          </div>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium",
              writeReady
                ? "bg-surface-attention text-warning-text"
                : "bg-surface-recessed text-muted-foreground",
            )}
          >
            {writeReady
              ? `Ready (v${status?.writeSecret.version ?? 0})`
              : status?.writeSecret.configured
                ? `Passphrase set (v${status.writeSecret.version}) · Master switch OFF`
                : "Disabled (not configured)"}
          </span>
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground">
          All share links default to read-only. Writing requires three gates:
          the master switch above (<code>allowWriteShares</code>), this
          passphrase (stored salted scrypt-hashed in SQLite), and{" "}
          <strong>Allow writing</strong> enabled on a specific link. Rotating or
          clearing the passphrase immediately locks all open browser sessions.
        </p>

        <form
          onSubmit={(e) => void handleSaveSecret(e)}
          className="mt-3 space-y-2.5"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              type="password"
              autoComplete="new-password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={
                status?.writeSecret.configured
                  ? "New passphrase (min 6 chars)"
                  : "Set write passphrase (min 6 chars)"
              }
              className="h-8 text-xs"
            />
            <Input
              type="password"
              autoComplete="new-password"
              value={confirmPassphrase}
              onChange={(e) => setConfirmPassphrase(e.target.value)}
              placeholder="Confirm passphrase"
              className="h-8 text-xs"
            />
          </div>

          {secretError ? (
            <p role="alert" className="text-xs text-destructive-text">
              {secretError}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={savingSecret}>
              {savingSecret
                ? "Saving…"
                : status?.writeSecret.configured
                  ? "Rotate passphrase"
                  : "Set passphrase"}
            </Button>
            {status?.writeSecret.configured ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={clearingSecret}
                onClick={() => void handleClearSecret()}
              >
                {clearingSecret ? "Clearing…" : "Clear passphrase"}
              </Button>
            ) : null}
          </div>
        </form>
      </div>

      <div className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          Active shared threads
        </h4>
        {shares === null ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : shares.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
            No active share links yet. Open any thread and click{" "}
            <strong>Share</strong> in the header, or run{" "}
            <code>bb share create</code>.
          </div>
        ) : (
          <div className="space-y-2">
            {shares.map((share) => (
              <ShareLinkCard
                key={share.token}
                share={share}
                writeReady={writeReady}
                onToggleOption={(s, patch) => void handleToggleOption(s, patch)}
                onRevoke={(token) => void handleRevoke(token)}
                onOpenExternal={(url) => void navigate.openUrl(url)}
                onOpenThread={(threadId) => navigate.toThread(threadId)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "share-dialog",
    component: ShareThreadDialogOverlay,
  });

  app.slots.experimental_threadAction({
    id: "share-header",
    title: "Share read-only",
    icon: "Link",
    group: experimental_THREAD_ACTION_GROUPS.open,
    placement: "header",
    useData: ({ threadIds }) => useThreadShareMap(threadIds),
    item: ({ thread, data }) => {
      const list = data.get(thread.id);
      const count = list?.length ?? 0;
      const viewers =
        list?.reduce((sum, item) => sum + item.activeViewers, 0) ?? 0;
      const label =
        viewers > 0
          ? `Shared (${viewers} live)`
          : count > 0
            ? "Shared"
            : "Share";
      return {
        label,
        icon: count > 0 ? "Globe" : "Link",
        run: () =>
          openShareDialog({
            threadId: thread.id,
          }),
      };
    },
  });

  app.slots.experimental_threadAction({
    id: "share-menu",
    title: "Share read-only link",
    icon: "Link",
    group: experimental_THREAD_ACTION_GROUPS.open,
    order: 50,
    useData: ({ threadIds }) => useThreadShareMap(threadIds),
    item: ({ thread, data }) => {
      const list = data.get(thread.id);
      const count = list?.length ?? 0;
      return {
        label: count > 0 ? "Manage share links…" : "Share read-only link…",
        detail: count > 0 ? `${count} active` : undefined,
        icon: count > 0 ? "Globe" : "Link",
        run: () =>
          openShareDialog({
            threadId: thread.id,
          }),
      };
    },
  });

  app.slots.settingsSection({
    id: "shares",
    title: "Live shared threads",
    description:
      "Manage active read-only links and reverse-proxy setup for your public domain.",
    component: SharesSettingsSection,
  });
});
