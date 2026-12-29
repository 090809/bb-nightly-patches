import type { PluginComposerThreadRowStatus } from "@get-bb/plugin-sdk/app";

type SetThreadRowStatus = (
  threadId: string,
  status: PluginComposerThreadRowStatus | null,
) => void;

let activeSetter: SetThreadRowStatus | null = null;
let activeGeneration: number | null = null;
const appliedThreadIds = new Set<string>();
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

export function mountRowStatusBridge(
  generation: number,
  setter: SetThreadRowStatus | undefined,
): () => void {
  activeGeneration = generation;
  activeSetter = setter ?? null;
  appliedThreadIds.clear();
  notifyListeners();

  return () => {
    if (activeGeneration !== generation) return;
    if (activeSetter) {
      for (const threadId of appliedThreadIds) {
        try {
          activeSetter(threadId, null);
        } catch {
          // Host already clears statuses on deactivation.
        }
      }
    }
    appliedThreadIds.clear();
    activeSetter = null;
    activeGeneration = null;
    notifyListeners();
  };
}

export function subscribeRowStatusBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasRowStatusBridge(): boolean {
  return activeSetter !== null;
}

export function applyThreadRowStatuses(
  desired: ReadonlyMap<string, PluginComposerThreadRowStatus>,
): void {
  const setter = activeSetter;
  if (!setter) return;

  for (const prevId of Array.from(appliedThreadIds)) {
    if (!desired.has(prevId)) {
      setter(prevId, null);
      appliedThreadIds.delete(prevId);
    }
  }

  for (const [threadId, status] of desired) {
    setter(threadId, status);
    appliedThreadIds.add(threadId);
  }
}
