// Shared client state for Spaces.
//
// Space definitions (names, icons, tints, project memberships) sync from the
// server, while the active space lives strictly on this device/tab in
// localStorage so switching spaces on a phone never alters a Mac or another
// browser tab.
import { useSyncExternalStore } from "react";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import type { rpcContract, SpacesState } from "../server";

export type SpacesRpc = PluginRpcClient<typeof rpcContract>;

export const ACTIVE_SPACE_STORAGE_KEY = "bb-spaces.activeSpaceId";

type StoredActiveSpace =
  | { hasValue: false }
  | { hasValue: true; value: string | null };

function readStoredActiveSpace(): StoredActiveSpace {
  try {
    const raw = localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY);
    if (raw === null) return { hasValue: false };
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed === "string") {
      return { hasValue: true, value: parsed };
    }
    return { hasValue: false };
  } catch {
    return { hasValue: false };
  }
}

function writeStoredActiveSpace(spaceId: string | null) {
  try {
    localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, JSON.stringify(spaceId));
  } catch {
    // Storage full or disabled: switching still works for this session.
  }
}

let rpc: SpacesRpc | null = null;
let state: SpacesState | null = null;
let localSelection: StoredActiveSpace | null = null;
let localSwitchVersion = 0;
let editorOpen = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function ensureLocalSelection(): StoredActiveSpace {
  if (localSelection === null) {
    localSelection = readStoredActiveSpace();
  }
  return localSelection;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setRpc(client: SpacesRpc | null) {
  rpc = client;
}
export function getRpc(): SpacesRpc | null {
  return rpc;
}

/** Merge server-owned space definitions with this device's local active space. */
export function setSpacesState(serverState: SpacesState) {
  const selection = ensureLocalSelection();
  let activeSpaceId: string | null;
  if (selection.hasValue) {
    activeSpaceId =
      selection.value !== null &&
      serverState.spaces.some((space) => space.id === selection.value)
        ? selection.value
        : null;
    if (activeSpaceId !== selection.value) {
      localSelection = { hasValue: true, value: activeSpaceId };
      writeStoredActiveSpace(activeSpaceId);
    }
  } else {
    activeSpaceId =
      serverState.activeSpaceId !== null &&
      serverState.spaces.some((space) => space.id === serverState.activeSpaceId)
        ? serverState.activeSpaceId
        : null;
    localSelection = { hasValue: true, value: activeSpaceId };
    writeStoredActiveSpace(activeSpaceId);
  }
  state = { ...serverState, activeSpaceId };
  emit();
}

export function getSpacesState(): SpacesState | null {
  return state;
}

export function getLocalSwitchVersion(): number {
  return localSwitchVersion;
}

export function setEditorOpen(open: boolean) {
  editorOpen = open;
  emit();
}

export function useSpacesState(): SpacesState | null {
  return useSyncExternalStore(subscribe, () => state);
}
export function useLocalSwitchVersion(): number {
  return useSyncExternalStore(subscribe, () => localSwitchVersion);
}
export function useEditorOpen(): boolean {
  return useSyncExternalStore(subscribe, () => editorOpen);
}

/** Switch the active space on this device/tab only (no server broadcast). */
export function switchSpace(spaceId: string): boolean {
  if (state === null) return false;
  if (!state.spaces.some((space) => space.id === spaceId)) return false;
  localSelection = { hasValue: true, value: spaceId };
  writeStoredActiveSpace(spaceId);
  if (state.activeSpaceId !== spaceId) {
    state = { ...state, activeSpaceId: spaceId };
    localSwitchVersion += 1;
    emit();
  }
  return true;
}

/** Show all projects on this device/tab only (no server broadcast). */
export function showAllProjects(): boolean {
  if (state === null) return false;
  localSelection = { hasValue: true, value: null };
  writeStoredActiveSpace(null);
  if (state.activeSpaceId !== null) {
    state = { ...state, activeSpaceId: null };
    localSwitchVersion += 1;
    emit();
  }
  return true;
}

export function switchSpaceByIndex(index: number): boolean {
  const space = state?.spaces[index];
  if (!space) return false;
  return switchSpace(space.id);
}

export function switchRelative(delta: number): boolean {
  if (!state || state.spaces.length === 0) return false;
  const current = state.spaces.findIndex((s) => s.id === state!.activeSpaceId);
  if (current < 0 && delta < 0) return switchSpaceByIndex(state.spaces.length - 1);
  const count = state.spaces.length;
  const next = (((current < 0 ? 0 : current) + delta) % count + count) % count;
  return switchSpaceByIndex(next);
}

export function resetSpacesStoreForTest() {
  rpc = null;
  state = null;
  localSelection = null;
  localSwitchVersion = 0;
  editorOpen = false;
  listeners.clear();
}
