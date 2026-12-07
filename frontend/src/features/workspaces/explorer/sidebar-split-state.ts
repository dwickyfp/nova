import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

/**
 * How a person split the workspace panel between Workspace files (top) and
 * Database explorer (bottom), and whether they minimized Database explorer to
 * the label bar at the bottom. It is a view preference, so it stays in this
 * browser, kept apart for each person who signs in here.
 */
export interface SidebarSplit {
  /** Height of the Workspace files section in px; null keeps its natural height. */
  filesHeight: number | null;
  databasesMinimized: boolean;
}

/** The smallest Workspace files section: header, search, Add new and about two rows. */
export const FILES_MIN_HEIGHT = 120;
/** The smallest Database explorer section: header, search and about two rows. */
export const DATABASES_MIN_HEIGHT = 120;
/** One arrow key press; Shift moves four times as far. */
export const SPLIT_KEY_STEP = 16;

const DEFAULT_SPLIT: SidebarSplit = { filesHeight: null, databasesMinimized: false };

export const sidebarSplitKey = (user: string) => `lakespace.workspaces.sidebar-split.${user || "anonymous"}`;

export function readSidebarSplit(user: string): SidebarSplit {
  try {
    const parsed = JSON.parse(localStorage.getItem(sidebarSplitKey(user)) ?? "{}") as Partial<SidebarSplit> | null;
    const height = parsed?.filesHeight;
    return {
      filesHeight:
        typeof height === "number" && Number.isFinite(height) ? Math.max(FILES_MIN_HEIGHT, Math.round(height)) : null,
      databasesMinimized: parsed?.databasesMinimized === true,
    };
  } catch {
    return DEFAULT_SPLIT;
  }
}

export function useSidebarSplit(user: string) {
  const [split, setSplit] = useState<SidebarSplit>(() => readSidebarSplit(user));
  const loadedFor = useRef(user);
  useEffect(() => {
    if (loadedFor.current === user) return;
    loadedFor.current = user;
    setSplit(readSidebarSplit(user));
  }, [user]);
  const update = useCallback(
    (change: Partial<SidebarSplit>) => {
      setSplit((current) => {
        const next = { ...current, ...change };
        try {
          localStorage.setItem(sidebarSplitKey(user), JSON.stringify(next));
        } catch {
          // Storage unavailable: the split holds for this visit only.
        }
        return next;
      });
    },
    [user],
  );
  const setFilesHeight = useCallback((filesHeight: number | null) => update({ filesHeight }), [update]);
  const setDatabasesMinimized = useCallback(
    (databasesMinimized: boolean) => update({ databasesMinimized }),
    [update],
  );
  return { split, setFilesHeight, setDatabasesMinimized };
}

/**
 * The Workspace files section's size under the split: a set height that never
 * leaves Database explorer less than its minimum, or its natural height.
 */
export function filesSectionStyle(filesHeight: number | null): CSSProperties | undefined {
  if (filesHeight === null) return undefined;
  return {
    height: filesHeight,
    minHeight: `min(${FILES_MIN_HEIGHT}px, 100%)`,
    maxHeight: `calc(100% - ${DATABASES_MIN_HEIGHT + 1}px)`,
  };
}

export function clampFilesHeight(height: number, panelHeight: number) {
  const max = Math.max(FILES_MIN_HEIGHT, panelHeight - DATABASES_MIN_HEIGHT - 1);
  return Math.round(Math.min(max, Math.max(FILES_MIN_HEIGHT, height)));
}
