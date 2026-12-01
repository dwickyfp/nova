/** Formatting for the result grid, its distribution strip and query history. */

type Cell = string | number | boolean | null;
export type ColumnKind = "text" | "number" | "date" | "boolean";

const NUMERIC = /^-?\d+(\.\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;

/** A column's kind, from its first non-null value. */
export function columnKind(rows: Cell[][], index: number): ColumnKind {
  const sample = rows.find((row) => row[index] !== null && row[index] !== undefined)?.[index];
  if (typeof sample === "number") return "number";
  if (typeof sample === "boolean") return "boolean";
  if (typeof sample === "string") {
    if (DATE.test(sample)) return "date";
    if (NUMERIC.test(sample)) return "number";
  }
  return "text";
}

/** Groups the integer digits without converting, so DECIMAL text keeps its precision. */
export function formatNumber(value: Cell): string {
  const text = String(value);
  if (!NUMERIC.test(text)) return text;
  const [whole, fraction] = text.split(".");
  const sign = whole.startsWith("-") ? "-" : "";
  const digits = sign ? whole.slice(1) : whole;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${grouped}${fraction !== undefined ? `.${fraction}` : ""}`;
}

/** Both ends of a range use the unit of its larger end: "0.40M – 4.81M". */
function compact(value: number, scale: number): string {
  if (scale >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (scale >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (Math.abs(value) >= 1000 || Number.isInteger(value) || scale >= 100)
    return Math.round(value).toLocaleString("en-US");
  // Small fractions (rates, ratios) keep three significant digits: "0.012".
  return value.toLocaleString("en-US", { maximumSignificantDigits: 3 });
}

function shortDate(text: string): string {
  const date = new Date(`${text.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return text.slice(0, 10);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

type Distribution = { bins: number[] | null; note: string };

/** The strip under a header: value bins for numbers, the range and distinct count. */
export function columnDistribution(rows: Cell[][], index: number, kind: ColumnKind): Distribution {
  const values = rows.map((row) => row[index]).filter((value) => value !== null && value !== undefined);
  if (!values.length) return { bins: null, note: "All null" };
  if (kind === "number") {
    const numbers = values.map(Number).filter((value) => Number.isFinite(value));
    if (!numbers.length) return { bins: null, note: "" };
    const min = Math.min(...numbers);
    const max = Math.max(...numbers);
    const bins = new Array<number>(6).fill(0);
    for (const value of numbers) {
      const slot = max === min ? 0 : Math.min(5, Math.floor(((value - min) / (max - min)) * 6));
      bins[slot] += 1;
    }
    const scale = Math.max(Math.abs(min), Math.abs(max));
    return {
      bins,
      note: min === max ? compact(min, scale) : `${compact(min, scale)} – ${compact(max, scale)}`,
    };
  }
  if (kind === "date") {
    const texts = values.map(String).sort();
    const first = texts[0];
    const last = texts[texts.length - 1];
    const counts = new Map<string, number>();
    for (const text of texts) counts.set(text.slice(0, 10), (counts.get(text.slice(0, 10)) ?? 0) + 1);
    const days = [...counts.values()].slice(0, 6);
    return {
      bins: days.length > 1 ? [...days, ...new Array<number>(6 - days.length).fill(0)] : null,
      note: first === last ? shortDate(first) : `${shortDate(first)} – ${shortDate(last)}`,
    };
  }
  const distinct = new Set(values.map(String)).size;
  return { bins: null, note: `${distinct.toLocaleString("en-US")} unique` };
}


/** "2 min ago", "1 h ago", then the date for anything older than a day. */
export function formatHistoryTime(iso: string, now = new Date()) {
  if (!iso) return ""
  const d = new Date(iso)
  const minutes = Math.round((now.getTime() - d.getTime()) / 60000)
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

