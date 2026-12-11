import { isEditableName, isNotebookName } from "@/features/workspaces/notebook/names";
import { GREETING, daypartAt } from "@/features/studio/greeting";

/** One run from `/query/history`: the signed-in user's own queries. */
export type QueryRun = {
  log_id: string;
  query_id: string;
  event_time: string;
  sql_text: string;
  status?: string;
  duration_ms?: number | null;
  rows_affected?: number | null;
  database_name: string | null;
  schema_name: string | null;
  file_id: string | null;
  /** The role the query ran as. */
  active_role?: string | null;
};

export type QueryHistoryResponse = { items: QueryRun[]; total: number };

/** `/query/history/stats` for the signed-in user over a time window. */
export type QueryStats = {
  total: number;
  avg_duration_ms: number | null;
  error_count: number;
  success_count: number;
  error_rate: number;
};

export type WorkspaceTreeResponse = {
  entries: {
    id: string;
    name: string;
    path: string;
    entry_type: string;
    created_at: string | null;
    updated_at: string | null;
  }[];
};

export type RecentType = "query" | "notebook" | "file" | "dashboard" | "agent";

export type RecentWorkItem = {
  id: string;
  title: string;
  type: RecentType;
  location: string;
  edited: string;
  sortTime: number;
  fileId: string | null;
  sql: string | null;
  /** A dashboard opens in Studio's Dataviz tab. */
  dashboard?: { id: string; space: string };
  /** An agent opens in Studio. */
  agent?: string;
};

/** P1b: the agents the caller can open in Studio, most recently changed first. */
export function buildRecentAgentItems(
  agents: { agent_id: string; name: string; updated_at: string }[],
  now = Date.now(),
): RecentWorkItem[] {
  return agents
    .map((agent) => ({
      id: `agent:${agent.agent_id}`,
      title: agent.name,
      type: "agent" as const,
      location: "Studio",
      edited: formatRelativeTime(agent.updated_at, now),
      sortTime: toTime(agent.updated_at),
      fileId: null,
      sql: null,
      agent: agent.agent_id,
    }))
    .sort((a, b) => b.sortTime - a.sortTime);
}

/** A dashboard the caller's role can open, from the Dataviz document list. */
export type RecentDashboard = { id: string; title: string; updatedAt: string; space: { id: string; name: string } };

export const RECENT_WORK_LIMIT = 10;
/** The most runs one history page returns; the chart counts at most this many. */
export const CHART_RUN_LIMIT = 500;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** A half-open time window `[from, to)` sent as ISO instants. */
export type Window = { from: Date; to: Date };

export function startOfDay(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Today so far, and the same stretch of an earlier day `daysBack` days ago. */
export function todayWindow(now: Date, daysBack = 0): Window {
  const from = new Date(startOfDay(now).getTime() - daysBack * DAY);
  return { from, to: new Date(now.getTime() - daysBack * DAY) };
}

/** The last seven days, or the seven days before them. */
export function weekWindow(now: Date, previous = false): Window {
  const to = previous ? new Date(now.getTime() - 7 * DAY) : now;
  return { from: new Date(to.getTime() - 7 * DAY), to };
}

export function windowParams(window: Window): URLSearchParams {
  return new URLSearchParams({
    date_from: window.from.toISOString(),
    date_to: window.to.toISOString(),
  });
}

/** Percentage change, or null when there is nothing to compare against. */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

export function formatPercent(value: number): string {
  const rounded = Math.abs(value) >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  if (rounded === 0) return "0%";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}%`;
}

export function formatSignedCount(value: number): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "−"}${Math.abs(value).toLocaleString()}`;
}

export function formatCount(value: number): string {
  if (value >= 1_000_000_000) return `${trimFixed(value / 1_000_000_000)}B`;
  if (value >= 1_000_000) return `${trimFixed(value / 1_000_000)}M`;
  return value.toLocaleString();
}

function trimFixed(value: number): string {
  return value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2).replace(/\.?0+$/, "");
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** Runs per local hour of the day, 0–23. */
export function hourlyCounts(runs: QueryRun[]): number[] {
  const counts = Array.from({ length: 24 }, () => 0);
  for (const run of runs) {
    const time = toTime(run.event_time);
    if (!time) continue;
    counts[new Date(time).getHours()] += 1;
  }
  return counts;
}

export function toTime(value: string | null | undefined): number {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/** "Just now", "12 min ago", "2 h ago", "Yesterday", "3 d ago", then a date. */
export function formatRelativeTime(value: string | null | undefined, now = Date.now()): string {
  const time = toTime(value);
  if (!time) return "—";
  const diff = now - time;
  if (diff < 60_000) return "Just now";
  if (diff < HOUR) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} h ago`;
  if (diff < 2 * DAY) return "Yesterday";
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} d ago`;
  const date = new Date(time);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
  });
}

/** The same daypart rule as Astro's welcome, so Home and Astro never disagree. */
export function greeting(now: Date): string {
  return GREETING[daypartAt(now.getHours())];
}

export function compactSql(sql: string): string {
  const compact = sql.replace(/\s+/g, " ").trim();
  if (!compact) return "Untitled query";
  return compact.length > 72 ? `${compact.slice(0, 72).trim()}…` : compact;
}

/** Notebooks and uploaded data are not queries; label them as what they are. */
export function workspaceEntryType(name: string): RecentType {
  if (isNotebookName(name)) return "notebook";
  return isEditableName(name) ? "query" : "file";
}

/** Workspace files and saved-file query runs, newest first. */
export function buildRecentWorkItems({
  workspace,
  queryHistory,
  dashboards = [],
  now = Date.now(),
}: {
  workspace?: WorkspaceTreeResponse;
  queryHistory?: QueryHistoryResponse;
  dashboards?: RecentDashboard[];
  now?: number;
}): RecentWorkItem[] {
  const workspaceItems: RecentWorkItem[] =
    workspace?.entries
      .filter((entry) => entry.entry_type === "file")
      .map((entry) => {
        const updatedAt = entry.updated_at ?? entry.created_at;
        return {
          id: `workspace:${entry.id}`,
          title: entry.name,
          type: workspaceEntryType(entry.name),
          location: entry.path || "Worksheets",
          edited: formatRelativeTime(updatedAt, now),
          sortTime: toTime(updatedAt),
          fileId: entry.id,
          sql: null,
        };
      }) ?? [];

  const queryItems: RecentWorkItem[] =
    queryHistory?.items.map((item) => {
      const location = [item.database_name, item.schema_name].filter(Boolean).join(".");
      return {
        id: `query:${item.log_id || item.query_id}`,
        title: compactSql(item.sql_text),
        type: "query" as const,
        location: location || "Query history",
        edited: formatRelativeTime(item.event_time, now),
        sortTime: toTime(item.event_time),
        fileId: item.file_id,
        sql: item.sql_text,
      };
    }) ?? [];

  const dashboardItems: RecentWorkItem[] = dashboards.map((item) => ({
    id: `dashboard:${item.id}`,
    title: item.title,
    type: "dashboard" as const,
    location: `Studio / ${item.space.name}`,
    edited: formatRelativeTime(item.updatedAt, now),
    sortTime: toTime(item.updatedAt),
    fileId: null,
    sql: null,
    dashboard: { id: item.id, space: item.space.id },
  }));

  return [...workspaceItems, ...queryItems, ...dashboardItems]
    .sort((a, b) => b.sortTime - a.sortTime || a.title.localeCompare(b.title))
    .slice(0, RECENT_WORK_LIMIT);
}

export function isFailedRun(run: QueryRun): boolean {
  const status = (run.status ?? "").toUpperCase();
  return status === "ERROR" || status === "FAILED" || status === "FAILURE";
}
