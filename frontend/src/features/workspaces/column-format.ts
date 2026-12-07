import { useCallback, useSyncExternalStore } from "react";

/**
 * How a number column reads (02h, 02q): plain, as money in one currency, or
 * as a percent. Set from a column's ⋯ menu; the table and the chart both use
 * it. A SQL file has no settings of its own on the server yet, so the formats
 * are kept per file in this browser.
 */
export type ColumnFormat = { kind: "number" } | { kind: "percent" } | { kind: "currency"; currency: string };

export const CURRENCIES: Array<[code: string, label: string]> = [
  ["USD", "US dollar"],
  ["EUR", "Euro"],
  ["GBP", "British pound"],
  ["IDR", "Indonesian rupiah"],
  ["JPY", "Japanese yen"],
  ["SGD", "Singapore dollar"],
];

type Formats = Record<string, ColumnFormat>;

const KEY = (fileId: string) => `lakespace.workspaces.column-formats.${fileId}`;
const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string | null; value: Formats }>();
const EMPTY: Formats = {};

function valid(format: unknown): format is ColumnFormat {
  if (!format || typeof format !== "object") return false;
  const kind = (format as { kind?: unknown }).kind;
  if (kind === "number" || kind === "percent") return true;
  const currency = (format as { currency?: unknown }).currency;
  return kind === "currency" && typeof currency === "string" && CURRENCIES.some(([code]) => code === currency);
}

export function readColumnFormats(fileId: string | null): Formats {
  if (!fileId) return EMPTY;
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY(fileId));
  } catch {
    raw = null;
  }
  const hit = cache.get(fileId);
  if (hit && hit.raw === raw) return hit.value;
  let value: Formats;
  try {
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    value = Object.fromEntries(Object.entries(parsed).filter(([, format]) => valid(format))) as Formats;
  } catch {
    value = EMPTY;
  }
  cache.set(fileId, { raw, value });
  return value;
}

export function writeColumnFormat(fileId: string, column: string, format: ColumnFormat) {
  const next = { ...readColumnFormats(fileId) };
  if (format.kind === "number") delete next[column];
  else next[column] = format;
  try {
    localStorage.setItem(KEY(fileId), JSON.stringify(next));
  } catch {
    // Storage blocked: the format lasts until the page reloads.
    cache.set(fileId, { raw: JSON.stringify(next), value: next });
  }
  for (const listener of listeners) listener();
}

/** The open file's column formats and a setter. */
export function useColumnFormats(fileId: string | null) {
  const formats = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => readColumnFormats(fileId),
    () => EMPTY,
  );
  const setFormat = useCallback(
    (column: string, format: ColumnFormat) => {
      if (fileId) writeColumnFormat(fileId, column, format);
    },
    [fileId],
  );
  return { formats, setFormat };
}

function symbolOf(currency: string): string {
  try {
    const part = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" })
      .formatToParts(0)
      .find((item) => item.type === "currency");
    return part?.value ?? currency;
  } catch {
    return currency;
  }
}

/** Puts a format around an already formatted number: "$412.3k", "8.4%". */
export function withFormat(text: string, format: ColumnFormat | undefined): string {
  if (!format || format.kind === "number") return text;
  if (format.kind === "percent") return `${text}%`;
  const negative = text.startsWith("-") || text.startsWith("−");
  const body = negative ? text.slice(1) : text;
  return `${negative ? "−" : ""}${symbolOf(format.currency)}${body}`;
}

export function formatLabel(format: ColumnFormat | undefined): string {
  if (!format || format.kind === "number") return "Number";
  if (format.kind === "percent") return "Percent";
  return CURRENCIES.find(([code]) => code === format.currency)?.[1] ?? format.currency;
}

let version = 0;
listeners.add(() => {
  version += 1;
});

/** Re-renders when any file's column formats change; read them with readColumnFormats. */
export function useColumnFormatVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
    () => 0,
  );
}
