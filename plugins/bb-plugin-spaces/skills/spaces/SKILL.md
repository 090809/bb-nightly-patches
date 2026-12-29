---
name: spaces
description: List or switch the user's Arc-style sidebar spaces (Work, Personal, …), or turn folders into projects in a space, with the `bb space` command.
---

# Spaces

Spaces groups bb projects into named spaces. Space definitions sync across
devices, while each device keeps its own active space locally (in browser
storage) and hides other spaces' project groups in its own sidebar without
modifying shared Thread list preferences. A project in no space shows in every
space.

The sidebar's global Unread block shows unread idle and failed threads plus
pending confirmations from every space, project and custom section. Opening a
thread removes it from the block without changing its project or section; a
new attention event can bring a dismissed confirmation back. The block leaves the bundled
Thread list and its preferences untouched. Its placement depends on BB's
`[data-bb-plugin-root][data-bb-plugin="thread-list"]` markup; if that node is
missing, the block stays hidden.

- `bb space list [--json]`: list spaces; `*` marks the default space for new
  devices and CLI commands, or "All projects" when no default is set.
- `bb space <name|number>`: set the default space (e.g. `bb space Work` or
  `bb space 2`); already-connected devices keep their own active space.
- `bb space off`: clear the default space so new devices show all projects.
- `bb space add [--space <name|number>] <folder>...`: make each folder a bb
  project (or reuse the project that already points at it) and put it in the
  space; without `--space` the default space is used, and with no default space
  the projects are only created. A folder is a path, or a bare name that
  Spaces looks up among git repos, next to folders already found, and in a
  bounded walk of the home folder and drives. Exit code 1 when a folder was
  not found or could not be added.

Spaces themselves are edited in the app: space button in the sidebar header →
**Edit Spaces…**. In the app, folders dragged from the file manager onto the
drop zone under Projects in Edit Spaces become projects the same way.
