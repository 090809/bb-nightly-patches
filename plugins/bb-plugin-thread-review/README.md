# bb-plugin-thread-review

BB plugin that keeps answered threads visibly marked in the native `thread-list` sidebar until you explicitly mark them done (or archive them).

## Features

- Automatically marks threads `needs_close` on `thread.idle` and `thread.failed`.
- Reading a thread clears BB's green unread dot, while the plugin switches the row to an amber/red "unclosed" indicator and metadata line with answer age.
- 1-click **Завершить** in the thread header, thread/bulk context menu, hover quick action, and the dedicated **На проверке** panel (with live sidebar badge count).
- One-time initial backfill of answered active threads from the last 7 days on first startup, plus manual `backfill` in UI and CLI.
- CLI: `bb thread-review list | done | reopen | status | backfill`.

## Development

```sh
npm run typecheck
npm test
bb plugin build
bb plugin install .
```
