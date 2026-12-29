// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { makeSidebarThread } from "./fixtures";
import { UnreadSidebar } from "./UnreadSidebar";

const PROJECTS = [
  {
    id: "proj_home",
    name: "HomeLab",
    isPersonal: false,
    href: "/projects/proj_home",
    settingsHref: "/settings/projects/proj_home",
  },
  {
    id: "proj_work",
    name: "ExampleApp",
    isPersonal: false,
    href: "/projects/proj_work",
    settingsHref: "/settings/projects/proj_work",
  },
];

const SECTIONS = [
  { id: "sec_review", name: "Review", createdAt: 1, updatedAt: 1 },
];

const HOME_THREAD = makeSidebarThread({
  id: "thr_home",
  projectId: "proj_home",
  title: "Cluster answer",
  sectionId: "sec_review",
  isUnread: true,
  latestAttentionAt: 20,
});

const WORK_THREAD = makeSidebarThread({
  id: "thr_work",
  projectId: "proj_work",
  title: "Deploy answer",
  isUnread: true,
  latestAttentionAt: 10,
});

function mountThreadListRoot() {
  const host = document.createElement("div");
  const root = document.createElement("div");
  root.setAttribute("data-bb-plugin-root", "");
  root.setAttribute("data-bb-plugin", "thread-list");
  host.append(root);
  document.body.append(host);
  return { host, root };
}

function renderUnread(threads: readonly PluginSidebarThread[] = [
  HOME_THREAD,
  WORK_THREAD,
]) {
  return renderSlot(
    { component: UnreadSidebar },
    {},
    {
      sidebarThreads: {
        status: "ready",
        threads,
        projects: PROJECTS,
        sections: SECTIONS,
      },
    },
  );
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("UnreadSidebar", () => {
  it("registers the global app overlay", async () => {
    const app = await loadPluginApp(() => import("../../app"));

    expect(
      app.appOverlays.some((overlay) => overlay.id === "unread-sidebar"),
    ).toBe(true);
  });

  it("places cross-project unread rows before the existing thread list", () => {
    const { root } = mountThreadListRoot();
    renderUnread();

    const unread = screen.getByTestId("spaces-unread");
    expect(unread.nextElementSibling).toBe(root);
    expect(within(unread).getByText("Unread · 2")).toBeTruthy();
    expect(within(unread).getByText(/HomeLab/)).toBeTruthy();
    expect(within(unread).getByText("ExampleApp")).toBeTruthy();
    expect(within(unread).getByText(/Review/)).toBeTruthy();
  });

  it("opens the original thread without updating its assignment", () => {
    mountThreadListRoot();
    const slot = renderUnread();
    const row = screen
      .getByTestId("spaces-unread")
      .querySelector<HTMLAnchorElement>(
        '[data-sidebar-thread-id="thr_home"]',
      );

    expect(row).not.toBeNull();
    fireEvent.click(row!);

    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_home",
    });
    expect(slot.inspection.sdkCalls).toEqual([]);
  });

  it("shows and dismisses a read pending confirmation on open", () => {
    mountThreadListRoot();
    const confirmation = makeSidebarThread({
      id: "thr_confirmation",
      projectId: "proj_home",
      title: "Approve command",
      status: "active",
      hasPendingInteraction: true,
      isUnread: false,
    });
    const slot = renderUnread([confirmation]);

    expect(screen.getByText("Approve command")).toBeTruthy();
    fireEvent.click(
      screen
        .getByTestId("spaces-unread")
        .querySelector<HTMLAnchorElement>(
          '[data-sidebar-thread-id="thr_confirmation"]',
        )!,
    );

    expect(screen.queryByText("Approve command")).toBeNull();
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_confirmation",
    });
  });

  it("renders no unread content when every thread is read", () => {
    mountThreadListRoot();
    renderUnread([makeSidebarThread({ isUnread: false })]);

    expect(screen.queryByText(/Unread ·/)).toBeNull();
  });

  it("does nothing when the thread list root is absent", () => {
    const slot = renderUnread();

    expect(screen.queryByTestId("spaces-unread")).toBeNull();
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("moves the portal when BB replaces the thread list root", async () => {
    const { host, root } = mountThreadListRoot();
    renderUnread();
    const portal = screen.getByTestId("spaces-unread");
    const replacement = root.cloneNode() as HTMLElement;

    root.remove();
    host.append(replacement);

    await waitFor(() => {
      expect(screen.getByTestId("spaces-unread").nextElementSibling).toBe(
        replacement,
      );
    });
    expect(host.contains(portal)).toBe(true);
  });

  it("removes its portal on unmount", () => {
    const { host, root } = mountThreadListRoot();
    const slot = renderUnread();

    expect(screen.getByTestId("spaces-unread")).toBeTruthy();
    slot.lifecycle.unmount();

    expect(screen.queryByTestId("spaces-unread")).toBeNull();
    expect(Array.from(host.children)).toEqual([root]);
  });
});
