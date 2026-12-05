export function assistantCollapsedToPersist(open: boolean): boolean {
  return !open;
}

/**
 * Panel width bounds, in CSS pixels. MIN keeps the transcript readable (roughly
 * the original `w-[22rem]`); MAX stops the panel from consuming a viewport that
 * would squeeze the page content out of usefulness. The clamp is the single
 * source of truth for both the drag handle and a persisted value read back.
 */
export const ASSISTANT_MIN_WIDTH = 320;
export const ASSISTANT_MAX_WIDTH = 720;
export const ASSISTANT_DEFAULT_WIDTH = 352;
/** Beside a SQL file under review (frame 02b), a narrower default that leaves the diff room. */
export const ASSISTANT_FILE_REVIEW_WIDTH = 300;

export function clampAssistantWidth(width: number): number {
  if (!Number.isFinite(width)) return ASSISTANT_DEFAULT_WIDTH;
  return Math.min(
    ASSISTANT_MAX_WIDTH,
    Math.max(ASSISTANT_MIN_WIDTH, Math.round(width)),
  );
}

/** Cookie name for the persisted width; mirrors the other UI prefs. */
export const ASSISTANT_WIDTH_COOKIE = "assistant_width";

export function parseAssistantWidth(value: string | undefined): number {
  if (!value) return ASSISTANT_DEFAULT_WIDTH;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return ASSISTANT_DEFAULT_WIDTH;
  return clampAssistantWidth(parsed);
}
