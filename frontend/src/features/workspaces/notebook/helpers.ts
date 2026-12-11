import type { CellKind, RuntimeStatus } from "./types";

export const LAKESPACE_TABLE_MIME = "application/x-lakespace-table";

/** Starter code for a data file dropped onto the notebook. */
export function cellForFile(path: string): { kind: CellKind; source: string } | null {
  const quoted = `'${path.replace(/'/g, "''")}'`;
  const lower = path.toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
    return { kind: "sql", source: `SELECT *\nFROM read_csv(${quoted})\nLIMIT 100` };
  }
  if (lower.endsWith(".parquet")) {
    return { kind: "sql", source: `SELECT *\nFROM read_parquet(${quoted})\nLIMIT 100` };
  }
  if (lower.endsWith(".json") || lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) {
    return { kind: "sql", source: `SELECT *\nFROM read_json(${quoted})\nLIMIT 100` };
  }
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    return {
      kind: "python",
      source: `import pandas as pd\n\nsheet = pd.read_excel(${quoted})\nsheet.head(100)`,
    };
  }
  return null;
}

/** Text a reader sees for one table value. */
export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? value.toLocaleString("en-US")
      : value.toLocaleString("en-US", { maximumFractionDigits: 6 });
  }
  return String(value);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

type Tone = "neutral" | "busy" | "ready" | "danger";

export const RUNTIME_STATE: Record<RuntimeStatus, { label: string; tone: Tone }> = {
  ABSENT: { label: "Not started", tone: "neutral" },
  PROVISIONING: { label: "Starting", tone: "busy" },
  STARTING: { label: "Starting", tone: "busy" },
  BOOTSTRAPPING: { label: "Preparing", tone: "busy" },
  READY: { label: "Ready", tone: "ready" },
  BUSY: { label: "Running", tone: "busy" },
  STOPPING: { label: "Stopping", tone: "busy" },
  STOPPED: { label: "Stopped", tone: "neutral" },
  FAILED: { label: "Failed to start", tone: "danger" },
  LOST: { label: "Stopped unexpectedly", tone: "danger" },
};

export const DOT: Record<Tone, string> = {
  neutral: "bg-muted-foreground/50",
  busy: "bg-info",
  ready: "bg-success",
  danger: "bg-destructive",
};

export function isLive(status: RuntimeStatus) {
  return !["ABSENT", "STOPPED", "FAILED", "LOST", "STOPPING"].includes(status);
}


/**
 * Whether notebook HTML needs scripts to show anything (plotly) or nests a
 * frame whose page does (PyGWalker). A nested frame inherits the outer
 * frame's sandbox, so it can only run when the outer one may.
 */
export function needsScripts(markup: string): boolean {
  return /<(?:script|iframe)[\s>]/i.test(markup);
}

/**
 * The page interactive output runs in (`public/output-frame.html`). A
 * `srcdoc` frame would inherit the app's own Content-Security-Policy, which
 * allows no inline scripts; this page is served with
 * {@link INTERACTIVE_POLICY} as its own policy instead
 * (`docker/frontend/nginx.conf`), and receives the output by `postMessage`.
 */
export const OUTPUT_FRAME = "/output-frame.html";

/** CSP of an interactive output: inline and blob scripts, and no network at all. */
export const INTERACTIVE_POLICY =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; " +
  "style-src 'unsafe-inline' blob: data:; img-src data: blob:; font-src data: blob:; " +
  "connect-src data: blob:; worker-src blob:; frame-src blob: data:";

/**
 * Runs first in an interactive output frame. The frame has an opaque origin,
 * so the browser refuses it localStorage, sessionStorage and cookies; pages
 * such as PyGWalker stop when those throw. This gives the frame in-memory
 * stand-ins that last as long as the output is shown and reach nothing else.
 */
export const STORAGE_SHIM =
  "(function(){function m(){var d={};return{getItem:function(k){return Object.prototype." +
  "hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:" +
  "function(k){delete d[k]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]" +
  "||null},get length(){return Object.keys(d).length}}}['localStorage','sessionStorage']." +
  "forEach(function(n){try{window[n].length}catch(e){Object.defineProperty(window,n,{value:" +
  "m(),configurable:true})}});try{document.cookie}catch(e){Object.defineProperty(document," +
  "'cookie',{get:function(){return ''},set:function(){},configurable:true})}})();";

export type ColumnKind = "number" | "text" | "date" | "timestamp" | "time" | "boolean" | "nested" | "binary" | "other";

/**
 * What kind of values a column holds, from the type name DuckDB, Arrow,
 * pandas or polars reports (BIGINT, DECIMAL(18,2), int64, VARCHAR, str,
 * TIMESTAMP WITH TIME ZONE, datetime64[ns], STRUCT(...), ...).
 */
export function columnKind(type: string): ColumnKind {
  const t = type.trim().toLowerCase();
  if (/^(struct|map|union|list|array|json)\b|\[\]$|^(dict|list)$/.test(t)) return "nested";
  if (/^(bool|boolean|logical)$/.test(t)) return "boolean";
  if (/^(timestamp|datetime)/.test(t)) return "timestamp";
  if (/^date/.test(t)) return "date";
  if (/^(time|interval|timedelta|duration)/.test(t)) return "time";
  if (
    /^(u?int|u?tinyint|u?smallint|u?bigint|hugeint|uhugeint|integer|largeint|decimal|numeric|float|double|real|number)/.test(
      t,
    )
  ) {
    return "number";
  }
  if (/^(varchar|char|text|string|str|object|uuid|enum|category|large_string|utf8)/.test(t)) return "text";
  if (/^(blob|binary|bytea|bytes|varbinary)/.test(t)) return "binary";
  return "other";
}

/**
 * Whether a plain key press (Enter, j, k, a, b …) belongs to the control that
 * has focus rather than to the notebook's cell shortcuts: a button or link
 * inside the canvas, such as Cell actions, the insert row or the outline.
 */
export function controlOwnsKey(target: HTMLElement, canvas: EventTarget): boolean {
  return target !== canvas && Boolean(target.closest('button, a[href], [role="button"]'));
}

/** The page a notebook output frame shows: the markup under its policy, with
 * the storage stand-ins and the height reporter for interactive output. */
export function framePage(
  markup: string,
  interactive: boolean,
  colors: { foreground: string; background: string; border: string },
): string {
  const policy = interactive
    ? INTERACTIVE_POLICY
    : "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
  const sizing = interactive
    ? "<script>(function(){var send=function(){parent.postMessage({lakespaceFrameHeight:" +
      "document.documentElement.scrollHeight},'*')};new ResizeObserver(send)" +
      ".observe(document.documentElement);window.addEventListener('load',send);send()})()</script>"
    : "";
  const shim = interactive ? `<script>${STORAGE_SHIM}</script>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${shim}<style>body{margin:8px;font:13px/1.45 system-ui,sans-serif;color:${colors.foreground};background:${colors.background}}table{border-collapse:collapse}td,th{border:1px solid ${colors.border};padding:2px 6px}</style></head><body>${markup}${sizing}</body></html>`;
}
