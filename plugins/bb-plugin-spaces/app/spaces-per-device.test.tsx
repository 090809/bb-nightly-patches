// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Space, SpacesState } from "../server";
import {
  hiddenProjectIdsForSpace,
  SPACE_FILTER_STYLE_ID,
  spaceFilterCss,
  useSpaceFilter,
} from "./space-filter";
import {
  ACTIVE_SPACE_STORAGE_KEY,
  getLocalSwitchVersion,
  getSpacesState,
  resetSpacesStoreForTest,
  setRpc,
  setSpacesState,
  showAllProjects,
  switchRelative,
  switchSpace,
  useLocalSwitchVersion,
  useSpacesState,
} from "./spaces-store";
import {
  LAST_THREADS_STORAGE_KEY,
  useLastThreadPerSpace,
} from "./last-thread";
import { makeSidebarThread } from "./unread/fixtures";

const SPACES: Space[] = [
  { id: "work", name: "Work", icon: "Laptop", projectIds: ["proj_work", "proj_shared"] },
  { id: "personal", name: "Personal", icon: "Home", projectIds: ["proj_home", "proj_shared"] },
];

function makeServerState(overrides: Partial<SpacesState> = {}): SpacesState {
  return {
    spaces: SPACES,
    activeSpaceId: "work",
    projects: [
      { id: "proj_work", name: "WorkApp", isPersonal: false },
      { id: "proj_home", name: "HomeLab", isPersonal: false },
      { id: "proj_shared", name: "Shared", isPersonal: false },
      { id: "proj_unassigned", name: "Sandbox", isPersonal: false },
    ],
    switcherStyle: "menu",
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createMemoryStorage());
  resetSpacesStoreForTest();
  document.getElementById(SPACE_FILTER_STYLE_ID)?.remove();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.getElementById(SPACE_FILTER_STYLE_ID)?.remove();
});

describe("space-filter", () => {
  it("hides only projects exclusive to other spaces", () => {
    expect(hiddenProjectIdsForSpace(SPACES, "work")).toEqual(["proj_home"]);
    expect(hiddenProjectIdsForSpace(SPACES, "personal")).toEqual(["proj_work"]);
    expect(hiddenProjectIdsForSpace(SPACES, null)).toEqual([]);
    expect(hiddenProjectIdsForSpace(SPACES, "missing")).toEqual([]);
  });

  it("injects and removes a scoped stylesheet for the active space", () => {
    function FilterHost({ activeSpaceId }: { activeSpaceId: string | null }) {
      useSpaceFilter(SPACES, activeSpaceId);
      return null;
    }

    const view = render(<FilterHost activeSpaceId="work" />);
    const style = document.getElementById(SPACE_FILTER_STYLE_ID);
    expect(style?.textContent).toBe(spaceFilterCss(["proj_home"]));
    expect(style?.textContent).toContain(
      '[data-sidebar-visibility-group="project:proj_home"]',
    );

    view.rerender(<FilterHost activeSpaceId="personal" />);
    expect(document.getElementById(SPACE_FILTER_STYLE_ID)?.textContent).toBe(
      spaceFilterCss(["proj_work"]),
    );

    view.rerender(<FilterHost activeSpaceId={null} />);
    expect(document.getElementById(SPACE_FILTER_STYLE_ID)).toBeNull();
  });
});

describe("per-device spaces-store", () => {
  it("seeds once from server default, then ignores remote activeSpaceId changes", () => {
    const rpcCall = vi.fn();
    setRpc({ call: rpcCall } as never);

    setSpacesState(makeServerState({ activeSpaceId: "work" }));
    expect(getSpacesState()?.activeSpaceId).toBe("work");
    expect(localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY)).toBe(JSON.stringify("work"));
    expect(getLocalSwitchVersion()).toBe(0);

    // Local switch does not hit the server RPC.
    expect(switchSpace("personal")).toBe(true);
    expect(getSpacesState()?.activeSpaceId).toBe("personal");
    expect(localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY)).toBe(JSON.stringify("personal"));
    expect(getLocalSwitchVersion()).toBe(1);
    expect(rpcCall).not.toHaveBeenCalled();

    // Server refetch / realtime update with a different default keeps this device's space.
    setSpacesState(makeServerState({ activeSpaceId: "work" }));
    expect(getSpacesState()?.activeSpaceId).toBe("personal");
    expect(getLocalSwitchVersion()).toBe(1);
  });

  it("preserves explicit All projects selection across reloads and server refetches", () => {
    setSpacesState(makeServerState({ activeSpaceId: "work" }));
    expect(showAllProjects()).toBe(true);
    expect(getSpacesState()?.activeSpaceId).toBeNull();
    expect(localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY)).toBe("null");

    // Simulate reload on the same device.
    resetSpacesStoreForTest();
    setSpacesState(makeServerState({ activeSpaceId: "work" }));
    expect(getSpacesState()?.activeSpaceId).toBeNull();
    expect(getLocalSwitchVersion()).toBe(0);
  });

  it("falls back to All projects without incrementing switch version when the active space is deleted", () => {
    setSpacesState(makeServerState({ activeSpaceId: "personal" }));
    expect(getSpacesState()?.activeSpaceId).toBe("personal");

    setSpacesState(
      makeServerState({
        spaces: [SPACES[0]!],
        activeSpaceId: "work",
      }),
    );
    expect(getSpacesState()?.activeSpaceId).toBeNull();
    expect(getLocalSwitchVersion()).toBe(0);
  });

  it("cycles spaces locally with switchRelative", () => {
    setSpacesState(makeServerState({ activeSpaceId: "work" }));
    expect(switchRelative(1)).toBe(true);
    expect(getSpacesState()?.activeSpaceId).toBe("personal");
    expect(switchRelative(-1)).toBe(true);
    expect(getSpacesState()?.activeSpaceId).toBe("work");
  });
});

describe("useLastThreadPerSpace", () => {
  function LastThreadHost() {
    const state = useSpacesState();
    const switchVersion = useLocalSwitchVersion();
    useLastThreadPerSpace(state, switchVersion);
    return null;
  }

  it("navigates only on local space switches, never on hydration or server refreshes", () => {
    localStorage.setItem(
      LAST_THREADS_STORAGE_KEY,
      JSON.stringify({ work: "thr_work", personal: "thr_home" }),
    );
    const workThread = makeSidebarThread({ id: "thr_work", projectId: "proj_work" });
    const homeThread = makeSidebarThread({ id: "thr_home", projectId: "proj_home" });

    const slot = renderSlot(
      { component: LastThreadHost },
      {},
      {
        context: { threadId: "thr_work", projectId: "proj_work" },
        sidebarThreads: {
          status: "ready",
          threads: [workThread, homeThread],
          projects: [],
          sections: [],
        },
      },
    );

    // Initial hydration must not navigate.
    act(() => {
      setSpacesState(makeServerState({ activeSpaceId: "work" }));
    });
    expect(slot.inspection.navigateCalls).toEqual([]);

    // Server refresh with a different activeSpaceId must not navigate.
    act(() => {
      setSpacesState(makeServerState({ activeSpaceId: "personal" }));
    });
    expect(slot.inspection.navigateCalls).toEqual([]);

    // Explicit local switch on this device opens the remembered thread.
    act(() => {
      switchSpace("personal");
    });
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_home",
      options: undefined,
    });
  });
});
