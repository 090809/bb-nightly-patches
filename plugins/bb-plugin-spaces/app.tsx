// Spaces — frontend entry.
//
// Registers a sidebar navigation that is bb's Rail (forked from the bundled
// Navigation plugin, app/nav/) plus an Arc-style space switcher in the
// sidebar header, and palette commands with Control+Alt+1…9 shortcuts (⌃⌥ on macOS).
import {
  definePluginApp,
  type ExperimentalSidebarHeaderProps,
} from "@get-bb/plugin-sdk/app";
import { registerSpaceIcons } from "./app/custom-icons.js";
import { Rail, RailNewThreadButton } from "./app/nav/Rail.js";
import { NewThreadRow, useNewThreadRowHost } from "./app/NewThreadRow.js";
import { SPACE_SHORTCUT_COUNT, SpaceSwitcher } from "./app/SpaceSwitcher.js";
import { UnreadSidebar } from "./app/unread/UnreadSidebar.js";
import {
  getRpc,
  getSpacesState,
  setEditorOpen,
  showAllProjects,
  switchRelative,
  switchSpaceByIndex,
} from "./app/spaces-store.js";

function SpacesHeader({ controlSize }: ExperimentalSidebarHeaderProps) {
  const host = useNewThreadRowHost();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <SpaceSwitcher controlSize={controlSize} />
      {host ? (
        <NewThreadRow host={host} />
      ) : (
        <div className="flex min-w-0 flex-1">
          <RailNewThreadButton />
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  registerSpaceIcons(app);

  app.slots.experimental_appOverlay({
    id: "unread-sidebar",
    component: UnreadSidebar,
  });

  app.slots.experimental_sidebarNavigation({
    id: "rail",
    title: "Rail with Spaces",
    description: "bb's icon rail, with an Arc-style space switcher in the header",
    placement: "rail",
    component: Rail,
    headerComponent: SpacesHeader,
  });

  for (let index = 0; index < SPACE_SHORTCUT_COUNT; index += 1) {
    app.commands.register({
      id: `switch-${index + 1}`,
      title: `Switch to space ${index + 1}`,
      defaultShortcut: { key: String(index + 1), control: true, alt: true },
      isAvailable: () => (getSpacesState()?.spaces.length ?? 0) > index,
      run: () => {
        switchSpaceByIndex(index);
      },
    });
  }
  app.commands.register({
    id: "next",
    title: "Next space",
    isAvailable: () => (getSpacesState()?.spaces.length ?? 0) > 0,
    run: () => {
      switchRelative(1);
    },
  });
  app.commands.register({
    id: "previous",
    title: "Previous space",
    isAvailable: () => (getSpacesState()?.spaces.length ?? 0) > 0,
    run: () => {
      switchRelative(-1);
    },
  });
  app.commands.register({
    id: "all",
    title: "Show all projects",
    isAvailable: () => getSpacesState()?.activeSpaceId != null,
    run: () => {
      showAllProjects();
    },
  });
  app.commands.register({
    id: "edit",
    title: "Edit Spaces…",
    isAvailable: () => getRpc() !== null,
    run: () => setEditorOpen(true),
  });
});
