import { useCallback, useState } from "react";

/** The server returns at most this many rows for one statement. */
export const SERVER_ROW_CEILING = 10_000;

/** The Row limit choices in the run menu (frame 02i); null is "No limit". */
export const ROW_LIMITS: readonly (number | null)[] = [100, 1_000, 10_000, null];

const STORAGE_KEY = "lakespace.workspaces.row-limit";
const DEFAULT_LIMIT = 1_000;

function readLimit(): number | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "none") return null;
    const value = Number(stored);
    return ROW_LIMITS.includes(value) ? value : DEFAULT_LIMIT;
  } catch {
    return DEFAULT_LIMIT;
  }
}

/** The rows a run asks for: "No limit" asks for the server ceiling. */
export function maxRowsFor(limit: number | null): number {
  return limit ?? SERVER_ROW_CEILING;
}

export function rowLimitLabel(limit: number | null): string {
  return limit === null ? "No limit" : `${limit.toLocaleString("en-US")} rows`;
}

/** The row limit this browser last picked, 1,000 rows until then. */
export function useRowLimit() {
  const [limit, setLimitState] = useState<number | null>(readLimit);
  const setLimit = useCallback((next: number | null) => {
    setLimitState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next === null ? "none" : String(next));
    } catch {
      // The choice still applies to this page.
    }
  }, []);
  return [limit, setLimit] as const;
}
