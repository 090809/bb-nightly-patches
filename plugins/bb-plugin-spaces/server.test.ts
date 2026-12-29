import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, { SPACES_CHANGED, type SpacesState } from "./server";

function createHarness(options: {
  initialKv?: Record<string, unknown>;
  initialHiddenGroups?: string[];
  projects?: Array<{ id: string; name: string }>;
} = {}) {
  const kv = new Map<string, unknown>(Object.entries(options.initialKv ?? {}));
  let hiddenGroups = [...(options.initialHiddenGroups ?? [])];
  const setPreferenceCalls: Array<{ key: string; value: unknown }> = [];
  const published: Array<{ channel: string; payload: unknown }> = [];
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};

  const bb = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    storage: {
      kv: {
        get: async <T,>(key: string) => kv.get(key) as T | undefined,
        set: async (key: string, value: unknown) => {
          kv.set(key, value);
        },
        delete: async (key: string) => {
          kv.delete(key);
        },
      },
    },
    realtime: {
      publish: (channel: string, payload: unknown) => {
        published.push({ channel, payload });
      },
    },
    rpc: {
      register: (
        _contract: unknown,
        handlers: Record<string, (input: unknown) => Promise<unknown>>,
      ) => {
        rpcHandlers = handlers;
      },
    },
    cli: {
      register: vi.fn(),
    },
    sdk: {
      projects: {
        list: async () => options.projects ?? [
          { id: "proj_work", name: "WorkApp" },
          { id: "proj_home", name: "HomeLab" },
        ],
      },
      plugins: {
        callRpc: async ({
          pluginId,
          method,
          input,
        }: {
          pluginId: string;
          method: string;
          input: unknown;
        }) => {
          if (pluginId !== "thread-list") {
            throw new Error(`Unexpected plugin RPC: ${pluginId}.${method}`);
          }
          if (method === "listPreferences") {
            return {
              preferences: {
                hiddenGroups: [...hiddenGroups],
                organizationMode: "project",
              },
            };
          }
          if (method === "setPreference") {
            const { key, value } = input as { key: string; value: unknown };
            setPreferenceCalls.push({ key, value });
            if (key === "hiddenGroups") hiddenGroups = [...(value as string[])];
            return { key, value };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      },
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    kv,
    published,
    setPreferenceCalls,
    getHiddenGroups: () => hiddenGroups,
    callRpc: <T,>(method: string, input: unknown = null) =>
      rpcHandlers[method]!(input) as Promise<T>,
  };
}

describe("spaces server per-device migration and isolation", () => {
  it("strips only legacy Spaces-managed hiddenGroups while keeping user-hidden groups", async () => {
    const harness = createHarness({
      initialKv: {
        managedHiddenGroups: ["project:proj_home"],
        previousOrganizationMode: "chronological",
        activeSpaceId: "work",
        spaces: [
          { id: "work", name: "Work", icon: "Laptop", projectIds: ["proj_work"] },
          { id: "personal", name: "Personal", icon: "Home", projectIds: ["proj_home"] },
        ],
      },
      initialHiddenGroups: ["project:proj_home", "project:user_hidden"],
    });

    await plugin(harness.bb);
    const state = await harness.callRpc<SpacesState>("state_get");

    expect(state.activeSpaceId).toBe("work");
    expect(harness.getHiddenGroups()).toEqual(["project:user_hidden"]);
    expect(harness.setPreferenceCalls).toEqual([
      { key: "hiddenGroups", value: ["project:user_hidden"] },
    ]);
    expect(harness.kv.has("managedHiddenGroups")).toBe(false);
    expect(harness.kv.has("previousOrganizationMode")).toBe(false);
  });

  it("does not mutate thread-list hiddenGroups or broadcast switches on space_switch / spaces_off / spaces_save", async () => {
    const harness = createHarness({
      initialKv: {
        spaces: [
          { id: "work", name: "Work", icon: "Laptop", projectIds: ["proj_work"] },
          { id: "personal", name: "Personal", icon: "Home", projectIds: ["proj_home"] },
        ],
      },
      initialHiddenGroups: ["project:user_hidden"],
    });

    await plugin(harness.bb);
    await harness.callRpc<SpacesState>("space_switch", { spaceId: "personal" });
    await harness.callRpc<SpacesState>("spaces_off");

    expect(harness.setPreferenceCalls).toEqual([]);
    expect(harness.published).toEqual([]);
    expect(harness.getHiddenGroups()).toEqual(["project:user_hidden"]);

    await harness.callRpc<SpacesState>("spaces_save", {
      spaces: [
        { id: "work", name: "Work", icon: "Laptop", projectIds: ["proj_work"] },
      ],
      switcherStyle: "icons",
    });
    expect(harness.setPreferenceCalls).toEqual([]);
    expect(harness.published).toEqual([
      { channel: SPACES_CHANGED, payload: { activeSpaceId: null } },
    ]);
  });
});
