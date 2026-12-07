/**
 * Engine counters for one statement (frames 02n, 02o). The LakeSpace engine
 * records rows scanned, bytes read, the planner's row estimate and peak
 * memory; other engines report none of them, so every field is optional and
 * the page shows only the counters it receives. LakeSpace keeps no data cache, so
 * there is no cache figure.
 */
export type QueryStatistics = {
  rows_scanned?: number | null;
  bytes_read?: number | null;
  estimated_rows?: number | null;
  peak_memory_bytes?: number | null;
  /** The rest of the engine's record of the statement (`DESCRIBE QUERY`). */
  pool?: string | null;
  kind?: string | null;
  state?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
};

/** The query profile's rows: the engine's record of one run, only the fields it gave. */
export function profileRows(stats: QueryStatistics | null | undefined): Array<[string, string]> {
  if (!stats) return [];
  const when = (value: string | null | undefined) =>
    value ? new Date(value).toLocaleString(undefined, { hourCycle: "h23" }) : null;
  const rows: Array<[string, string | null]> = [
    ["State", stats.state ? stats.state[0].toUpperCase() + stats.state.slice(1) : null],
    ["Kind", stats.kind ? stats.kind[0].toUpperCase() + stats.kind.slice(1) : null],
    ["Pool", stats.pool ?? null],
    ["Started", when(stats.started_at)],
    ["Finished", when(stats.finished_at)],
    ["Rows scanned", stats.rows_scanned != null ? stats.rows_scanned.toLocaleString() : null],
    ["Estimated rows", stats.estimated_rows != null ? stats.estimated_rows.toLocaleString() : null],
    ["Data read", stats.bytes_read != null ? compactBytes(stats.bytes_read) : null],
    ["Peak memory", stats.peak_memory_bytes != null ? compactBytes(stats.peak_memory_bytes) : null],
  ];
  return rows.filter((row): row is [string, string] => row[1] != null);
}

/** One row of the running-statements list, as far as progress needs it. */
export type ActiveStatement = {
  user?: string;
  role?: string;
  progress?: QueryStatistics | null;
};

/**
 * The progress of the caller's running statement, or null when it cannot be
 * told apart: only a statement of this user under this role that reports
 * counters counts, and two such statements are ambiguous.
 */
export function runningProgress(
  items: readonly ActiveStatement[] | undefined,
  user: string,
  role: string,
): QueryStatistics | null {
  if (!items || !user) return null;
  const mine = items.filter(
    (item) => item.user === user && (item.role ?? "") === role && item.progress?.rows_scanned != null,
  );
  return mine.length === 1 ? (mine[0].progress ?? null) : null;
}

/** 4.9M, 312K, 980: a count at a glance. */
export function compactCount(value: number): string {
  const abs = Math.abs(value);
  const scaled = (n: number, unit: string) => `${Number(n.toPrecision(n < 10 ? 2 : 3))}${unit}`;
  if (abs >= 1e9) return scaled(value / 1e9, "B");
  if (abs >= 1e6) return scaled(value / 1e6, "M");
  if (abs >= 1e3) return scaled(value / 1e3, "K");
  return Math.round(value).toLocaleString();
}

/** 312 MB, 1.4 GB: decimal units, as the engine counts bytes. */
export function compactBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let unit = 0;
  while (Math.abs(n) >= 1000 && unit < units.length - 1) {
    n /= 1000;
    unit += 1;
  }
  const shown = unit === 0 ? Math.round(n) : Number(n.toPrecision(n < 10 ? 2 : 3));
  return `${shown} ${units[unit]}`;
}

/** The Query details tiles the counters fill, in frame order. */
export function statisticTiles(stats: QueryStatistics | null | undefined): Array<[string, string]> {
  if (!stats) return [];
  const tiles: Array<[string, string]> = [];
  if (stats.rows_scanned != null) tiles.push(["Rows scanned", compactCount(stats.rows_scanned)]);
  if (stats.bytes_read != null) tiles.push(["Data read", compactBytes(stats.bytes_read)]);
  if (stats.peak_memory_bytes != null) tiles.push(["Peak memory", compactBytes(stats.peak_memory_bytes)]);
  return tiles;
}

/**
 * "2.1M of about 4.9M rows scanned · 134 MB read" and the bar's share, from
 * whatever counters the statement reports so far.
 */
export function progressLine(stats: QueryStatistics): { text: string; share: number | null } {
  const scanned = stats.rows_scanned ?? 0;
  const estimate = stats.estimated_rows;
  const rows =
    estimate != null && estimate > 0
      ? `${compactCount(scanned)} of about ${compactCount(estimate)} rows scanned`
      : `${compactCount(scanned)} rows scanned`;
  const read = stats.bytes_read != null ? ` · ${compactBytes(stats.bytes_read)} read` : "";
  const share = estimate != null && estimate > 0 ? Math.min(1, scanned / estimate) : null;
  return { text: `${rows}${read}`, share };
}
