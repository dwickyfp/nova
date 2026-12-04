import type { Story } from "./newspaper-api";

const CURRENCY = /^([A-Z]{3}|Rp|\$|€|£|¥)$/;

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
