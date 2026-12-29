import { createHash, timingSafeEqual } from "node:crypto";

const PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "cf-connecting-ip",
  "x-bb-gate-tunnel",
  "x-bb-gate-user-id",
] as const;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface AuthCheckResult {
  readonly ok: boolean;
  readonly status?: 401 | 403;
  readonly code?: string;
  readonly message?: string;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeEqualString(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function extractApiKey(headers: Headers): string | null {
  const auth = headers.get("authorization");
  if (auth) {
    const match = /^\s*Bearer\s+(.+?)\s*$/iu.exec(auth);
    if (match?.[1]) {
      return match[1];
    }
  }
  const apiKey = headers.get("x-api-key")?.trim();
  if (apiKey && apiKey.length > 0) {
    return apiKey;
  }
  return null;
}

export function extractHostName(hostHeader: string | null): string | null {
  if (!hostHeader) {
    return null;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing === -1) {
      return null;
    }
    return trimmed.slice(0, closing + 1);
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

export function isLoopbackRequest(headers: Headers): boolean {
  for (const headerName of PROXY_HEADERS) {
    if (headers.get(headerName)) {
      return false;
    }
  }
  const hostName = extractHostName(headers.get("host"));
  if (!hostName) {
    return true;
  }
  return LOOPBACK_HOSTS.has(hostName);
}

export function authorizeRequest(args: {
  headers: Headers;
  allowRemote: boolean;
  requireAuth: boolean;
  expectedTokens: readonly string[];
}): AuthCheckResult {
  if (!args.allowRemote && !isLoopbackRequest(args.headers)) {
    return {
      ok: false,
      status: 403,
      code: "loopback_only",
      message:
        "Remote requests are disabled for bb-plugin-openai-compat. Enable allowRemote in plugin settings to allow non-loopback access.",
    };
  }

  if (!args.requireAuth) {
    return { ok: true };
  }

  const presented = extractApiKey(args.headers);
  if (!presented) {
    return {
      ok: false,
      status: 401,
      code: "invalid_api_key",
      message:
        "Missing API key. Pass Authorization: Bearer <token> (get it with `bb openai-compat token`).",
    };
  }

  const validTokens = args.expectedTokens.filter((t) => t.trim().length > 0);
  if (validTokens.length === 0) {
    return {
      ok: false,
      status: 401,
      code: "invalid_api_key",
      message: "No API key is configured on the BB server.",
    };
  }

  for (const expected of validTokens) {
    if (timingSafeEqualString(presented, expected)) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    status: 401,
    code: "invalid_api_key",
    message:
      "Invalid API key. Verify your Bearer token with `bb openai-compat token`.",
  };
}
