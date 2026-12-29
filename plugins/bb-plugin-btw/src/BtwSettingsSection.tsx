import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  experimental_showErrorToast,
  experimental_useProviders,
  useRpc,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { btwRpcContract } from "./contract.js";

interface ModelOption {
  id: string;
  displayName: string;
}

export function BtwSettingsSection() {
  const { providers } = experimental_useProviders();
  const sdk = useSdk();
  const rpc = useRpc<typeof btwRpcContract>();
  const { values, isLoading } = useSettings();

  const savedProvider =
    typeof values?.providerId === "string" ? values.providerId : "";
  const savedModel = typeof values?.model === "string" ? values.model : "";
  const savedReasoning =
    typeof values?.reasoningLevel === "string" ? values.reasoningLevel : "low";

  const [providerId, setProviderId] = useState(savedProvider);
  const [model, setModel] = useState(savedModel);
  const [reasoningLevel, setReasoningLevel] = useState(savedReasoning);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setProviderId(savedProvider);
    setModel(savedModel);
    setReasoningLevel(savedReasoning);
  }, [savedProvider, savedModel, savedReasoning]);

  useEffect(() => {
    if (providerId.trim().length === 0) {
      setModels([]);
      return;
    }
    let cancelled = false;
    setLoadingModels(true);
    void sdk.providers
      .models({ providerId })
      .then((result) => {
        if (cancelled) return;
        const list = Array.isArray(result)
          ? result
          : Array.isArray((result as { models?: unknown }).models)
            ? ((result as { models: unknown[] }).models)
            : [];
        const parsed: ModelOption[] = [];
        for (const item of list) {
          if (typeof item === "object" && item !== null) {
            const rec = item as {
              id?: unknown;
              model?: unknown;
              displayName?: unknown;
            };
            const id =
              typeof rec.model === "string" && rec.model.length > 0
                ? rec.model
                : typeof rec.id === "string"
                  ? rec.id
                  : null;
            if (id) {
              parsed.push({
                id,
                displayName:
                  typeof rec.displayName === "string" && rec.displayName.length > 0
                    ? rec.displayName
                    : id,
              });
            }
          }
        }
        setModels(parsed);
      })
      .catch(() => {
        if (!cancelled) {
          setModels([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingModels(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [providerId, sdk]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const normalizedReasoning =
        reasoningLevel === "low" ||
        reasoningLevel === "medium" ||
        reasoningLevel === "high"
          ? reasoningLevel
          : "default";
      await rpc.call("setModelSettings", {
        providerId,
        model,
        reasoningLevel: normalizedReasoning,
      });
      toast.success("Saved BTW provider and model settings");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to save BTW settings",
      });
    } finally {
      setSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="text-xs text-muted-foreground">Loading settings…</div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3 text-xs">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">Provider</span>
          <select
            value={providerId}
            onChange={(event) => {
              setProviderId(event.target.value);
              setModel("");
            }}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="">Auto (same as thread)</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.displayName} ({provider.id})
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">Model</span>
          <select
            value={model}
            disabled={providerId.length === 0 || loadingModels}
            onChange={(event) => setModel(event.target.value)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground disabled:opacity-50"
          >
            <option value="">
              {providerId.length === 0
                ? "Matches source thread"
                : loadingModels
                  ? "Loading models…"
                  : "Provider default"}
            </option>
            {models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.displayName}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">Reasoning</span>
          <select
            value={reasoningLevel}
            onChange={(event) => setReasoningLevel(event.target.value)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="default">Provider default</option>
            <option value="low">Low (fastest)</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </label>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">
          Leave provider on Auto to answer with the inspected thread&apos;s own
          provider, or pin a fast provider/model for quicker /btw replies.
        </span>
        <Button
          type="button"
          size="sm"
          disabled={saving}
          onClick={() => {
            void handleSave();
          }}
        >
          {saving ? "Saving…" : "Apply"}
        </Button>
      </div>
    </div>
  );
}
