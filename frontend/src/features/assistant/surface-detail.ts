import type { TurnContext } from "./stream-client";

/**
 * A1 context card meta, "sales_db · 12 lines · saved 2 min ago": the schema
 * (else the database), the open SQL's length and when it was saved; an
 * unsaved file reads "unsaved changes".
 */
export function surfaceDetailOf(context: TurnContext | undefined, now = Date.now()): string | null {
  const parts: string[] = [];
  const place = context?.schema || context?.database;
  if (place) parts.push(place);
  const editor = context?.appContext?.editor;
  // Counted as the editor gutter does, so a trailing newline is a line.
  const text = editor?.text;
  if (text) {
    const lines = text.split("\n").length;
    parts.push(`${lines} ${lines === 1 ? "line" : "lines"}`);
  }
  const savedAt = context?.appContext?.view?.summary?.savedAt;
  if (editor?.dirty) parts.push("unsaved changes");
  else if (typeof savedAt === "string") {
    const minutes = Math.floor((now - Date.parse(savedAt)) / 60_000);
    if (Number.isFinite(minutes) && minutes >= 0)
      parts.push(
        minutes < 1
          ? "saved just now"
          : minutes < 60
            ? `saved ${minutes} min ago`
            : minutes < 1440
              ? `saved ${Math.floor(minutes / 60)} h ago`
              : `saved ${Math.floor(minutes / 1440)} d ago`,
      );
  }
  return parts.join(" · ") || null;
}
