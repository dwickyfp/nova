import { useSyncExternalStore } from "react";

/** RULES §5b: Compact is under 640 px, Medium 640–1023 px, then Expanded and Wide. */
export const COMPACT_QUERY = "(max-width: 639px)";
export const MEDIUM_QUERY = "(min-width: 640px) and (max-width: 1023px)";
/** Under 1280 px the sidebar starts as the rail. */
export const RAIL_QUERY = "(max-width: 1279px)";

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (callback) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", callback);
      return () => list.removeEventListener("change", callback);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export type StudioSize = "compact" | "medium" | "wide";

/** The layout state LakeStudio draws: phone (mkit `phone`), tablet (mkit `tablet`) or the desktop layout. */
export function useStudioSize(): StudioSize {
  const compact = useMedia(COMPACT_QUERY);
  const medium = useMedia(MEDIUM_QUERY);
  return compact ? "compact" : medium ? "medium" : "wide";
}
