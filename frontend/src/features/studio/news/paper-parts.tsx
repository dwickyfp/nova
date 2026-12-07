import { ArrowDown, ArrowRight, ArrowUp, BadgeCheck, Check, ChevronLeft, ChevronRight, Sparkle, TrendingDown, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { StatusBadge } from "@/components/ui/status-badge";
import { MiniBars, Sparkline, tickLabel, type ChartTone } from "./charts";
import { CityMap } from "./city-map";
import { calendarDay, formatChange, formatValue, humanize, longDate, tone, type Tone } from "./format";
import type { Condition, Newspaper, NewspaperSection, Story } from "./newspaper-api";

// ── Small shared pieces ────────────────────────────────────────────────────

export const TONE_CLASS: Record<Tone, string> = {
  good: "text-status-success",
  bad: "text-status-danger",
  neutral: "text-ink-secondary",
};
export const TONE_CHART: Record<Tone, ChartTone> = { good: "success", bad: "danger", neutral: "muted" };

export function clock(value: string | null | undefined, timeZone?: string | null) {
  if (!value) return "";
  try {
    return new Date(value).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timeZone ?? undefined,
    });
  } catch {
    return new Date(value).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
}

/** "2 h ago" for a recent pressing, the clock time for an older one. */
export function since(value: string | null | undefined, timeZone?: string | null, now = Date.now()) {
  if (!value) return "";
  const minutes = Math.round((now - new Date(value).getTime()) / 60_000);
  if (minutes >= 0 && minutes < 60) return `${Math.max(1, minutes)} min ago`;
  if (minutes >= 60 && minutes < 6 * 60) return `${Math.round(minutes / 60)} h ago`;
  return clock(value, timeZone);
}

/** The figure a story leads with, short enough for a ticker or a column. */
export function figure(story: Pick<Story, "after" | "unit">) {
  return formatValue(story.after, story.unit, true);
}

/** "+4.2%", or "+0.9 pts" for a metric that is itself a percentage. */
export function moveText(item: { change: number; relative_change: number | null; unit: string | null }) {
  if (item.unit === "%") {
    const points = new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(Math.abs(item.change));
    return `${item.change >= 0 ? "+" : "−"}${points} pts`;
  }
  return formatChange(item.relative_change) ?? `${item.change >= 0 ? "+" : "−"}${formatValue(Math.abs(item.change), item.unit, true)}`;
}

export function conditionTone(condition: Condition): Tone {
  if (condition.impact === "favorable") return "good";
  if (condition.impact === "unfavorable") return "bad";
  if (condition.impact === "neutral") return "neutral";
  return condition.change >= 0 ? "good" : "bad";
}

/** A story's subject as a reader names it: "Surabaya refund rate". */
export function subject(story: Story) {
  return story.slice ? `${story.slice.value} ${story.metric_label.toLowerCase()}` : story.metric_label;
}

export function deskName(story: Story, paper?: Newspaper) {
  const section = paper?.sections.find((item) => item.view_id === story.view_id);
  return humanize(section?.name ?? story.view_name ?? "");
}

export function Severity({ story }: { story: Pick<Story, "severity"> }) {
  return (
    <StatusBadge tone={story.severity === "critical" ? "danger" : "warning"}>
      {story.severity === "critical" ? "Critical" : "Material"}
    </StatusBadge>
  );
}

/** SPEC News "Kicker": severity, desk and time, gap 8. */
export function Kicker({ story, desk, when, className }: { story: Story; desk: string; when: string; className?: string }) {
  return (
    <div data-slot="kicker" className={cn("flex min-w-0 items-center gap-2", className)}>
      <Severity story={story} />
      <span className="truncate type-caption-medium text-ink-secondary">{desk}</span>
      {when ? (
        <>
          <span aria-hidden="true" className="type-caption text-disabled">·</span>
          <span className="shrink-0 type-caption text-muted-foreground">{when}</span>
        </>
      ) : null}
    </div>
  );
}

/** SPEC News "Byline": who wrote the story, how many queries proved it, and when. */
export function Byline({ story, updated }: { story: Story; updated: string }) {
  const checks = story.verified_queries ?? story.verification?.length ?? 0;
  return (
    <div data-slot="byline" className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span aria-hidden="true" className="flex size-[18px] items-center justify-center rounded-full bg-lake-subtle">
        <Sparkle className="size-[11px] text-lake" />
      </span>
      <span className="type-caption-medium text-foreground">
        {story.narrative_source === "model" ? "Written by Astro" : "Written from verified figures"}
      </span>
      <span aria-hidden="true" className="type-caption text-disabled">·</span>
      <BadgeCheck aria-hidden="true" className="size-[13px] text-status-success" />
      <span className="type-caption text-ink-secondary">
        verified against {checks} {checks === 1 ? "query" : "queries"}
      </span>
      {updated ? (
        <>
          <span aria-hidden="true" className="type-caption text-disabled">·</span>
          <span className="type-caption text-muted-foreground">Updated {updated}</span>
        </>
      ) : null}
    </div>
  );
}

/** SPEC News "Range chips": 22 high, radius 6; the chosen one on bg/muted. */
export function Chips<T extends string>({
  items,
  value,
  onChange,
  label,
  disabled = [],
}: {
  items: readonly T[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  disabled?: readonly T[];
}) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 items-center gap-0.5">
      {items.map((item) => {
        const on = item === value;
        return (
          <button
            key={item}
            type="button"
            aria-pressed={on}
            disabled={disabled.includes(item)}
            onClick={() => onChange(item)}
            className={cn(
              "flex h-[22px] items-center rounded-md px-2 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed",
              on ? "bg-muted type-caption-medium text-foreground" : "type-caption text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground",
            )}
          >
            {item}
          </button>
        );
      })}
    </div>
  );
}

/** SPEC "Segmented": 26 high on bg/muted, radius 7, padding 2, gap 2. */
export function Segmented<T extends string>({
  items,
  value,
  onChange,
  label,
}: {
  items: readonly { value: T; label: string; count?: number }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex h-[26px] w-fit items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
      {items.map((item) => {
        const on = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(item.value)}
            className={cn(
              "flex h-[22px] items-center gap-[5px] rounded-[5px] px-2 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              on ? "bg-surface type-caption-medium text-foreground shadow-(--shadow-surface)" : "type-caption text-ink-secondary hover:text-foreground",
            )}
          >
            {item.label}
            {item.count != null ? <span className="type-caption text-muted-foreground tabular-nums">{item.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

// ── Masthead and the strips under it ───────────────────────────────────────

export function paperFacts(paper: Newspaper) {
  const pressed = paper.sections.map((section) => section.pressed_at).sort().pop() ?? null;
  const zone = paper.sections.find((section) => section.timezone)?.timezone ?? null;
  const checks = paper.sections.reduce((sum, section) => sum + (section.checks ?? 0), 0);
  const next = paper.sections.map((section) => section.next_edition_at).filter(Boolean).sort()[0] ?? null;
  return { pressed, zone, checks, next };
}

/** SPEC News "Masthead": the date and edition line, the paper's name centred, then a double rule. */
export function Masthead({ paper, name, number }: { paper: Newspaper; name: string; number: number | null }) {
  const facts = paperFacts(paper);
  return (
    <header data-slot="masthead" className="flex flex-col gap-2 px-4 pt-4 sm:px-8">
      <div className="flex min-w-0 items-center gap-2">
        <p className="shrink-0 type-caption text-ink-secondary">{paper.edition_date ? longDate(paper.edition_date) : ""}</p>
        <span className="flex-1" />
        <p className="truncate type-caption text-muted-foreground max-sm:hidden">
          {number ? `Edition ${number} · ` : ""}Written by Astro from {facts.checks} checks
          {facts.pressed ? ` at ${clock(facts.pressed, facts.zone)}` : ""}
        </p>
      </div>
      <h1 className="text-center type-display-large text-foreground max-sm:type-display-small">{name}</h1>
      <DoubleRule />
    </header>
  );
}

export function DoubleRule({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" data-slot="double-rule" className={cn("flex h-1 w-full flex-col justify-between", className)}>
      <span className="h-px bg-ink" />
      <span className="h-px bg-ink" />
    </span>
  );
}

/**
 * SPEC News "Business conditions": up to four live totals, read like a weather
 * strip on a wide screen and as four cards on a tablet (M9). A phone leaves
 * them out of the front page (M7).
 */
export function Conditions({ conditions, updated }: { conditions: Condition[]; updated?: Set<string> }) {
  if (!conditions.length) return null;
  const shown = conditions.slice(0, 4);
  return (
    <section aria-label="Business conditions" data-slot="conditions" className="px-4 max-md:hidden sm:px-8">
      <div className="hidden h-[54px] items-center lg:flex">
        {shown.map((condition, index, list) => {
          const mood = conditionTone(condition);
          const fresh = updated?.has(condition.metric);
          return (
            <div key={condition.metric} className="flex h-full min-w-0 flex-1 items-center">
              {index ? <span aria-hidden="true" className="h-8 w-px shrink-0 bg-border" /> : null}
              <div className={cn("flex h-full min-w-0 flex-1 items-center gap-3", index ? "ps-[18px]" : "", index < list.length - 1 ? "pe-[18px]" : "")}>
                <div className="flex min-w-0 flex-1 flex-col gap-px">
                  <p className="truncate type-caption text-muted-foreground">{condition.metric_label}</p>
                  <p className="flex min-w-0 items-center gap-1.5">
                    <span
                      data-updated={fresh || undefined}
                      className={cn("rounded-[4px] type-reading-medium text-foreground tabular-nums", fresh && "border border-lake bg-lake-subtle px-1")}
                    >
                      {tickLabel(condition.value, condition.unit)}
                    </span>
                    <span className={cn("truncate type-caption", TONE_CLASS[mood])}>{moveText({ ...condition })}</span>
                  </p>
                </div>
                <Sparkline values={condition.series.slice(-9).map((point) => point.value)} tone={mood === "bad" ? "danger" : "muted"} />
              </div>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-4 gap-2 pt-4 lg:hidden">
        {shown.map((condition) => {
          const mood = conditionTone(condition);
          const fresh = updated?.has(condition.metric);
          const Trend = condition.change >= 0 ? TrendingUp : TrendingDown;
          return (
            <div
              key={condition.metric}
              data-updated={fresh || undefined}
              className={cn("flex min-w-0 flex-col gap-0.5 rounded-xl border bg-surface px-3 pt-3 pb-2.5", fresh ? "border-lake" : "border-border")}
            >
              <p className="truncate type-caption text-muted-foreground">{condition.metric_label}</p>
              <p className="truncate type-display-small text-foreground tabular-nums">{tickLabel(condition.value, condition.unit)}</p>
              <p className={cn("flex min-w-0 items-center gap-1 type-caption", TONE_CLASS[mood])}>
                <Trend aria-hidden="true" className="size-3 shrink-0" />
                <span className="truncate">{moveText({ ...condition })}</span>
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** SPEC News "Desks": desk pills, the chosen one in ink, and the edition's counts on the right. */
export function DeskBar({
  sections,
  stories,
  active,
  onDesk,
}: {
  sections: NewspaperSection[];
  stories: Story[];
  active: string | null;
  onDesk: (view: string | null) => void;
}) {
  const desks = sections
    .map((section) => ({ id: section.view_id, name: humanize(section.name), count: section.stories.length }))
    .filter((item) => item.count > 0);
  const shown = active ? stories.filter((story) => story.view_id === active) : stories;
  const critical = shown.filter((story) => story.severity === "critical").length;
  return (
    <div data-slot="desk-bar" className="flex h-[38px] items-center gap-1 overflow-hidden border-y border-border px-4 sm:px-8">
      {desks.length > 1 ? (
        <div role="group" aria-label="Desks" className="flex min-w-0 items-center gap-1">
          <DeskPill pressed={!active} onClick={() => onDesk(null)} label="All desks" count={stories.length} />
          {desks.map((item) => (
            <DeskPill key={item.id} pressed={active === item.id} onClick={() => onDesk(item.id)} label={item.name} count={item.count} />
          ))}
        </div>
      ) : null}
      <span className="flex-1" />
      <p className="flex shrink-0 items-center gap-1.5 type-caption text-ink-secondary max-sm:hidden">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-status-danger" />
        <span className="tabular-nums">{critical} critical</span>
        <span aria-hidden="true" className="text-disabled">/</span>
        <span aria-hidden="true" className="size-1.5 rounded-full bg-status-warning" />
        <span className="tabular-nums">{shown.length - critical} material</span>
      </p>
    </div>
  );
}

function DeskPill({ pressed, onClick, label, count }: { pressed: boolean; onClick: () => void; label: string; count: number }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex h-6 shrink-0 items-center gap-[5px] rounded-full px-2.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        pressed ? "bg-ink text-surface" : "text-ink-secondary hover:bg-subtle hover:text-foreground",
      )}
    >
      <span className={pressed ? "type-caption-medium" : "type-caption"}>{label}</span>
      <span className={cn("type-caption tabular-nums", pressed ? "text-surface/70" : "text-muted-foreground")}>{count}</span>
    </button>
  );
}

/** SPEC News "In brief": the next stories in a 300 wide column under a heavy rule. */
export function InBrief({
  stories,
  total,
  paper,
  onOpen,
}: {
  stories: Story[];
  total: number;
  paper: Newspaper;
  onOpen: (id: string) => void;
}) {
  return (
    <section aria-labelledby="news-in-brief" data-slot="in-brief" className="flex w-full flex-col">
      <div className="flex items-center gap-1.5 pb-2">
        <h2 id="news-in-brief" className="type-title-section text-foreground">In brief</h2>
        <span className="flex-1" />
        <span className="type-caption text-muted-foreground">
          {total} {total === 1 ? "story" : "stories"}
        </span>
      </div>
      <span aria-hidden="true" className="h-0.5 bg-ink" />
      {stories.map((story, index) => {
        const mood = tone(story);
        return (
          <article key={story.id} className={cn("flex flex-col gap-1 py-[11px]", index < stories.length - 1 && "border-b border-divider")}>
            <div className="flex items-center gap-1.5">
              <span className="type-caption-medium text-ink-secondary">{deskName(story, paper)}</span>
              {story.severity === "critical" ? (
                <>
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-danger" />
                  <span className="type-caption text-status-danger">Critical</span>
                </>
              ) : null}
              <span className="flex-1" />
              <span className={cn("type-caption-medium tabular-nums", TONE_CLASS[mood])}>{moveText(story)}</span>
            </div>
            <h3 className="type-reading-medium text-foreground">
              <button type="button" onClick={() => onOpen(story.id)} className="rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                {story.narrative.headline}
              </button>
            </h3>
            <p className="line-clamp-2 type-caption text-muted-foreground">{story.narrative.deck}</p>
          </article>
        );
      })}
    </section>
  );
}

/** SPEC News "Ticker": every story's figure on one line, pinned to the foot of the front page. */
export function Ticker({ stories, onOpen }: { stories: Story[]; onOpen: (id: string) => void }) {
  if (!stories.length) return null;
  return (
    <div
      data-slot="ticker"
      role="region"
      aria-label="Live figures"
      className="sticky bottom-0 z-10 flex h-8 shrink-0 items-center gap-[18px] overflow-x-auto border-t border-border bg-subtle px-4 [scrollbar-width:none] sm:px-8"
    >
      <span className="flex shrink-0 items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-status-danger" />
        <span className="type-caption-medium text-foreground">Live</span>
      </span>
      {stories.map((story) => {
        const mood = tone(story);
        const Arrow = story.change >= 0 ? ArrowUp : ArrowDown;
        return (
          <button
            key={story.id}
            type="button"
            onClick={() => onOpen(story.id)}
            className="flex shrink-0 items-center gap-[5px] rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span className="type-caption text-ink-secondary">{subject(story)}</span>
            <Arrow aria-hidden="true" className={cn("size-[11px]", TONE_CLASS[mood])} />
            <span className={cn("type-caption-medium tabular-nums", TONE_CLASS[mood])}>{figure(story)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** SPEC News "Condensed masthead": the paper's name, the date, the desks, and reading progress. */
export function CondensedMasthead({
  name,
  date,
  desks,
  active,
  progress,
  onDesk,
}: {
  name: string;
  date: string | null;
  desks: { id: string; name: string }[];
  active: string | null;
  progress: number;
  onDesk: (id: string | null) => void;
}) {
  return (
    <div data-slot="condensed-masthead" className="sticky top-0 z-20 bg-surface">
      <div className="flex h-[46px] items-center gap-3.5 border-b border-border px-4 sm:px-8">
        <p className="shrink-0 type-reading-medium text-foreground">{name}</p>
        {date ? <p className="shrink-0 type-caption text-muted-foreground max-sm:hidden">{longDate(date)}</p> : null}
        <span className="flex-1" />
        <nav aria-label="Desks" className="flex min-w-0 items-center gap-3.5 overflow-hidden max-md:hidden">
          {[{ id: "", name: "All desks" }, ...desks].map((item) => {
            const on = (active ?? "") === item.id;
            return (
              <button
                key={item.id || "all"}
                type="button"
                aria-current={on ? "true" : undefined}
                onClick={() => onDesk(item.id || null)}
                className={cn(
                  "shrink-0 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  on ? "type-caption-medium text-foreground" : "type-caption text-muted-foreground hover:text-foreground",
                )}
              >
                {item.name}
              </button>
            );
          })}
        </nav>
      </div>
      <div aria-hidden="true" className="h-0.5">
        <div className="h-0.5 bg-lake" style={{ width: `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%` }} />
      </div>
    </div>
  );
}

// ── Desk sections below the front page ─────────────────────────────────────

export function DeskHead({ name, note, link, onLink }: { name: string; note: string; link?: string; onLink?: () => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-end gap-2.5">
        <h2 className="type-display-small text-foreground">{name}</h2>
        <span className="pb-px type-caption text-muted-foreground">{note}</span>
        <span className="flex-1" />
        {link && onLink ? (
          <button type="button" onClick={onLink} className="flex items-center gap-1 rounded-sm pb-px focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            <span className="type-caption text-ink-secondary">{link}</span>
            <ChevronRight aria-hidden="true" className="size-3 text-muted-foreground" />
          </button>
        ) : null}
      </div>
      <span aria-hidden="true" className="h-0.5 bg-ink" />
    </div>
  );
}

function Headline({ story, onOpen, className }: { story: Story; onOpen: (id: string) => void; className: string }) {
  return (
    <h3 className={className}>
      <button type="button" onClick={() => onOpen(story.id)} className="rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        {story.narrative.headline}
      </button>
    </h3>
  );
}

const FLAT_MOVE = 0.01;

/** Drivers of a whole-view story as small multiples: value, weekly bars and the move. */
function SmallMultiples({ story }: { story: Story }) {
  const drivers = story.drivers.filter((driver) => driver.weeks && driver.weeks.length > 1).slice(0, 3);
  if (!drivers.length) return null;
  const weekday = calendarDay(story.edition_date).toLocaleDateString("en", { weekday: "long" });
  return (
    <>
      <div className="flex gap-3.5">
        {drivers.map((driver) => {
          const relative = driver.before ? driver.change / Math.abs(driver.before) : null;
          const up = driver.change >= 0;
          const good = story.impact === "unfavorable" ? !up : up;
          // Under one percent either way reads as flat, neither good nor bad (N2 "Beauty").
          const flat = relative != null && Math.abs(relative) < FLAT_MOVE;
          return (
            <div key={driver.value} className="flex w-[104px] flex-col gap-[3px]">
              <p className="truncate type-caption text-muted-foreground">{driver.value}</p>
              <p className="type-reading-medium text-foreground tabular-nums">{formatValue(driver.after, story.unit, true)}</p>
              <MiniBars values={driver.weeks!} highlight={good && !flat} />
              <p className={cn("type-caption tabular-nums", flat ? "text-status-neutral" : good ? "text-status-success" : "text-status-danger")}>
                {formatChange(relative) ?? ""} w/w
              </p>
            </div>
          );
        })}
      </div>
      <p className="type-caption text-muted-foreground">
        {story.metric_label} on each {weekday}, last {drivers[0].weeks!.length} weeks. The last bar is this week.
      </p>
    </>
  );
}

type DeskProps = {
  section: NewspaperSection;
  paper: Newspaper;
  read: Set<string>;
  onOpen: (id: string) => void;
  onOnly: (id: string) => void;
  /** Stories from other desks for the pull quote and the numbers box. */
  others: Story[];
  when: (story: Story) => string;
};

/**
 * A desk below the front page. A desk with a critical story is set in three
 * columns; a quieter desk of three or more runs as one compact row; one or two
 * stories sit side by side.
 */
export function DeskSection({ section, paper, read, onOpen, onOnly, others, when }: DeskProps) {
  const stories = section.stories;
  const name = humanize(section.name);
  const critical = stories.filter((story) => story.severity === "critical").length;
  const note = `${stories.length} ${stories.length === 1 ? "story" : "stories"}${critical ? ` · ${critical} critical` : ""}`;
  const head = (
    <DeskHead name={name} note={note} link={stories.length > 1 ? `All ${name} stories` : undefined} onLink={() => onOnly(section.view_id)} />
  );
  if (critical && stories.length >= 3) {
    const [first, second, third, ...rest] = stories;
    const quote = others
      .filter((story) => story.view_id !== section.view_id && tone(story) === "good")
      .sort((a, b) => Math.abs(b.relative_change ?? 0) - Math.abs(a.relative_change ?? 0))[0];
    const numbers = [...stories, ...others]
      .sort((a, b) => Math.abs(b.relative_change ?? 0) - Math.abs(a.relative_change ?? 0))
      .slice(0, 4);
    return (
      <section id={`desk-${section.view_id}`} data-desk={section.view_id} data-slot="desk-columns" className="flex scroll-mt-[66px] flex-col gap-4">
        {head}
        <div className="flex gap-[22px] max-lg:flex-col">
          <div className="flex w-[340px] shrink-0 flex-col gap-2.5 max-lg:w-full">
            <Kicker story={first} desk={name} when={when(first)} />
            <Headline story={first} onOpen={onOpen} className="type-display-small text-foreground" />
            <p className="type-body-prose text-foreground">{first.narrative.deck}</p>
            <SmallMultiples story={first} />
            {rest.length ? (
              <>
                <span aria-hidden="true" className="h-px bg-divider" />
                <Kicker story={rest[0]} desk={name} when={when(rest[0])} />
                <Headline story={rest[0]} onOpen={onOpen} className="type-reading-medium text-foreground" />
                <div className="flex items-center gap-3">
                  <p className="w-[250px] type-body-prose text-foreground">{rest[0].narrative.deck}</p>
                  <Sparkline values={rest[0].series.slice(-8).map((point) => point.value)} width={76} height={28} tone={TONE_CHART[tone(rest[0])]} />
                </div>
              </>
            ) : null}
          </div>
          <span aria-hidden="true" className="w-px shrink-0 bg-border max-lg:hidden" />
          <div className="flex w-[340px] shrink-0 flex-col gap-2.5 max-lg:w-full">
            <Kicker story={second} desk={name} when={when(second)} />
            <Headline story={second} onOpen={onOpen} className="type-display-small text-foreground" />
            {Object.keys(second.places ?? {}).length >= 2 ? (
              <CityMap story={second} />
            ) : (
              <div className="flex h-[150px] items-center justify-center overflow-hidden rounded-lg bg-subtle px-2.5">
                <Sparkline values={second.series.map((point) => point.value)} width={320} height={110} tone={TONE_CHART[tone(second)]} />
              </div>
            )}
            <p className="type-body-prose text-foreground">{second.narrative.what_happened}</p>
            {quote ? (
              <figure className="flex gap-3.5 pt-3">
                <span aria-hidden="true" className="w-[3px] shrink-0 bg-lake" />
                <div className="flex min-w-0 flex-col gap-2">
                  <blockquote className="type-display-small text-foreground">{quote.narrative.headline}</blockquote>
                  <figcaption className="type-caption text-muted-foreground">
                    {deskName(quote, paper)} desk · from the {quote.view_name ?? deskName(quote, paper)} semantic view
                  </figcaption>
                </div>
              </figure>
            ) : null}
          </div>
          <span aria-hidden="true" className="w-px shrink-0 bg-border max-lg:hidden" />
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex flex-col rounded-[10px] bg-subtle px-3.5 pt-3 pb-1">
              <h3 className="type-title-section text-foreground">By the numbers</h3>
              <span aria-hidden="true" className="h-1" />
              {numbers.map((story, index) => (
                <div key={story.id} className={cn("flex flex-col gap-px py-2", index < numbers.length - 1 && "border-b border-border")}>
                  <p className={cn("type-display-small tabular-nums", TONE_CLASS[tone(story)])}>{figure(story)}</p>
                  <p className="type-caption text-ink-secondary">{subject(story)}, {moveText(story)} against a typical day</p>
                </div>
              ))}
            </div>
            {third ? (
              <>
                <span aria-hidden="true" className="h-4" />
                <Kicker story={third} desk={name} when={when(third)} />
                <span aria-hidden="true" className="h-1.5" />
                <Headline story={third} onOpen={onOpen} className="max-w-[268px] type-reading-medium text-foreground" />
                <span aria-hidden="true" className="h-1.5" />
                <p className="max-w-[268px] type-body-prose text-foreground">{third.narrative.deck}</p>
              </>
            ) : null}
          </div>
        </div>
      </section>
    );
  }
  if (stories.length >= 3) {
    return (
      <section id={`desk-${section.view_id}`} data-desk={section.view_id} data-slot="desk-row" className="flex scroll-mt-[66px] flex-col gap-4">
        {head}
        <div className="grid grid-cols-3 gap-[22px] max-lg:grid-cols-1">
          {stories.slice(0, 3).map((story, index) => (
            <div key={story.id} className={cn("flex min-w-0 gap-3", index && "lg:-ms-[11px] lg:border-s lg:border-border lg:ps-[11px]")}>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Headline story={story} onOpen={onOpen} className="max-w-[230px] type-reading-medium text-foreground" />
                <p className="max-w-[230px] type-caption text-muted-foreground">{story.narrative.deck}</p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <p className={cn("type-reading-medium tabular-nums", TONE_CLASS[tone(story)])}>{moveText(story)}</p>
                <Sparkline values={story.series.slice(-7).map((point) => point.value)} width={64} height={22} />
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  }
  return (
    <section id={`desk-${section.view_id}`} data-desk={section.view_id} data-slot="desk-pair" className="flex scroll-mt-[66px] flex-col gap-4">
      {head}
      <div className="flex gap-[22px] max-lg:flex-col">
        {stories.map((story) => {
          const seen = read.has(story.id);
          return (
            <div key={story.id} className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Kicker story={story} desk={name} when={when(story)} />
              <Headline story={story} onOpen={onOpen} className={cn("max-w-[360px] type-reading-medium", seen ? "text-ink-secondary" : "text-foreground")} />
              <p className={cn("max-w-[360px] type-body-prose", seen ? "text-muted-foreground" : "text-foreground")}>{story.narrative.deck}</p>
              {seen ? (
                <p className="flex items-center gap-1 type-caption text-muted-foreground">
                  <Check aria-hidden="true" className="size-3" />
                  Read
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Minutes a story takes to read at 200 words a minute, never under one. */
export function readingMinutes(story: Story) {
  const words = Object.values(story.narrative).join(" ").split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

export function EditionEnd({
  paper,
  stories,
  read,
  onOpen,
  onPrevious,
  onTop,
  desksButton,
}: {
  paper: Newspaper;
  stories: Story[];
  read: Set<string>;
  onOpen: (id: string) => void;
  onPrevious?: () => void;
  onTop: () => void;
  desksButton?: React.ReactNode;
}) {
  const facts = paperFacts(paper);
  const seen = stories.filter((story) => read.has(story.id)).length;
  const unread = stories.filter((story) => !read.has(story.id));
  const criticalLeft = unread.filter((story) => story.severity === "critical").length;
  const left = unread.length;
  const summary =
    left === 0
      ? `You read all ${stories.length} stories.`
      : `You read ${seen} of ${stories.length} stories. The ${left} left ${criticalLeft ? `include ${criticalLeft} critical` : "are material, none critical"}.`;
  // Two stories can share a check; say it once.
  const watch = [
    ...new Set(
      stories
        .slice(0, 3)
        .map((story) => story.narrative.what_to_check.split(/(?<=\.)\s/)[0])
        .filter(Boolean),
    ),
  ];
  const stats: [string, string][] = [
    [String(stories.length), stories.length === 1 ? "story" : "stories"],
    [String(facts.checks), "checks run"],
    [String(paper.sections.length), paper.sections.length === 1 ? "semantic view" : "semantic views"],
    ...(facts.next ? ([[clock(facts.next, facts.zone), "next edition"]] as [string, string][]) : []),
  ];
  return (
    <section aria-label="End of edition" data-slot="edition-end" className="flex flex-col items-center gap-3 pt-2.5">
      <DoubleRule />
      <h2 className="text-center type-display-small text-foreground">End of edition</h2>
      <p className="type-body text-ink-secondary">{summary}</p>
      <dl className="flex items-center gap-9">
        {stats.map(([value, label]) => (
          <div key={label} className="flex flex-col items-center">
            <dt className="sr-only">{label}</dt>
            <dd className="type-display-small text-foreground tabular-nums">{value}</dd>
            <dd aria-hidden="true" className="type-caption text-muted-foreground">{label}</dd>
          </div>
        ))}
      </dl>
      {watch.length ? (
        <div className="flex w-full max-w-[600px] flex-col gap-[7px] rounded-xl border border-border bg-surface px-4 py-3">
          <h3 className="type-title-section text-foreground">In tomorrow’s edition</h3>
          {watch.map((line) => (
            <p key={line} className="flex items-center gap-2 type-body text-foreground">
              <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0">{line}</span>
            </p>
          ))}
        </div>
      ) : null}
      {unread.length ? (
        <div className="flex w-full max-w-[600px] flex-col gap-[7px] rounded-xl border border-border bg-surface px-4 py-3">
          <div className="flex items-center">
            <h3 className="flex-1 type-title-section text-foreground">Still unread</h3>
            <span className="type-caption text-muted-foreground">
              {criticalLeft ? `${criticalLeft} critical` : `${unread.length} material`}
            </span>
          </div>
          {unread.slice(0, 5).map((story) => (
            <button
              key={story.id}
              type="button"
              onClick={() => onOpen(story.id)}
              className="flex items-center gap-2.5 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <span className="w-[70px] shrink-0 truncate type-caption text-muted-foreground">{deskName(story, paper)}</span>
              <span className="min-w-0 flex-1 truncate type-body text-foreground hover:underline">{story.narrative.headline}</span>
              <span className="shrink-0 type-caption text-muted-foreground">{readingMinutes(story)} min read</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        {onPrevious ? (
          <Button type="button" variant="outline" size="sm" onClick={onPrevious}>
            <ChevronLeft aria-hidden="true" />
            Previous day
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="sm" onClick={onTop}>
          <ArrowUp aria-hidden="true" />
          Back to the front page
        </Button>
        {desksButton}
      </div>
    </section>
  );
}

export function dayTitle(date: string) {
  const day = calendarDay(date);
  return `${day.toLocaleDateString("en", { weekday: "long" })} ${day.getDate()} ${day.toLocaleDateString("en", { month: "long" })}`;
}
