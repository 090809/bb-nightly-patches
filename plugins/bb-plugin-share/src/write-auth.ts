import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { ShareStore, WriteSecretRecord, WriteSecretStatus } from "./store.js";

export const MIN_PASSPHRASE_LENGTH = 6;
export const MAX_PASSPHRASE_LENGTH = 256;
export const MAX_MESSAGE_LENGTH = 16_384;
export const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_UNLOCK_MAX_ATTEMPTS = 5;
export const DEFAULT_UNLOCK_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_UNLOCK_LOCKOUT_MS = 15 * 60 * 1000;
export const DEFAULT_MESSAGE_RATE_MAX = 10;
export const DEFAULT_MESSAGE_RATE_WINDOW_MS = 60 * 1000;

const BLOCKED_BUILTIN_COMMAND_PATTERN = /^\s*\/(?:clear|compact)(?:\s|$)/i;

export interface WriteAuthOptions {
  sessionTtlMs?: number;
  unlockMaxAttempts?: number;
  unlockWindowMs?: number;
  unlockLockoutMs?: number;
  messageRateMax?: number;
  messageRateWindowMs?: number;
  now?: () => number;
}

interface UnlockFailureState {
  attempts: number[];
  lockedUntil: number | null;
}

export type UnlockResult =
  | { ok: true; sessionToken: string; expiresAt: number }
  | { ok: false; code: "not_configured" | "invalid"; remainingAttempts?: number }
  | { ok: false; code: "locked"; retryAfterSec: number };

export type MessageValidationResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

export type RateLimitResult =
  | { ok: true }
  | { ok: false; retryAfterSec: number };

interface SessionPayload {
  t: string;
  v: number;
  exp: number;
}

function hashPassphrase(passphrase: string, saltHex: string): string {
  return scryptSync(passphrase, Buffer.from(saltHex, "hex"), 64, {
    N: 16384,
    r: 8,
    p: 1,
  }).toString("hex");
}

function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function safeEqualBase64Url(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function validatePassphrase(passphrase: string): string | null {
  if (typeof passphrase !== "string") {
    return "Passphrase must be a string";
  }
  if (passphrase.trim().length === 0) {
    return "Passphrase cannot be empty or whitespace only";
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`;
  }
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
    return `Passphrase must be at most ${MAX_PASSPHRASE_LENGTH} characters`;
  }
  return null;
}

export function validateMessageText(rawText: unknown): MessageValidationResult {
  if (typeof rawText !== "string") {
    return { ok: false, error: "Message text must be a string" };
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Message cannot be empty" };
  }
  if (rawText.length > MAX_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `Message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters`,
    };
  }
  if (BLOCKED_BUILTIN_COMMAND_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "Built-in slash commands (/clear, /compact) are disabled in shared viewer",
    };
  }
  return { ok: true, text: trimmed };
}

export class WriteAuthManager {
  private readonly sessionTtlMs: number;
  private readonly unlockMaxAttempts: number;
  private readonly unlockWindowMs: number;
  private readonly unlockLockoutMs: number;
  private readonly messageRateMax: number;
  private readonly messageRateWindowMs: number;
  private readonly now: () => number;

  private readonly unlockFailures = new Map<string, UnlockFailureState>();
  private readonly messageTimestamps = new Map<string, number[]>();

  constructor(
    private readonly store: ShareStore,
    opts?: WriteAuthOptions,
  ) {
    this.sessionTtlMs = opts?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.unlockMaxAttempts = opts?.unlockMaxAttempts ?? DEFAULT_UNLOCK_MAX_ATTEMPTS;
    this.unlockWindowMs = opts?.unlockWindowMs ?? DEFAULT_UNLOCK_WINDOW_MS;
    this.unlockLockoutMs = opts?.unlockLockoutMs ?? DEFAULT_UNLOCK_LOCKOUT_MS;
    this.messageRateMax = opts?.messageRateMax ?? DEFAULT_MESSAGE_RATE_MAX;
    this.messageRateWindowMs =
      opts?.messageRateWindowMs ?? DEFAULT_MESSAGE_RATE_WINDOW_MS;
    this.now = opts?.now ?? (() => Date.now());
  }

  getStatus(): WriteSecretStatus {
    return this.store.getWriteSecretStatus();
  }

  isConfigured(): boolean {
    return this.store.getWriteSecretRecord() !== null;
  }

  setPassphrase(passphrase: string): WriteSecretStatus {
    const err = validatePassphrase(passphrase);
    if (err !== null) {
      throw new Error(err);
    }
    const existingStatus = this.store.getWriteSecretStatus();
    const salt = randomBytes(16).toString("hex");
    const hash = hashPassphrase(passphrase, salt);
    const signingKey = randomBytes(32).toString("hex");
    const updatedAt = this.now();
    const record: WriteSecretRecord = {
      salt,
      hash,
      signingKey,
      version: existingStatus.version + 1,
      updatedAt,
    };
    this.store.setWriteSecretRecord(record);
    this.unlockFailures.clear();
    return {
      configured: true,
      version: record.version,
      updatedAt: record.updatedAt,
    };
  }

  clearPassphrase(): WriteSecretStatus {
    const status = this.store.clearWriteSecretRecord();
    this.unlockFailures.clear();
    return status;
  }

  unlock(shareToken: string, clientIp: string, passphrase: string): UnlockResult {
    const secret = this.store.getWriteSecretRecord();
    if (secret === null) {
      return { ok: false, code: "not_configured" };
    }

    const now = this.now();
    const scopedKey = `${clientIp}\0${shareToken}`;
    const ipKey = `ip\0${clientIp}`;

    const lockedSec = Math.max(
      this.getLockoutSeconds(scopedKey, now),
      this.getLockoutSeconds(ipKey, now),
    );
    if (lockedSec > 0) {
      return { ok: false, code: "locked", retryAfterSec: lockedSec };
    }

    const candidateHash =
      typeof passphrase === "string" && passphrase.length <= MAX_PASSPHRASE_LENGTH
        ? hashPassphrase(passphrase, secret.salt)
        : "";
    const matched =
      candidateHash.length > 0 && safeEqualHex(candidateHash, secret.hash);

    if (!matched) {
      const scopedOutcome = this.recordUnlockFailure(
        scopedKey,
        now,
        this.unlockMaxAttempts,
      );
      const ipOutcome = this.recordUnlockFailure(
        ipKey,
        now,
        this.unlockMaxAttempts * 3,
      );
      const retryAfterSec = Math.max(
        scopedOutcome.retryAfterSec,
        ipOutcome.retryAfterSec,
      );
      if (retryAfterSec > 0) {
        return { ok: false, code: "locked", retryAfterSec };
      }
      return {
        ok: false,
        code: "invalid",
        remainingAttempts: scopedOutcome.remainingAttempts,
      };
    }

    this.unlockFailures.delete(scopedKey);
    const expiresAt = now + this.sessionTtlMs;
    const sessionToken = this.signSessionToken(
      { t: shareToken, v: secret.version, exp: expiresAt },
      secret.signingKey,
    );
    return { ok: true, sessionToken, expiresAt };
  }

  verifySessionToken(sessionToken: string, expectedShareToken: string): boolean {
    if (typeof sessionToken !== "string" || sessionToken.length === 0) {
      return false;
    }
    const secret = this.store.getWriteSecretRecord();
    if (secret === null) return false;

    const parts = sessionToken.split(".");
    if (parts.length !== 2) return false;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return false;

    const expectedSig = this.computeSignature(payloadB64, secret.signingKey);
    if (!safeEqualBase64Url(sigB64, expectedSig)) return false;

    let payload: SessionPayload;
    try {
      const json = Buffer.from(payloadB64, "base64url").toString("utf8");
      const parsed = JSON.parse(json) as Partial<SessionPayload>;
      if (
        typeof parsed.t !== "string" ||
        typeof parsed.v !== "number" ||
        typeof parsed.exp !== "number"
      ) {
        return false;
      }
      payload = { t: parsed.t, v: parsed.v, exp: parsed.exp };
    } catch {
      return false;
    }

    if (payload.t !== expectedShareToken) return false;
    if (payload.v !== secret.version) return false;
    if (payload.exp <= this.now()) return false;
    return true;
  }

  consumeMessageRateLimit(shareToken: string, clientIp: string): RateLimitResult {
    const now = this.now();
    const key = `${clientIp}\0${shareToken}`;
    const cutoff = now - this.messageRateWindowMs;
    const recent = (this.messageTimestamps.get(key) ?? []).filter(
      (ts) => ts > cutoff,
    );

    if (recent.length >= this.messageRateMax) {
      this.messageTimestamps.set(key, recent);
      const oldest = recent[0]!;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + this.messageRateWindowMs - now) / 1000),
      );
      return { ok: false, retryAfterSec };
    }

    recent.push(now);
    this.messageTimestamps.set(key, recent);
    this.pruneMapIfLarge(this.messageTimestamps, 2000);
    return { ok: true };
  }

  private signSessionToken(payload: SessionPayload, signingKey: string): string {
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sigB64 = this.computeSignature(payloadB64, signingKey);
    return `${payloadB64}.${sigB64}`;
  }

  private computeSignature(payloadB64: string, signingKey: string): string {
    return createHmac("sha256", Buffer.from(signingKey, "hex"))
      .update(payloadB64)
      .digest("base64url");
  }

  private getLockoutSeconds(key: string, now: number): number {
    const state = this.unlockFailures.get(key);
    if (state === undefined) return 0;
    if (state.lockedUntil !== null) {
      if (state.lockedUntil > now) {
        return Math.max(1, Math.ceil((state.lockedUntil - now) / 1000));
      }
      this.unlockFailures.delete(key);
    }
    return 0;
  }

  private recordUnlockFailure(
    key: string,
    now: number,
    maxAttempts: number,
  ): { retryAfterSec: number; remainingAttempts: number } {
    const cutoff = now - this.unlockWindowMs;
    const state = this.unlockFailures.get(key) ?? {
      attempts: [],
      lockedUntil: null,
    };
    state.attempts = state.attempts.filter((ts) => ts > cutoff);
    state.attempts.push(now);

    if (state.attempts.length >= maxAttempts) {
      state.lockedUntil = now + this.unlockLockoutMs;
      state.attempts = [];
      this.unlockFailures.set(key, state);
      this.pruneMapIfLarge(this.unlockFailures, 2000);
      return {
        retryAfterSec: Math.max(1, Math.ceil(this.unlockLockoutMs / 1000)),
        remainingAttempts: 0,
      };
    }

    this.unlockFailures.set(key, state);
    this.pruneMapIfLarge(this.unlockFailures, 2000);
    return {
      retryAfterSec: 0,
      remainingAttempts: Math.max(0, maxAttempts - state.attempts.length),
    };
  }

  private pruneMapIfLarge<T>(map: Map<string, T>, maxSize: number): void {
    if (map.size <= maxSize) return;
    const excess = map.size - maxSize;
    let deleted = 0;
    for (const k of map.keys()) {
      map.delete(k);
      deleted += 1;
      if (deleted >= excess) break;
    }
  }
}
