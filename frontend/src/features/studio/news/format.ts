import type { StatusTone } from "@/components/ui/status-badge";
import type { IncidentStatus, Story, StoryEvent } from "./newspaper-api";

const CURRENCY = /^([A-Z]{3}|Rp|\$|€|£|¥)$/;

/** A money unit, such as Rp or USD: its changes read as amounts, not percentages. */
export const isCurrency = (unit: string | null | undefined) => !!unit && CURRENCY.test(unit);

/**
 * A figure with its unit: "Rp 4.82 B", "38,412", "11.8%", "112 SKUs".
 * Currency leads, a percentage sign attaches, every other unit follows.
 * Compact figures keep three significant digits and start at 100,000.
 */
export function formatValue(
  value: number,
  unit: string | null,
  compact = false,
): string {
  const short = compact && Math.abs(value) >= 100_000;
  const parts = new Intl.NumberFormat("en", {
    notation: short ? "compact" : "standard",
    ...(short ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : unit === "%" ? 1 : 2 }),
  }).formatToParts(value);
  const suffix = parts.find((part) => part.type === "compact")?.value;
  const number = parts.filter((part) => part.type !== "compact").map((part) => part.value).join("");
  // A thousand is short enough to sit tight ("286K"); millions and up read better spaced.
  const text = suffix ? (suffix === "K" ? `${number}K` : `${number} ${suffix}`) : number;
  if (!unit) return text;
  if (unit === "%") return `${text}%`;
  return CURRENCY.test(unit) ? `${unit} ${text}` : `${text} ${unit}`;
}

export function formatChange(relative: number | null): string | null {
  if (relative == null) return null;
  const percent = new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(Math.abs(relative) * 100);
  return `${relative > 0 ? "+" : "−"}${percent}%`;
}

/** Dates arrive as calendar days; parse them without a timezone shift. */
export function calendarDay(value: string): Date {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function longDate(value: string): string {
  const date = calendarDay(value);
  const part = (options: Intl.DateTimeFormatOptions) =>
    date.toLocaleDateString("en", options);
  return `${part({ weekday: "long" })}, ${date.getDate()} ${part({ month: "long" })} ${date.getFullYear()}`;
}

export function humanize(name: string): string {
  const text = name.split("_").join(" ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Other cities" for a story sliced by city: the name of its comparison line. */
export function othersName(dimension: string): string {
  const word = humanize(dimension).toLowerCase();
  const plural = /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : /(s|x|ch|sh)$/.test(word) ? `${word}es` : `${word}s`;
  return `Other ${plural}`;
}

/** A business event as the chart notes it: "Courier switch, 18 Nov" over "JNE Express takes Surabaya". */
export function eventMark(story: Story, event: StoryEvent): { date: string; title: string; detail: string } {
  const day = calendarDay(event.date);
  const when = `${day.getDate()} ${day.toLocaleDateString("en", { month: "short" })}`;
  return {
    date: event.date,
    title: `${humanize(event.dimension)} switch, ${when}`,
    detail: story.slice ? `${event.value} takes ${story.slice.value}` : `${event.previous ?? "—"} to ${event.value}`,
  };
}

export function kicker(story: Story): string {
  return story.slice
    ? `${humanize(story.slice.dimension)} · ${story.slice.value}`
    : "Whole view";
}

/** The desk a story belongs to: its Semantic View, named for a reader. */
export function desk(story: Pick<Story, "view_name">): string {
  return story.view_name ? humanize(story.view_name) : "";
}

/** The reader's own order from the server; the edition's order when absent. */
export function byPriority(a: Story, b: Story): number {
  if (a.score != null && b.score != null && a.score !== b.score)
    return b.score - a.score;
  return (
    Number(b.severity === "critical") - Number(a.severity === "critical") ||
    a.rank - b.rank
  );
}

export type Tone = "good" | "bad" | "neutral";

/**
 * Whether the change is good for the business. The model judges each metric
 * once; when it has not, a rise reads as good and a fall as bad.
 */
export function tone(story: Story): Tone {
  if (story.impact === "favorable") return "good";
  if (story.impact === "unfavorable") return "bad";
  if (story.impact === "neutral") return "neutral";
  return story.change > 0 ? "good" : "bad";
}

export const TONE_TEXT: Record<Tone, string> = {
  good: "text-success-strong",
  bad: "text-destructive",
  neutral: "text-foreground",
};

/** "−34.6% (−IDR 134.6M)": the relative and absolute change together. */
export function deltaLine(story: Story): string {
  const sign = story.change > 0 ? "+" : "−";
  const amount = `${sign}${formatValue(Math.abs(story.change), story.unit, true)}`;
  const relative = formatChange(story.relative_change);
  return relative ? `${relative} (${amount})` : amount;
}

export function weekdayName(story: Story): string {
  return calendarDay(story.edition_date).toLocaleDateString("en", { weekday: "long" });
}

/** How a reader names each incident state, and the badge tone it takes (N5). */
export const INCIDENT_STATUS: Record<IncidentStatus, { label: string; tone: StatusTone }> = {
  OPEN: { label: "New", tone: "warning" },
  TRIAGED: { label: "Triaged", tone: "neutral" },
  INVESTIGATING: { label: "Investigating", tone: "info" },
  DECISION_PENDING: { label: "Decision pending", tone: "warning" },
  ACTION_IN_PROGRESS: { label: "Action in progress", tone: "info" },
  OBSERVING: { label: "Observing the outcome", tone: "info" },
  RESOLVED: { label: "Resolved", tone: "success" },
  DISMISSED: { label: "Dismissed", tone: "neutral" },
};
