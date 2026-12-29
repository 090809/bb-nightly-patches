# bb-plugin-share

Live read-only thread sharing for [bb](https://getbb.app) over a dedicated, isolated loopback viewer server.

## How it works

1. The plugin starts an isolated read-only HTTP + WebSocket server on `127.0.0.1:38890` (configurable in **Settings → Plugins → Share**).
2. You expose **only** `127.0.0.1:38890` under your domain (`https://share.example.com`) via Cloudflare Tunnel, Caddy, or nginx. The main BB port (`38886`) stays private on loopback.
3. Click **Share** in any thread header (or run `bb share create`) to mint a capability link (`https://share.example.com/s/<token>`).
4. Friends see the live conversation styled like BB (light/dark mode, Markdown, code highlighting, diffs, collapsible tool calls & thinking, images, live streaming). Revoking a link disconnects active viewers immediately.

## Reverse proxy examples

### Cloudflare Tunnel (`cloudflared`)

```yaml
ingress:
  - hostname: share.example.com
    service: http://127.0.0.1:38890
  - service: http_status:404
```

### Caddy

```caddyfile
share.example.com {
  reverse_proxy 127.0.0.1:38890
}
```

### nginx

```nginx
server {
  server_name share.example.com;

  location / {
    proxy_pass http://127.0.0.1:38890;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
  }
}
```

## CLI

```bash
bb share create [threadId] [--no-tools] [--no-thinking] [--no-mask-paths] [--no-attachments] [--title "..."] [--slug my-chat] [--expires 7d]
bb share list [--thread <id>] [--all] [--json]
bb share revoke <token-or-thread-id>
bb share status
```

## Development

```bash
npm install --include=dev --legacy-peer-deps
npm --prefix viewer install --include=dev
npm run build
npm test
bb plugin install .
```
