import { formatSql } from "@/lib/format-sql";
import type { StatusTone } from "@/components/ui/status-badge";
import type { GraphRunState, ScheduleKind, TaskRunState } from "./api";

/** The tone union `StatusBadge` accepts, re-exported for node data. */
export type ToneName = StatusTone;

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): string {
  if (!startedAt || !finishedAt) return "—";
  const durationMs =
    new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  if (Number.isNaN(durationMs) || durationMs < 0) return "—";
  if (durationMs < 1000) return `${durationMs}ms`;

  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds % 60);
  if (minutes < 60) {
    return remainingSeconds > 0
      ? `${minutes}m ${remainingSeconds}s`
      : `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

const SUCCESS_STATES = new Set(["success"]);
const ACTIVE_STATES = new Set(["running"]);
const FAILED_STATES = new Set(["failed"]);
const NEUTRAL_STATES = new Set(["cancelled", "skipped"]);

export function graphRunTone(state: GraphRunState): StatusTone {
  if (SUCCESS_STATES.has(state)) return "success";
  if (ACTIVE_STATES.has(state)) return "info";
  if (FAILED_STATES.has(state)) return "danger";
  if (NEUTRAL_STATES.has(state)) return "neutral";
  return "warning";
}

export function taskRunTone(state: TaskRunState): StatusTone {
  if (SUCCESS_STATES.has(state)) return "success";
  if (ACTIVE_STATES.has(state)) return "info";
  if (FAILED_STATES.has(state)) return "danger";
  if (state === "abandoned") return "warning";
  if (NEUTRAL_STATES.has(state)) return "neutral";
  return "warning";
}

export const SCHEDULE_KIND_LABELS: Record<ScheduleKind, string> = {
  manual: "Manual",
  interval: "Interval",
  cron: "Cron",
  stream: "On stream data",
};

export function formatSchedule(
  kind: ScheduleKind | null | undefined,
  expr: string | null | undefined,
): string {
  if (!kind) return "—";
  const label = SCHEDULE_KIND_LABELS[kind] ?? kind;
  return expr ? `${label} · ${expr}` : label;
}

const ACCESS_ERROR_CODES = [
  "404",
  "403",
  "not found",
  "no access",
  "forbidden",
];

/**
 * The backend answers the same `404` for an unknown graph/run and for one the
 * caller may not read, deliberately. The UI renders both as 'not found / no
 * access' rather than an error page, and never infers access from its own
 * state; the backend is the boundary.
 */
export function isAccessError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const normalized = message.toLowerCase();
  return ACCESS_ERROR_CODES.some((marker) => normalized.includes(marker));
}

/**
 * A task's SQL laid out one clause per line for reading. Statements the
 * formatter does not know (LakeSpace syntax such as `@stage` paths) stay as stored.
 */
export function formatTaskSql(sql: string): string {
  try {
    return formatSql(sql);
  } catch {
    return sql;
  }
}

const WEEKDAYS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * A schedule in words for the Tasks list (frame 08): "Daily 06:00",
 * "Every 15 min", "Hourly", "Mondays 02:00", "Not scheduled". A cron pattern
 * with no plain reading keeps its expression.
 */
export function describeSchedule(
  kind: ScheduleKind | null | undefined,
  expr: string | null | undefined,
): string {
  if (!kind || kind === "manual") return "Not scheduled";
  if (kind === "stream") return "On new data";
  const text = (expr ?? "").trim();
  if (kind === "interval") {
    const match = /^(\d+)\s*([a-z]+)$/i.exec(text);
    if (!match) return text ? `Every ${text.toLowerCase()}` : "Interval";
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase().replace(/s$/, "");
    if (unit === "hour" && amount === 1) return "Hourly";
    if (unit === "day" && amount === 1) return "Daily";
    const short: Record<string, string> = {
      second: "s",
      minute: "min",
      hour: "h",
      day: amount === 1 ? "day" : "days",
      week: amount === 1 ? "week" : "weeks",
    };
    return `Every ${amount} ${short[unit] ?? unit}`;
  }
  const fields = text.split(/\s+/);
  if (fields.length !== 5) return text ? `Cron · ${text}` : "Cron";
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  const everyDay = dayOfMonth === "*" && month === "*";
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step && hour === "*" && everyDay && dayOfWeek === "*")
    return `Every ${Number(step[1])} min`;
  if (/^\d+$/.test(minute) && hour === "*" && everyDay && dayOfWeek === "*")
    return Number(minute) === 0
      ? "Hourly"
      : `Hourly at :${pad(Number(minute))}`;
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && everyDay) {
    const at = `${pad(Number(hour))}:${pad(Number(minute))}`;
    if (dayOfWeek === "*") return `Daily ${at}`;
    if (dayOfWeek === "1-5") return `Weekdays ${at}`;
    if (/^[0-7]$/.test(dayOfWeek))
      return `${WEEKDAYS[Number(dayOfWeek) % 7]} ${at}`;
  }
  return `Cron · ${text}`;
}

/** Average run time for the list: "42 s", "1m 03s", "1h 05m". */
export function formatAverageTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
    weekday: get("weekday"),
  };
}

/**
 * The next run relative to now in the deployment zone: "14:45" today,
 * "Tomorrow 06:00", "Fri 18:00" within seven days, else "Dec 12, 06:00".
 */
export function formatNextRun(
  value: string | null | undefined,
  timeZone: string,
  now: Date = new Date(),
): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const at = zonedParts(date, timeZone);
  const today = zonedParts(now, timeZone);
  if (at.day === today.day) return at.time;
  const tomorrow = zonedParts(new Date(now.getTime() + 86_400_000), timeZone);
  if (at.day === tomorrow.day) return `Tomorrow ${at.time}`;
  if (date.getTime() - now.getTime() < 7 * 86_400_000)
    return `${at.weekday} ${at.time}`;
  const month = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
  }).format(date);
  return `${month}, ${at.time}`;
}

/** A past run in the deployment zone: "Today 06:00", else "Nov 29 06:00". */
export function formatRunDay(
  value: string | null | undefined,
  timeZone: string,
  now: Date = new Date(),
): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const at = zonedParts(date, timeZone);
  if (at.day === zonedParts(now, timeZone).day) return `Today ${at.time}`;
  const month = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
  }).format(date);
  return `${month} ${at.time}`;
}

/** A run's length in whole units: "12 s", "1m 03s", "—" while it runs. */
export function formatRunLength(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): string {
  if (!startedAt || !finishedAt) return "—";
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? formatAverageTime(ms) : "—";
}
