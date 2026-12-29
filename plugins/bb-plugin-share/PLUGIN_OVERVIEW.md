Share selected BB threads as live read-only web pages on your own domain (for example `https://share.example.com/s/<token>`).

## What you get

- **Dedicated read-only server**: runs on a separate loopback port (`127.0.0.1:38890` by default) with zero write endpoints and no access to other threads, projects, terminals, or files.
- **BB-native live viewer**: light/dark theme tokens matching BB, Markdown with syntax-highlighted code blocks, unified diffs, collapsible thinking and tool-call rows, expandable turn summaries, image lightbox, and live WebSocket streaming as the agent responds.
- **Per-link privacy controls**: toggle tool calls & diffs, reasoning/thinking, `/Users/...` path masking, image attachments, custom title, custom slug, and link expiry — or revoke a link instantly to disconnect active viewers.
- **In-BB & CLI management**: Share button right in the thread header, thread context menu entry, Settings overview with live viewer counts, and `bb share create|list|revoke|status`.
