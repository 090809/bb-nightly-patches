// Client-side sidebar filtering for Spaces.
//
// Hides project groups that belong exclusively to other spaces by injecting a
// scoped stylesheet into this browser/client only, leaving the server's shared
// Thread list `hiddenGroups` preference untouched so other devices stay
// independent.
import { useEffect } from "react";
import type { Space } from "../server";

export const SPACE_FILTER_STYLE_ID = "bb-spaces-filter";

/** Project ids to hide in the sidebar while `activeSpaceId` is active. */
export function hiddenProjectIdsForSpace(
  spaces: readonly Space[],
  activeSpaceId: string | null,
): string[] {
  if (activeSpaceId === null) return [];
  const active = spaces.find((space) => space.id === activeSpaceId);
  if (!active) return [];
  const visible = new Set(active.projectIds);
  const hidden = new Set<string>();
  for (const other of spaces) {
    if (other.id === active.id) continue;
    for (const projectId of other.projectIds) {
      if (!visible.has(projectId)) hidden.add(projectId);
    }
  }
  return [...hidden].sort();
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function spaceFilterCss(hiddenProjectIds: readonly string[]): string {
  if (hiddenProjectIds.length === 0) return "";
  const selectors = hiddenProjectIds.map(
    (id) => `[data-sidebar-visibility-group="project:${escapeAttrValue(id)}"]`,
  );
  return `${selectors.join(",\n")} {\n  display: none !important;\n}\n`;
}

/** Hide project groups outside the active space on this device only. */
export function useSpaceFilter(
  spaces: readonly Space[],
  activeSpaceId: string | null,
) {
  const css = spaceFilterCss(hiddenProjectIdsForSpace(spaces, activeSpaceId));
  useEffect(() => {
    if (!css) {
      document.getElementById(SPACE_FILTER_STYLE_ID)?.remove();
      return;
    }
    let style = document.getElementById(
      SPACE_FILTER_STYLE_ID,
    ) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = SPACE_FILTER_STYLE_ID;
      document.head.appendChild(style);
    }
    if (style.textContent !== css) style.textContent = css;
  }, [css]);

  useEffect(
    () => () => {
      document.getElementById(SPACE_FILTER_STYLE_ID)?.remove();
    },
    [],
  );
}
