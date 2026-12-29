export const MIN_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 365 * 24 * 60 * 60 * 1_000;

const DURATION_TOKEN_RE = /(\d+)\s*(w|d|h|m|s)/giu;

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseDurationMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let total = 0;
  let consumed = 0;
  let matchCount = 0;

  for (const match of trimmed.matchAll(DURATION_TOKEN_RE)) {
    const start = match.index ?? -1;
    if (start !== consumed) {
      const gap = trimmed.slice(consumed, start);
      if (gap.trim().length > 0) return null;
    }
    const amount = Number(match[1]);
    const unit = match[2]?.toLowerCase() ?? "";
    const factor = UNIT_MS[unit];
    if (!Number.isFinite(amount) || amount <= 0 || factor === undefined) {
      return null;
    }
    total += amount * factor;
    consumed = start + match[0].length;
    matchCount += 1;
  }

  if (matchCount === 0 || trimmed.slice(consumed).trim().length > 0) {
    return null;
  }
  if (!Number.isFinite(total) || total < MIN_DELAY_MS || total > MAX_DELAY_MS) {
    return null;
  }
  return total;
}

function parseLocalTimeOfDay(
  raw: string,
  nowMs: number,
  dayOffset: number,
): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/u.exec(raw.trim());
  if (match === null) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] !== undefined ? Number(match[3]) : 0;
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }

  const target = new Date(nowMs);
  target.setDate(target.getDate() + dayOffset);
  target.setHours(hours, minutes, seconds, 0);
  if (dayOffset === 0 && target.getTime() <= nowMs) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

export function parseAtTimestamp(raw: string, nowMs: number): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const tomorrowMatch = /^tomorrow\s+(.+)$/iu.exec(trimmed);
  if (tomorrowMatch !== null) {
    return parseLocalTimeOfDay(tomorrowMatch[1] ?? "", nowMs, 1);
  }

  const timeOnly = parseLocalTimeOfDay(trimmed, nowMs, 0);
  if (timeOnly !== null) {
    return timeOnly;
  }

  const localIsoMatch =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(trimmed);
  if (localIsoMatch !== null) {
    const year = Number(localIsoMatch[1]);
    const month = Number(localIsoMatch[2]);
    const day = Number(localIsoMatch[3]);
    const hour = Number(localIsoMatch[4]);
    const minute = Number(localIsoMatch[5]);
    const second = localIsoMatch[6] !== undefined ? Number(localIsoMatch[6]) : 0;
    const candidate = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      candidate.getFullYear() === year &&
      candidate.getMonth() === month - 1 &&
      candidate.getDate() === day &&
      candidate.getHours() === hour &&
      candidate.getMinutes() === minute &&
      candidate.getSeconds() === second
    ) {
      return candidate.getTime();
    }
    return null;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return Math.trunc(parsed);
}

export type DueAtResolution =
  | { ok: true; dueAt: number }
  | { ok: false; code: string; message: string };

export function resolveDueAtInput(
  input: { in?: string; at?: string },
  nowMs: number,
): DueAtResolution {
  const hasIn = typeof input.in === "string" && input.in.trim().length > 0;
  const hasAt = typeof input.at === "string" && input.at.trim().length > 0;

  if (hasIn && hasAt) {
    return {
      ok: false,
      code: "conflicting_time",
      message: "Specify either `in` (delay) or `at` (timestamp), not both.",
    };
  }
  if (!hasIn && !hasAt) {
    return {
      ok: false,
      code: "missing_time",
      message: "Specify a delay (`in`, e.g. `20m`) or a time (`at`, e.g. `18:30`).",
    };
  }

  if (hasIn) {
    const delayMs = parseDurationMs(input.in ?? "");
    if (delayMs === null) {
      return {
        ok: false,
        code: "invalid_duration",
        message:
          "Invalid duration. Use values like `30s`, `15m`, `2h`, `1h30m`, or `1d` (1s to 365d).",
      };
    }
    return { ok: true, dueAt: Math.trunc(nowMs + delayMs) };
  }

  const dueAt = parseAtTimestamp(input.at ?? "", nowMs);
  if (dueAt === null) {
    return {
      ok: false,
      code: "invalid_timestamp",
      message:
        "Invalid time. Use `HH:MM`, `tomorrow HH:MM`, `YYYY-MM-DD HH:MM`, or ISO-8601.",
    };
  }
  if (dueAt <= nowMs) {
    return {
      ok: false,
      code: "time_in_past",
      message: "Reminder time must be in the future.",
    };
  }
  if (dueAt - nowMs > MAX_DELAY_MS) {
    return {
      ok: false,
      code: "time_too_far",
      message: "Reminder time cannot be more than 365 days in the future.",
    };
  }
  return { ok: true, dueAt };
}

export function formatRelativeTime(targetMs: number, nowMs: number): string {
  const diffMs = targetMs - nowMs;
  const absSeconds = Math.max(0, Math.round(Math.abs(diffMs) / 1_000));

  let body: string;
  if (absSeconds < 60) {
    body = `${absSeconds}s`;
  } else if (absSeconds < 3_600) {
    const mins = Math.floor(absSeconds / 60);
    body = `${mins}m`;
  } else if (absSeconds < 86_400) {
    const hours = Math.floor(absSeconds / 3_600);
    const mins = Math.floor((absSeconds % 3_600) / 60);
    body = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  } else {
    const days = Math.floor(absSeconds / 86_400);
    const hours = Math.floor((absSeconds % 86_400) / 3_600);
    body = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }

  return diffMs >= 0 ? `in ${body}` : `${body} ago`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatDateTimeLabel(timestamp: number, nowMs: number): string {
  const date = new Date(timestamp);
  const now = new Date(nowMs);
  const timeText = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfTarget = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  if (dayDiff === 0) return `Today, ${timeText}`;
  if (dayDiff === 1) return `Tomorrow, ${timeText}`;
  if (dayDiff === -1) return `Yesterday, ${timeText}`;

  const dateText = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
  return `${dateText}, ${timeText}`;
}

export function toLocalDateInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function toLocalTimeInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function nextMorningTimestamp(nowMs: number, hour = 10): number {
  const target = new Date(nowMs);
  target.setDate(target.getDate() + 1);
  target.setHours(hour, 0, 0, 0);
  return target.getTime();
}
