---
name: share
description: "Create, list, update, and revoke live thread share links (read-only by default, with optional passphrase-protected write access) served on an isolated viewer server."
---

# Live thread sharing (`bb share`)

The `share` plugin exposes selected BB threads as live pages over a dedicated HTTP/WebSocket viewer server (`127.0.0.1:38890` by default), isolated from the main BB API. Links are strictly **read-only by default**.

## Commands

- `bb share create [threadId]` — create a live share link (defaults to the current thread, read-only by default).
  - `--no-tools` — hide tool calls, commands, and diffs
  - `--no-thinking` — hide reasoning/thinking blocks
  - `--no-mask-paths` — keep raw local paths instead of replacing `/Users/...` with `~`
  - `--no-attachments` — omit attached images
  - `--no-subthreads` — do not expose child/sub-threads of this thread
  - `--allow-write` — allow passphrase-unlocked text messages on the root thread (default: `false`; requires master switch `allowWriteShares=true` and a configured write passphrase)
  - `--title "<text>"` — override the public page title
  - `--slug <slug>` — pick a custom URL slug (`3-64` lowercase letters, digits, `-`, `_`)
  - `--expires <duration>` — auto-expire link (e.g. `24h`, `7d`)
  - `--json` — machine-readable JSON output
- `bb share update <token>` — update flags on an existing share link (`--allow-write`, `--read-only`, `--tools`/`--no-tools`, `--thinking`/`--no-thinking`, `--subthreads`/`--no-subthreads`, `--json`).
- `bb share write-secret <status|set|clear>` — inspect, set/rotate, or clear the personal write passphrase (stored scrypt-hashed in SQLite; never stored in settings or echoed back). Use `printf '%s' "$SECRET" | bb share write-secret set --passphrase-stdin`. Rotating or clearing immediately invalidates all open browser write sessions.
- `bb share list [--thread <id>] [--all] [--json]` — list active share links, live viewer counts, and `[write]` badges.
- `bb share revoke <token-or-thread-id> [--json]` — immediately revoke a share link (or all links for a thread) and disconnect active live viewers.
- `bb share status [--json]` — show the viewer server bind address, public base URL, write master-switch/passphrase status, and live viewer counts.
- `bb share export [threadId] [--no-tools] [--no-thinking] [--no-mask-paths] [--no-subthreads] [--title "..."]` — print the full thread transcript (and its sub-threads unless `--no-subthreads` is passed) as Markdown to stdout. Shared links also expose `GET /s/<token>/t/<subthreadId>` and `GET /s/<token>/export.md` (with optional `?thread=<id>&tools=0&thinking=0&subthreads=0`).

## Settings (`bb plugin config share`)

- `publicBaseUrl` — public URL prefix used when generating links (default `https://share.example.com`)
- `bindHost` — local bind host for the viewer server (default `127.0.0.1`)
- `port` — local bind port for the viewer server (default `38890`)
- `allowWriteShares` — master switch for passphrase-unlocked writing on explicitly enabled share links (default `false`; new links still default to read-only)
- `defaultShowTools`, `defaultShowThinking`, `defaultMaskLocalPaths`, `defaultShowAttachments`, `defaultIncludeSubthreads` — display defaults for new share links

## Security rules for public exposure

- Expose ONLY the plugin's viewer port (`38890`) through your reverse proxy for `share.example.com`. Never proxy the main BB server port (`38886`) to the public internet.
- Writing from a shared page is triple-gated (default deny): `allowWriteShares` master switch + scrypt-hashed personal write passphrase + per-link `allowWrite` flag. Read links never contain secrets in the URL, only root-thread text replies are permitted (no subthreads, no `/clear` or `/compact`, no tool approvals), and toggling any gate off revokes write access immediately.
