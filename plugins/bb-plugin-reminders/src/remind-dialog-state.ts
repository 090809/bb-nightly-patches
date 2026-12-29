import { useSyncExternalStore } from "react";

export interface RemindDialogRequest {
  threadId: string | null;
  initialTitle: string;
  nonce: number;
}

const listeners = new Set<() => void>();
let currentRequest: RemindDialogRequest | null = null;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): RemindDialogRequest | null {
  return currentRequest;
}

export function openRemindDialog(input: {
  threadId?: string | null;
  initialTitle?: string;
}): void {
  currentRequest = {
    threadId: input.threadId ?? null,
    initialTitle: input.initialTitle ?? "",
    nonce: Date.now(),
  };
  notify();
}

export function closeRemindDialog(): void {
  if (currentRequest === null) return;
  currentRequest = null;
  notify();
}

export function resetRemindDialogState(): void {
  currentRequest = null;
  notify();
}

export function useRemindDialogRequest(): RemindDialogRequest | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
