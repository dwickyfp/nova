import { ArrowUpRight, Bell, Bookmark, Share2, Sparkles, TrendingUp } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PhoneFooter, PhonePushedBar, PhoneRootBar, tapButtonClass, tapIconClass } from "../studio-phone-shell";
import { tickLabel, useWidth } from "./charts";
import { calendarDay, formatValue, humanize, longDate, othersName, tone } from "./format";
import {
  newspaperApi,
  type Condition,
  type InvestigationHandoff,
  type Newspaper,
  type Reaction,
  type SeriesPoint,
  type Story,
  type StoryDetail,
} from "./newspaper-api";
import { Severity, TONE_CLASS, clock, conditionTone, dayTitle, deskName, figure, moveText, paperFacts, since } from "./paper-parts";
import { editionNumber, paperName, reportNewsPlace, useNewspaper } from "./use-newspaper";

const focusRing = "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/**
 * The figure an In brief row leads with: a percentage metric reads as its
 * level ("92.4%"), a count with no earlier base as the count ("61 SKUs"),
 * anything else as its change ("+4.2%").
 */
function briefFigure(story: Story) {
  return story.unit === "%" || story.relative_change == null ? figure(story) : moveText(story);
}

/** A KPI card's change: points for a percentage, the relative change, else the bare count ("+18"). */
function kpiDelta(condition: Condition) {
  if (condition.unit === "%" || condition.relative_change != null) return moveText(condition);
  return `${condition.change >= 0 ? "+" : "−"}${formatValue(Math.abs(condition.change), null, true)}`;
}

/** The swipe strip sets a compact suffix tight to its number ("Rp 182M"), as M7 does. */
function stripFigure(condition: Condition) {
  return tickLabel(condition.value, condition.unit).replace(/ ([KMBT])$/, "$1");
}

/** The days a series covers, first to last day inclusive ("Last 30 days"). */
function spanDays(series: SeriesPoint[]) {
  if (series.length < 2) return series.length;
  const first = calendarDay(series[0].date).getTime();
  const last = calendarDay(series[series.length - 1].date).getTime();
  return Math.round((last - first) / 86_400_000) + 1;
}

function dayLabel(date: string) {
  const day = calendarDay(date);
  return `${day.getDate()} ${day.toLocaleDateString("en", { month: "short" })}`;
}

/** The lead story's line and the line it is read against: its slice's peers, else the whole view. */
function leadLines(story: Story, conditions: Condition[]) {
  const overall = story.slice ? conditions.find((condition) => condition.metric === story.metric) : undefined;
  const name = story.slice?.value ?? story.metric_label;
  const compare =
    story.slice && story.comparison?.length
      ? { name: othersName(story.slice.dimension), series: story.comparison }
      : overall
        ? { name: "Overall", series: overall.series }
        : null;
  return { name, series: story.series.slice(-30), compare: compare ? { ...compare, series: compare.series.slice(-30) } : null };
}

/** mkit `legend`: 8 × 8 swatches (radius 2), gap 6 inside an item and 12 between them. */
export function ChartLegend({ items }: { items: { label: string; className: string }[] }) {
  return (
    <div data-slot="chart-legend" className="flex h-4 items-center gap-3">
      {items.map((item) => (
        <span key={item.label} className="flex items-center gap-1.5">
          <span aria-hidden="true" className={cn("size-2 rounded-[2px]", item.className)} />
          <span className="type-caption text-ink-secondary">{item.label}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * K.lineChart for phone and tablet: four grid lines (the base on
 * border/default), the line and its comparison at 1.75 px against 115% of the
 * highest value, and the first, middle and last day under it. A tap reads one
 * day; touching and sliding compares the day pressed with the day reached.
 */
export function MiniLineChart({
  series,
  comparison,
  height,
  label,
  unit,
}: {
  series: SeriesPoint[];
  comparison?: SeriesPoint[] | null;
  height: number;
  label: string;
  unit: string | null;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(300);
  const [reading, setReading] = useState<{ from: number; to: number } | null>(null);
  const pressed = useRef(false);
  const at = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)));
    return Math.round(share * Math.max(0, series.length - 1));
  };
  const lines = [series, ...(comparison?.length ? [comparison] : [])];
  const max = Math.max(...lines.flatMap((line) => line.map((point) => point.value)), 0) * 1.15 || 1;
  const path = (line: SeriesPoint[]) =>
    line
      .map((point, index) => {
        const x = line.length > 1 ? (index * width) / (line.length - 1) : 0;
        const y = height - (point.value / max) * height;
        return `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join("");
  const days = series.length ? [series[0], series[Math.floor((series.length - 1) / 2)], series[series.length - 1]] : [];
  const x = (index: number) => (series.length > 1 ? (index * width) / (series.length - 1) : 0);
  const from = reading ? series[reading.from] : undefined;
  const to = reading ? series[reading.to] : undefined;
  let text = "";
  if (from && to && reading && reading.from !== reading.to) {
    const change = to.value - from.value;
    text = `${dayLabel(from.date)} to ${dayLabel(to.date)}: ${change >= 0 ? "+" : "−"}${tickLabel(Math.abs(change), unit)}`;
  } else if (from) text = `${dayLabel(from.date)}: ${tickLabel(from.value, unit)}`;
  return (
    <div
      ref={ref}
      data-slot="mini-line-chart"
      role="img"
      aria-label={label}
      className="relative w-full touch-pan-y select-none"
      style={{ height: height + 20 }}
      onPointerDown={(event) => {
        pressed.current = true;
        const index = at(event);
        setReading({ from: index, to: index });
      }}
      onPointerMove={(event) => {
        if (!pressed.current) return;
        const index = at(event);
        setReading((current) => (current ? { ...current, to: index } : current));
      }}
      onPointerUp={() => {
        pressed.current = false;
      }}
      onPointerLeave={() => {
        pressed.current = false;
      }}
    >
      {[0, 1, 2, 3].map((index) => (
        <span
          key={index}
          aria-hidden="true"
          className={cn("absolute inset-x-0 h-px", index === 0 ? "bg-border" : "bg-divider")}
          style={{ top: Math.round(height - (height * index) / 3) }}
        />
      ))}
      <svg aria-hidden="true" width={width} height={height} className="absolute top-0 left-0 overflow-visible">
        {comparison?.length ? <path d={path(comparison)} fill="none" strokeWidth={1.75} className="stroke-chart-7" /> : null}
        <path d={path(series)} fill="none" strokeWidth={1.75} className="stroke-chart-1" />
        {reading
          ? [...new Set([reading.from, reading.to])].map((index) => (
              <line key={index} x1={x(index)} x2={x(index)} y1={0} y2={height} strokeWidth={1} className="stroke-ink-secondary" />
            ))
          : null}
      </svg>
      {text ? (
        <span role="status" className="absolute top-0 left-0 rounded-[4px] border border-border bg-surface px-1.5 py-0.5 type-caption-medium text-foreground tabular-nums">
          {text}
        </span>
      ) : null}
      {days.map((point, index) => (
        <span
          key={index}
          aria-hidden="true"
          className="absolute type-caption whitespace-nowrap text-muted-foreground"
          style={{ top: height + 4, left: index === 2 ? width - 34 : index === 1 ? width / 2 : 0 }}
        >
          {dayLabel(point.date)}
        </span>
      ))}
    </div>
  );
}

/** The lead story's kicker on a phone or tablet: the severity badge, then desk and time in one muted line. */
function SmallKicker({ story, text }: { story: Story; text: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Severity story={story} />
      <span className="truncate type-caption text-muted-foreground">{text}</span>
    </div>
  );
}

function deskWhen(story: Story, paper: Newspaper) {
  const section = paper.sections.find((item) => item.view_id === story.view_id);
  const when = since(section?.pressed_at, paperFacts(paper).zone);
  return `${deskName(story, paper)} desk${when ? ` · ${when}` : ""}`;
}

/** The phone app bar of the News tab (M7): the edition, its day and the bell for Monitor alerts. */
export function NewsPhoneBar({ paper, onAlerts }: { paper: Newspaper | undefined; onAlerts?: () => void }) {
  const number = editionNumber(paper);
  return (
    <PhoneRootBar
      title={number ? `Edition ${number}` : paperName(paper)}
      subtitle={paper?.edition_date ? longDate(paper.edition_date) : undefined}
      actions={
        onAlerts ? (
          <button type="button" aria-label="Alerts" onClick={onAlerts} className={tapIconClass}>
            <Bell aria-hidden="true" />
          </button>
        ) : null
      }
    />
  );
}

/** The tablet top bar's title for the News front (M9): the edition and its day over the paper's name. */
export function NewsTabletHeading({ edition }: { edition?: string }) {
  const paper = useNewspaper(edition).data;
  const number = editionNumber(paper);
  const line = [number ? `Edition ${number}` : "", paper?.edition_date ? longDate(paper.edition_date) : ""].filter(Boolean).join(" · ");
  return (
    <div className="flex min-w-0 flex-1 flex-col justify-center">
      {line ? <p className="truncate type-caption text-muted-foreground">{line}</p> : null}
      <h1 className="truncate type-title-section text-foreground">{paperName(paper)}</h1>
    </div>
  );
}

/** The tablet top bar's action for the News front: the bell that opens Monitor alerts. */
export function NewsTabletActions({ onAlerts }: { onAlerts: () => void }) {
  return (
    <button type="button" aria-label="Alerts" onClick={onAlerts} className={tapIconClass}>
      <Bell aria-hidden="true" />
    </button>
  );
}

type FrontProps = {
  paper: Newspaper;
  lead: Story | undefined;
  brief: Story[];
  onOpen: (id: string) => void;
};

function Headline({ story, onOpen, className }: { story: Story; onOpen: (id: string) => void; className: string }) {
  return (
    <h2 className={cn("text-foreground", className)}>
      <button type="button" onClick={() => onOpen(story.id)} className={cn("rounded-sm text-left hover:underline", focusRing)}>
        {story.narrative.headline}
      </button>
    </h2>
  );
}

function LeadChart({ story, paper, height }: { story: Story; paper: Newspaper; height: number }) {
  const conditions = paper.sections.flatMap((section) => section.conditions ?? []);
  const lines = leadLines(story, conditions);
  return (
    <>
      <ChartLegend
        items={[
          { label: lines.name, className: "bg-chart-1" },
          ...(lines.compare ? [{ label: lines.compare.name, className: "bg-chart-7" }] : []),
        ]}
      />
      <MiniLineChart
        series={lines.series}
        comparison={lines.compare?.series}
        height={height}
        unit={story.unit}
        label={`${story.metric_label} for ${lines.name}${lines.compare ? ` against ${lines.compare.name.toLowerCase()}` : ""}, last ${spanDays(lines.series)} days`}
      />
    </>
  );
}

function SectionLabel({ total }: { total: number }) {
  return (
    <div className="flex items-center pt-2 pb-0.5">
      <h2 className="type-caption-medium text-muted-foreground">In brief</h2>
      <span className="flex-1" />
      <span className="type-caption-medium text-muted-foreground">
        {total} {total === 1 ? "story" : "stories"}
      </span>
    </div>
  );
}

/**
 * M7, the front page on a phone: the masthead scaled down, the live strip you
 * swipe, the lead story full width and three In brief rows under it.
 */
export function CompactFront({ paper, lead, brief, onOpen }: FrontProps) {
  const facts = paperFacts(paper);
  const conditions = paper.sections.flatMap((section) => section.conditions ?? []);
  return (
    <div data-slot="front-page" className="flex flex-col pb-4">
      <header data-slot="masthead" className="flex flex-col items-center gap-0.5 px-4 pt-3 pb-2.5">
        <h2 className="w-full text-center text-[26px] leading-[31px] font-medium tracking-[-0.5px] text-foreground">{paperName(paper)}</h2>
        <p className="type-caption text-muted-foreground">
          Written by Astro from {facts.checks} checks{facts.pressed ? ` at ${clock(facts.pressed, facts.zone)}` : ""}
        </p>
      </header>
      {conditions.length ? (
        <section
          aria-label="Business conditions"
          data-slot="live-strip"
          className="flex h-10 shrink-0 items-center gap-4 overflow-x-auto border-y border-border bg-subtle px-4 [scrollbar-width:none]"
        >
          <span className="flex shrink-0 items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-status-danger" />
            <span className="type-caption-medium text-foreground">Live</span>
          </span>
          {conditions.map((condition) => (
            <span key={condition.metric} className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              <span className="type-caption text-ink-secondary">{condition.metric_label}</span>
              <span className={cn("type-caption-medium tabular-nums", TONE_CLASS[conditionTone(condition)])}>{stripFigure(condition)}</span>
            </span>
          ))}
        </section>
      ) : null}
      {lead ? (
        <article data-slot="lead-story" aria-label="Lead story" className="flex flex-col gap-2.5 px-4 pt-3.5">
          <SmallKicker story={lead} text={deskWhen(lead, paper)} />
          <Headline story={lead} onOpen={onOpen} className="text-[24px] leading-[29px] font-medium tracking-[-0.5px]" />
          <p className="text-[16px] leading-6 text-foreground">{lead.narrative.deck}</p>
          <LeadChart story={lead} paper={paper} height={100} />
        </article>
      ) : (
        <p className="px-4 pt-3.5 type-body text-muted-foreground">Nothing in this desk reaches the front page today.</p>
      )}
      {brief.length ? (
        <section aria-label="In brief" data-slot="in-brief" className="flex flex-col px-4 pt-2.5">
          <SectionLabel total={brief.length} />
          {brief.slice(0, 3).map((story, index, list) => (
            <button
              key={story.id}
              type="button"
              onClick={() => onOpen(story.id)}
              className={cn("flex h-14 items-center gap-3 px-1 text-left", index < list.length - 1 && "border-b border-divider", focusRing)}
            >
              <span className="flex min-w-0 flex-1 flex-col justify-center gap-px">
                <span className="truncate text-[14px] leading-5 font-medium text-foreground">{story.narrative.headline}</span>
                <span className="truncate text-[12px] leading-4 text-muted-foreground">{deskName(story, paper)}</span>
              </span>
              <span className={cn("shrink-0 type-caption-medium tabular-nums", TONE_CLASS[tone(story)])}>{briefFigure(story)}</span>
            </button>
          ))}
        </section>
      ) : null}
    </div>
  );
}

/**
 * M9, the front page on a tablet: four KPI cards, then the lead story (410
 * wide) beside In brief, which runs to the foot of the surface.
 */
export function TabletFront({ paper, lead, brief, onOpen }: FrontProps) {
  const conditions = paper.sections.flatMap((section) => section.conditions ?? []).slice(0, 4);
  return (
    <div data-slot="front-page" className="flex min-h-full flex-col gap-3.5 px-5 py-4">
      {conditions.length ? (
        <section aria-label="Business conditions" data-slot="conditions" className="flex gap-2">
          {conditions.map((condition) => {
            const mood = conditionTone(condition);
            return (
              <div key={condition.metric} className="flex h-[84px] min-w-0 flex-1 flex-col gap-1 rounded-xl border border-border bg-surface p-3 *:shrink-0">
                <p className="truncate type-caption text-muted-foreground">{condition.metric_label}</p>
                <p className="truncate text-[22px] leading-[26px] font-medium tracking-[-0.4px] text-foreground tabular-nums">
                  {tickLabel(condition.value, condition.unit)}
                </p>
                <p className={cn("flex min-w-0 items-center gap-1 type-caption tabular-nums", TONE_CLASS[mood])}>
                  <TrendingUp aria-hidden="true" className={cn("size-[13px] shrink-0", condition.change < 0 && "-scale-y-100")} />
                  <span className="truncate">{kpiDelta(condition)}</span>
                </p>
              </div>
            );
          })}
        </section>
      ) : null}
      <div className="flex flex-1 gap-5">
        {lead ? (
          <article data-slot="lead-story" aria-label="Lead story" className="flex min-w-0 shrink basis-[410px] flex-col gap-2.5">
            <SmallKicker story={lead} text={deskWhen(lead, paper)} />
            <Headline story={lead} onOpen={onOpen} className="type-display" />
            <p className="text-[16px] leading-6 text-foreground">{lead.narrative.deck}</p>
            <LeadChart story={lead} paper={paper} height={150} />
            <p className="text-[16px] leading-6 text-foreground">{lead.narrative.what_happened}</p>
          </article>
        ) : (
          <p className="min-w-0 shrink basis-[410px] type-body text-muted-foreground">Nothing in this desk reaches the front page today.</p>
        )}
        <section aria-label="In brief" data-slot="in-brief" className="flex min-w-[200px] flex-1 flex-col border-s border-border ps-4">
          <SectionLabel total={brief.length} />
          {brief.slice(0, 5).map((story) => (
            <button
              key={story.id}
              type="button"
              onClick={() => onOpen(story.id)}
              className={cn("flex h-[76px] flex-col justify-center gap-[3px] border-b border-divider py-2.5 text-left", focusRing)}
            >
              <span className="flex items-center gap-1.5">
                <span className="type-caption-medium text-muted-foreground">{deskName(story, paper)}</span>
                <span className="flex-1" />
                <span className={cn("type-caption-medium tabular-nums", TONE_CLASS[tone(story)])}>{briefFigure(story)}</span>
              </span>
              <span className="w-full truncate type-body-medium text-foreground">{story.narrative.headline}</span>
              <span className="w-full truncate type-caption text-muted-foreground">{story.narrative.deck}</span>
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}

/**
 * M8, a story on a phone: a pushed app bar with the desk, the story in
 * reading type, the chart in a card, and "Ask about this story" pinned where
 * the tabs were.
 */
export function CompactStory({
  story,
  paper,
  reaction,
  epoch,
  onBack,
  onReact,
  onAsk,
  onInvestigate,
  investigateAgentId,
}: {
  story: StoryDetail;
  paper: Newspaper | undefined;
  reaction: Reaction | null | undefined;
  epoch: number;
  onBack: () => void;
  onReact: (id: string, reaction: Reaction | null) => void;
  onAsk?: (prompt: string) => void;
  onInvestigate: (handoff: InvestigationHandoff) => void;
  investigateAgentId?: string | null;
}) {
  const client = useQueryClient();
  const investigate = useMutation({
    mutationFn: () => newspaperApi.investigate(story.id, investigateAgentId!),
    onSuccess: onInvestigate,
    onError: () => toast.error("The investigation could not be opened. Try again."),
  });
  const desk = humanize(story.view_name);
  const zone = paper?.sections.find((section) => section.view_id === story.view_id)?.timezone;
  const checks = story.verified_queries ?? story.verification?.length ?? 0;
  const conditions = (paper?.sections ?? []).flatMap((section) => section.conditions ?? []);
  const lines = leadLines(story, conditions);
  const kept = reaction === "like";

  const read = useMutation({
    mutationFn: () => newspaperApi.markRead(story.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ["newspaper", epoch], exact: false, refetchType: "none" }),
  });
  const marked = useRef(false);
  useEffect(() => {
    if (marked.current) return;
    marked.current = true;
    read.mutate();
  }, [read]);
  useEffect(() => {
    reportNewsPlace({ desk: story.view_name, story: story.narrative.headline });
    return () => reportNewsPlace({ desk: null, story: null });
  }, [story.view_name, story.narrative.headline]);

  const share = async () => {
    const url = window.location.href;
    try {
      if (navigator.share) await navigator.share({ title: story.narrative.headline, url });
      else {
        await navigator.clipboard.writeText(url);
        toast.success("Link to the story copied");
      }
    } catch {
      /* The reader closed the share sheet. */
    }
  };
  const ask = () =>
    onAsk?.(
      `About the News story "${story.narrative.headline}" (${desk} desk, ${dayTitle(story.edition_date)}): what explains it, and what should I check first?`,
    );

  return (
    <div data-slot="story-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PhonePushedBar
        title={`${desk} desk`}
        onBack={onBack}
        backLabel="Back to the front page"
        actions={
          <>
            <button
              type="button"
              aria-label="Keep stories like this"
              aria-pressed={kept}
              onClick={() => onReact(story.id, kept ? null : "like")}
              className={cn(tapIconClass, kept && "text-lake")}
            >
              <Bookmark aria-hidden="true" className={cn(kept && "fill-current")} />
            </button>
            <button type="button" aria-label="Share the story" onClick={() => void share()} className={tapIconClass}>
              <Share2 aria-hidden="true" />
            </button>
          </>
        }
      />
      <article data-slot="story" className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 pt-3 pb-4">
        <SmallKicker
          story={story}
          text={`Verified against ${checks} ${checks === 1 ? "query" : "queries"}${story.pressed_at ? ` · ${clock(story.pressed_at, zone)}` : ""}`}
        />
        <h1 className="text-[26px] leading-[31px] font-medium tracking-[-0.5px] text-foreground">{story.narrative.headline}</h1>
        <p className="text-[16px] leading-6 text-foreground">{story.narrative.deck}</p>
        <h2 className="text-[17px] leading-5 font-medium tracking-[-0.3px] text-foreground">What happened</h2>
        <p className="text-[16px] leading-6 text-foreground">{story.narrative.what_happened}</p>
        <section aria-label="Chart" className="flex flex-col gap-2 rounded-xl border border-border bg-surface pt-2 pe-1 pb-3 ps-3">
          <div className="flex h-11 flex-col justify-center gap-px pe-2">
            <h3 className="truncate type-body-medium text-foreground">
              {story.metric_label}
              {story.slice ? ` by ${humanize(story.slice.dimension).toLowerCase()}` : ""}
            </h3>
            <p className="truncate type-caption text-muted-foreground">Last {spanDays(lines.series)} days</p>
          </div>
          <div className="pe-2">
            <MiniLineChart
              series={lines.series}
              comparison={lines.compare?.series}
              height={96}
              unit={story.unit}
              label={`${story.metric_label} for ${lines.name}${lines.compare ? ` against ${lines.compare.name.toLowerCase()}` : ""}`}
            />
          </div>
          {/* M8 sets the hint on one line; at 390 px it runs past the card's inner edge as the frame does. */}
          <p className="type-caption whitespace-nowrap text-muted-foreground">Tap a point to see the day. Touch and hold, then slide, to compare days.</p>
        </section>
        <h2 className="text-[17px] leading-5 font-medium tracking-[-0.3px] text-foreground">What to check</h2>
        <p className="text-[16px] leading-6 text-foreground">{story.narrative.what_to_check}</p>
        {story.narrative.why_it_matters ? (
          <>
            <h2 className="text-[17px] leading-5 font-medium tracking-[-0.3px] text-foreground">Why it matters</h2>
            <p className="text-[16px] leading-6 text-foreground">{story.narrative.why_it_matters}</p>
          </>
        ) : null}
        {/* Below the frame's fold: the rules the story was judged by, and the investigation. */}
        <h2 className="text-[17px] leading-5 font-medium tracking-[-0.3px] text-foreground">Business rules</h2>
        {story.business_rules.length ? (
          <ul className="flex flex-col gap-2">
            {story.business_rules.map((rule) => (
              <li key={`${rule.source}:${rule.name}`} className="flex flex-col">
                <span className="text-[14px] leading-5 font-medium text-foreground">{rule.name}</span>
                <span className="text-[16px] leading-6 text-foreground">{rule.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[14px] leading-5 text-muted-foreground">No published rule describes this metric yet.</p>
        )}
        <Button
          type="button"
          variant="secondary"
          className="h-11 w-full"
          disabled={!investigateAgentId || investigate.isPending}
          title={investigateAgentId === null ? "Add an agent in Studio to investigate stories" : undefined}
          onClick={() => investigate.mutate()}
        >
          <ArrowUpRight aria-hidden="true" />
          Investigate in Studio
        </Button>
      </article>
      {onAsk ? (
        <PhoneFooter>
          <button type="button" onClick={ask} className={cn(tapButtonClass, "w-full")}>
            <Sparkles aria-hidden="true" />
            Ask about this story
          </button>
        </PhoneFooter>
      ) : null}
    </div>
  );
}

