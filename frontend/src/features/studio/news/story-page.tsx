import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, BookmarkPlus, ChevronRight, Copy, Layers, Share, Sparkle, SquareTerminal, ThumbsDown, ThumbsUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { cn } from "@/lib/utils";
import { ScrubChart, Sparkline, moveStart } from "./charts";
import { calendarDay, formatValue, humanize, tone } from "./format";
import { IncidentSection } from "./incident-section";
import {
  newspaperApi,
  type InvestigationHandoff,
  type Newspaper,
  type Reaction,
  type Story,
  type StoryDetail,
} from "./newspaper-api";
import { Byline, Chips, CondensedMasthead, Kicker, TONE_CHART, TONE_CLASS, clock, dayTitle, moveText, subject } from "./paper-parts";
import { CompactStory } from "./news-small";
import { NewsFailure } from "./story-parts";
import { PhonePushedBar } from "../studio-phone-shell";
import { useStudioSize } from "../use-studio-size";
import { reportNewsPlace } from "./use-newspaper";

const OUTLINE = [
  ["what-happened", "What happened"],
  ["why-it-matters", "Why it matters"],
  ["where-it-moved", "Where it moved"],
  ["same-weekday", "Against the same weekday"],
  ["what-to-check", "What to check"],
  ["business-rules", "Business rules"],
  ["verified", "How this story was verified"],
  ["related", "Related signals and findings"],
] as const;

type Props = {
  id: string;
  paper: Newspaper | undefined;
  paperName: string;
  epoch: number;
  reaction: Reaction | null | undefined;
  onOpen: (id?: string) => void;
  onDesk: (desk: string | null) => void;
  onReact: (id: string, reaction: Reaction | null) => void;
  onInvestigate: (handoff: InvestigationHandoff) => void;
  investigateAgentId?: string | null;
  /** Start a Studio chat with this question. */
  onAsk?: (prompt: string) => void;
};

/** Figures the server proved, as they appear in the story text. */
function marks(story: Story) {
  return [...(story.highlights ?? [])]
    .filter((mark) => mark.text && mark.kind !== "subject")
    .sort((a, b) => b.text.length - a.text.length);
}

/**
 * SPEC News N3 "Reading a story": the outline on the left, the story in the
 * middle and how it was verified on the right. Numbers in the text open their
 * reading (N4a); selecting text offers Ask Astro, Add to brief, Share and Copy (N4c).
 */
export function StoryPage(props: Props) {
  const compact = useStudioSize() === "compact";
  const story = useQuery({
    queryKey: ["newspaper", props.epoch, "story", props.id],
    queryFn: ({ signal }) => newspaperApi.story(props.id, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (compact && story.data)
    return (
      <CompactStory
        story={story.data}
        paper={props.paper}
        reaction={props.reaction}
        epoch={props.epoch}
        onBack={() => props.onOpen(undefined)}
        onReact={props.onReact}
        onAsk={props.onAsk}
        onInvestigate={props.onInvestigate}
        investigateAgentId={props.investigateAgentId}
      />
    );
  const waiting = story.isError ? (
    <div className="p-8 max-sm:p-4">
      <NewsFailure error={story.error} retry={() => void story.refetch()} />
    </div>
  ) : !story.data ? (
    <LoadingLines className="m-8 max-sm:m-4" />
  ) : null;
  if (!waiting) return <Reading {...props} story={story.data!} />;
  if (!compact) return waiting;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PhonePushedBar title={props.paperName} onBack={() => props.onOpen(undefined)} backLabel="Back to the front page" />
      {waiting}
    </div>
  );
}

function Reading({
  story,
  paper,
  paperName,
  epoch,
  reaction,
  onOpen,
  onDesk,
  onReact,
  onInvestigate,
  investigateAgentId,
  onAsk,
}: Props & { story: StoryDetail }) {
  const client = useQueryClient();
  const scroller = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const ask = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [progress, setProgress] = useState(0);
  const [active, setActive] = useState<string>(OUTLINE[0][0]);
  const desk = humanize(story.view_name);
  const others = (paper?.sections ?? []).flatMap((section) => section.stories).filter((item) => item.id !== story.id);
  const desks = (paper?.sections ?? []).map((section) => ({ id: section.view_id, name: humanize(section.name) }));

  // Opening the story is the read; the end of the edition counts it.
  const read = useMutation({
    mutationFn: () => newspaperApi.markRead(story.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ["newspaper", epoch] , exact: false, refetchType: "none" }),
  });
  const markedRef = useRef(false);
  useEffect(() => {
    if (markedRef.current) return;
    markedRef.current = true;
    read.mutate();
  }, [read]);

  useEffect(() => {
    reportNewsPlace({ desk: story.view_name, story: story.narrative.headline });
    return () => reportNewsPlace({ desk: null, story: null });
  }, [story.view_name, story.narrative.headline]);

  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const onScroll = () => {
      const max = node.scrollHeight - node.clientHeight;
      setProgress(max > 0 ? node.scrollTop / max : 1);
      // Beside the article the side panels start at the top, so they only
      // count as reached once the layout stacks them under it.
      const article = node.querySelector<HTMLElement>("[data-slot='story']");
      const side = node.querySelector<HTMLElement>("[data-slot='story-side']");
      const beside = !!article && !!side && side.getBoundingClientRect().top < article.getBoundingClientRect().bottom - 1;
      let current: string = OUTLINE[0][0];
      for (const [id] of OUTLINE) {
        const section = node.querySelector<HTMLElement>(`[data-outline="${id}"]`);
        if (!section || (beside && side?.contains(section))) continue;
        if (section.getBoundingClientRect().top - node.getBoundingClientRect().top < 140) current = id;
      }
      setActive(current);
    };
    onScroll();
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => node.removeEventListener("scroll", onScroll);
  }, []);

  const jump = (id: string) => {
    const node = scroller.current?.querySelector<HTMLElement>(`[data-outline="${id}"]`);
    node?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const askAbout = (question: string) => {
    const prompt = `About the News story "${story.narrative.headline}" (${desk} desk, ${dayTitle(story.edition_date)}): ${question}`;
    if (onAsk) onAsk(prompt);
  };
  const investigate = useMutation({
    mutationFn: () => newspaperApi.investigate(story.id, investigateAgentId!),
    onSuccess: onInvestigate,
    onError: () => toast.error("The investigation could not be opened. Try again."),
  });

  const values = story.series.map((point) => point.value);
  const startAt = moveStart(values, story.before, story.change);
  const [range, setRange] = useState<"7 d" | "30 d" | "90 d">("30 d");
  const shown = story.series.slice(-(range === "7 d" ? 7 : range === "30 d" ? 30 : 90));
  const offset = story.series.length - shown.length;
  const initial: [number, number] = [Math.max(0, startAt - offset), shown.length - 1];
  const weekday = calendarDay(story.edition_date).toLocaleDateString("en", { weekday: "long" });
  const sameDays = [...story.baseline_dates].sort().map((date) => story.series.find((point) => point.date === date)?.value ?? null);
  const related = others
    .filter((item) => item.metric === story.metric || (story.slice && item.slice?.value === story.slice.value))
    .slice(0, 3);
  const mood = tone(story);

  return (
    <div ref={scroller} data-slot="story-page" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <CondensedMasthead
        name={paperName}
        date={paper?.edition_date ?? story.edition_date}
        desks={desks}
        active={story.view_id}
        progress={progress}
        onDesk={(id) => onDesk(id)}
      />
      <div ref={page} className="relative flex max-lg:flex-col">
        <nav aria-label="On this story" className="sticky top-12 flex w-48 shrink-0 flex-col gap-0.5 self-start ps-6 pe-3 pt-7 max-lg:hidden">
          <p className="type-caption text-muted-foreground">On this story</p>
          <span aria-hidden="true" className="h-1.5" />
          {OUTLINE.map(([id, label]) => {
            const on = active === id;
            return (
              <button
                key={id}
                type="button"
                aria-current={on ? "location" : undefined}
                onClick={() => jump(id)}
                className="flex h-6 w-full items-center gap-2 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span aria-hidden="true" className={cn("h-4 w-0.5 shrink-0", on ? "bg-lake" : "bg-border")} />
                <span className={cn("min-w-0 flex-1 truncate", on ? "type-caption-medium text-foreground" : "type-caption text-muted-foreground hover:text-foreground")}>
                  {label}
                </span>
              </button>
            );
          })}
        </nav>
        <article data-slot="story" className="flex w-[690px] min-w-0 shrink-0 flex-col gap-[13px] px-2.5 pt-6 pb-10 max-lg:w-full max-lg:px-4 sm:max-lg:px-8">
          <Kicker story={story} desk={`${desk} desk`} when={`${dayTitle(story.edition_date)}, ${clock(story.pressed_at, paper?.sections.find((s) => s.view_id === story.view_id)?.timezone)}`} />
          <h1 className="type-display text-foreground">{story.narrative.headline}</h1>
          <p className="max-w-[640px] type-reading-lead text-ink-secondary">{story.narrative.deck}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Byline story={story} updated={clock(story.pressed_at)} />
            <span className="flex-1" />
            <ReactionButton story={story} value="like" reaction={reaction} onReact={onReact} />
            <ReactionButton story={story} value="dislike" reaction={reaction} onReact={onReact} />
          </div>
          <span aria-hidden="true" className="h-px bg-border" />
          <Selectable onAsk={(text) => askAbout(`"${text}"`)} onBrief={(text) => {
            setDraft((current) => `${current ? `${current}\n` : ""}> ${text}\n`);
            ask.current?.focus();
          }}>
            <div data-outline="what-happened" className="flex scroll-mt-14 flex-col gap-[13px]">
              <h2 className="type-caption-medium text-ink-secondary">What happened</h2>
              <div className="flex gap-[18px] max-sm:flex-col">
                <div className="flex w-28 shrink-0 flex-col gap-0.5">
                  <p className={cn("type-display-large tabular-nums", TONE_CLASS[mood])}>{formatValue(story.after, story.unit, true)}</p>
                  <p className="w-[108px] type-caption text-muted-foreground">{subject(story)} on {dayTitle(story.edition_date)}</p>
                </div>
                <p className="min-w-0 max-w-[530px] flex-1 type-reading text-foreground">
                  <LiveText story={story} text={story.narrative.what_happened} onAsk={(text) => { setDraft(`About ${text}: `); ask.current?.focus(); }} onOpenInStudio={(text) => askAbout(`Explain ${text}.`)} />
                </p>
              </div>
            </div>
          </Selectable>
          <div data-outline="where-it-moved" className="flex scroll-mt-14 flex-col gap-[13px]">
            <h2 className="type-caption-medium text-ink-secondary">Where it moved</h2>
            <div className="flex items-center gap-2.5">
              <h3 className="type-caption-medium text-foreground">{subject(story)} per day</h3>
              <span className="flex-1" />
              <Chips
                label="Days shown"
                items={["7 d", "30 d", "90 d"] as const}
                value={range}
                onChange={setRange}
                disabled={story.series.length <= 30 ? (["90 d"] as const) : []}
              />
            </div>
            <ScrubChart key={range} series={shown} unit={story.unit} initial={initial} />
          </div>
          <div data-outline="why-it-matters" className="flex scroll-mt-14 flex-col gap-1 rounded-[10px] bg-subtle px-3.5 py-2.5">
            <h2 className="type-caption-medium text-ink-secondary">Why it matters</h2>
            <p className="type-body-prose text-foreground">{story.narrative.why_it_matters}</p>
          </div>
          <div data-outline="same-weekday" className="flex scroll-mt-14 flex-col gap-2 pt-3">
            <h2 className="type-caption-medium text-ink-secondary">Against the same weekday</h2>
            <div className="flex items-end gap-4">
              {[...sameDays, story.after].map((value, index) => (
                <div key={index} className="flex flex-col items-start gap-0.5">
                  <span className={cn("type-reading-medium tabular-nums", index === sameDays.length ? TONE_CLASS[mood] : "text-ink-secondary")}>
                    {value == null ? "—" : formatValue(value, story.unit, true)}
                  </span>
                  <span className="type-caption text-muted-foreground">
                    {index === sameDays.length ? dayTitle(story.edition_date) : dayTitle([...story.baseline_dates].sort()[index])}
                  </span>
                </div>
              ))}
            </div>
            <p className="type-caption text-muted-foreground">
              Typical {weekday}: {formatValue(story.before, story.unit, true)}, the median of the {story.baseline_dates.length} {weekday}s before. Move {moveText(story)}.
            </p>
          </div>
          <div data-outline="what-to-check" className="flex scroll-mt-14 flex-col gap-1 pt-3">
            <h2 className="type-caption-medium text-ink-secondary">What to check</h2>
            <p className="type-reading text-foreground">{story.narrative.what_to_check}</p>
          </div>
          <div data-outline="business-rules" className="flex scroll-mt-14 flex-col gap-2 pt-3">
            <h2 className="type-caption-medium text-ink-secondary">Business rules</h2>
            {story.business_rules.length ? (
              <ul className="flex flex-col gap-2">
                {story.business_rules.map((rule) => (
                  <li key={`${rule.source}:${rule.name}`} className="flex flex-col">
                    <span className="type-caption-medium text-foreground">{rule.name}</span>
                    <span className="type-body-prose text-ink-secondary">{rule.text}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="type-caption text-muted-foreground">No published rule describes this metric yet.</p>
            )}
          </div>
          <IncidentSection storyId={story.id} epoch={epoch} />
        </article>
        <aside data-slot="story-side" className="flex min-w-0 flex-1 flex-col gap-3 ps-3 pe-6 pt-6 pb-10 max-lg:px-4 sm:max-lg:px-8">
          <section data-outline="verified" aria-labelledby="story-verified" className="flex scroll-mt-14 flex-col gap-[9px] rounded-xl border border-border bg-surface px-3.5 py-3">
            <div className="flex items-center gap-1.5">
              <h2 id="story-verified" className="min-w-0 flex-1 type-title-section text-foreground">How this story was verified</h2>
              <StatusBadge tone="success">Trusted</StatusBadge>
            </div>
            <CheckRow
              icon={<Layers aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />}
              title={<span className="type-mono text-foreground">{story.view_name}</span>}
              detail={`Semantic view · ${story.metric}`}
              onClick={() => askAbout(`How is ${story.metric_label} defined in the ${story.view_name} semantic view?`)}
            />
            {(story.verification ?? []).map((check, index) => (
              <CheckRow
                key={`${check.scope}-${index}`}
                icon={<SquareTerminal aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />}
                title={<span className="type-caption-medium text-foreground">{check.metric_label} by {check.dimension_label ? check.dimension_label.toLowerCase() : "day"}</span>}
                detail={`Query · ${new Intl.NumberFormat("en").format(check.rows)} rows · ${clock(story.pressed_at)}`}
                onClick={() => askAbout(`Show me the ${check.metric_label.toLowerCase()} by ${check.dimension_label?.toLowerCase() ?? "day"} behind this story.`)}
              />
            ))}
            <p className="type-caption text-muted-foreground">Rows are what your role can see. Figures match the semantic view exactly.</p>
          </section>
          <section data-outline="related" aria-labelledby="story-related" className="flex scroll-mt-14 flex-col gap-[9px] rounded-xl border border-border bg-surface px-3.5 py-3">
            <h2 id="story-related" className="type-title-section text-foreground">Related signals and findings</h2>
            {related.length ? (
              related.map((item) => (
                <button key={item.id} type="button" onClick={() => onOpen(item.id)} className="flex items-start gap-2 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                  <span aria-hidden="true" className="flex h-3.5 w-1.5 shrink-0 items-center">
                    <span className={cn("size-1.5 rounded-full", item.severity === "critical" ? "bg-status-danger" : tone(item) === "good" ? "bg-disabled" : "bg-status-warning")} />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="type-caption-medium text-foreground hover:underline">{subject(item)} {formatValue(item.after, item.unit, true)}</span>
                    <span className="type-caption text-muted-foreground">{moveText(item)} against a typical day</span>
                  </span>
                </button>
              ))
            ) : (
              <p className="type-caption text-muted-foreground">No other story in this edition moves with this one.</p>
            )}
          </section>
          <div className="flex flex-col gap-2">
            <form
              className="flex min-h-[34px] items-center gap-2 rounded-[9px] border border-input bg-surface px-2.5 focus-within:border-lake"
              onSubmit={(event) => {
                event.preventDefault();
                if (draft.trim()) askAbout(draft.trim());
              }}
            >
              <Sparkle aria-hidden="true" className="size-3.5 shrink-0 text-lake" />
              <textarea
                ref={ask}
                rows={1}
                value={draft}
                aria-label="Ask Astro about this story"
                placeholder="Ask Astro about this story"
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    if (draft.trim()) askAbout(draft.trim());
                  }
                }}
                className="field-sizing-content max-h-32 min-w-0 flex-1 resize-none bg-transparent py-2 type-body text-foreground outline-none placeholder:text-muted-foreground"
              />
              <kbd className="flex h-4 shrink-0 items-center rounded-[4px] bg-muted px-[5px] type-caption text-muted-foreground">/</kbd>
            </form>
            <Button
              type="button"
              className="w-full"
              disabled={!investigateAgentId || investigate.isPending}
              title={investigateAgentId === null ? "Add an agent in Studio to investigate stories" : undefined}
              onClick={() => investigate.mutate()}
            >
              <ArrowUpRight aria-hidden="true" />
              Investigate in Studio
            </Button>
          </div>
        </aside>
      </div>
      <SlashFocus target={ask} />
    </div>
  );
}

/** "/" anywhere on the story focuses the question box, like the frame's key hint. */
function SlashFocus({ target }: { target: React.RefObject<HTMLTextAreaElement | null> }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(event.target.tagName));
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        target.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target]);
  return null;
}

function CheckRow({ icon, title, detail, onClick }: { icon: ReactNode; title: ReactNode; detail: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="group flex items-center gap-2 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        {title}
        <span className="truncate type-caption text-muted-foreground">{detail}</span>
      </span>
      <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-disabled group-hover:text-muted-foreground" />
    </button>
  );
}

function ReactionButton({
  story,
  value,
  reaction,
  onReact,
}: {
  story: Story;
  value: Reaction;
  reaction: Reaction | null | undefined;
  onReact: (id: string, reaction: Reaction | null) => void;
}) {
  const pressed = reaction === value;
  const Icon = value === "like" ? ThumbsUp : ThumbsDown;
  const label = value === "like" ? "More like this" : "Less like this";
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => onReact(story.id, pressed ? null : value)}
      className={cn(
        "flex h-6 items-center gap-[5px] rounded-[7px] border border-border px-2 transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        pressed ? "bg-selected text-foreground" : "text-ink-secondary",
      )}
    >
      <Icon aria-hidden="true" className="size-3" fill={pressed ? "currentColor" : "none"} />
      <span className="type-caption">{label}</span>
    </button>
  );
}

/**
 * Story text whose proven figures are live numbers: a dotted underline, and on
 * hover or focus the number's reading (SPEC News N4a "Number popover").
 */
function LiveText({
  story,
  text,
  onAsk,
  onOpenInStudio,
}: {
  story: StoryDetail;
  text: string;
  onAsk: (figure: string) => void;
  onOpenInStudio: (figure: string) => void;
}) {
  const [open, setOpen] = useState<{ text: string; left: number; top: number } | null>(null);
  const holder = useRef<HTMLSpanElement>(null);
  const close = useRef<number | null>(null);
  const nodes: ReactNode[] = [];
  let rest = text;
  let key = 0;
  const list = marks(story);
  while (rest) {
    let first: { at: number; text: string } | null = null;
    for (const mark of list) {
      const at = rest.indexOf(mark.text);
      if (at >= 0 && (!first || at < first.at)) first = { at, text: mark.text };
    }
    if (!first) {
      nodes.push(rest);
      break;
    }
    if (first.at > 0) nodes.push(rest.slice(0, first.at));
    const value = first.text;
    const hovered = open?.text === value;
    nodes.push(
      <button
        key={key++}
        type="button"
        data-live-number=""
        aria-expanded={hovered}
        onMouseEnter={(event) => show(event.currentTarget, value)}
        onMouseLeave={() => hide()}
        onFocus={(event) => show(event.currentTarget, value)}
        onBlur={() => hide()}
        className={cn(
          "relative inline rounded-[3px] type-reading-medium text-foreground tabular-nums focus-visible:outline-none",
          "bg-[linear-gradient(to_right,var(--color-disabled)_50%,transparent_50%)] bg-[length:4px_1px] bg-bottom bg-repeat-x",
          hovered && "bg-lake-subtle bg-[linear-gradient(to_right,var(--color-lake)_50%,transparent_50%)] px-0.5",
        )}
      >
        {value}
      </button>,
    );
    rest = rest.slice(first.at + value.length);
  }
  function show(target: HTMLElement, value: string) {
    if (close.current) window.clearTimeout(close.current);
    const base = holder.current?.closest("[data-slot='story-page'] > div")?.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (!base) return;
    setOpen({ text: value, left: box.left - base.left - 2, top: box.bottom - base.top + 2 });
  }
  function hide() {
    close.current = window.setTimeout(() => setOpen(null), 160);
  }
  const mood = tone(story);
  const definition = story.business_rules.find((rule) => rule.source === "metric")?.text;
  return (
    <span ref={holder}>
      {nodes}
      {open ? (
        <span
          role="dialog"
          aria-label={`${story.metric_label} reading`}
          data-slot="number-popover"
          onMouseEnter={() => close.current && window.clearTimeout(close.current)}
          onMouseLeave={() => hide()}
          className="absolute z-30 flex w-[300px] flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 py-3 shadow-(--shadow-popover)"
          style={{ left: open.left, top: open.top }}
        >
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate type-title-section text-foreground">
              {story.metric_label}
              {story.slice ? `, ${story.slice.value}` : ""}
            </span>
            <StatusBadge tone="success">Trusted</StatusBadge>
          </span>
          <span className="w-[270px] type-caption text-ink-secondary">
            {definition ?? `${story.metric_label} as the ${story.view_name} semantic view defines it.`}
          </span>
          <span className="flex items-end gap-2">
            <span className={cn("type-display-small tabular-nums", TONE_CLASS[mood])}>{formatValue(story.after, story.unit, true)}</span>
            <span className="pb-1 type-caption text-muted-foreground">
              was {formatValue(story.before, story.unit, true)} on a typical {calendarDay(story.edition_date).toLocaleDateString("en", { weekday: "long" })}
            </span>
          </span>
          <Sparkline values={story.series.map((point) => point.value)} width={270} height={40} tone={TONE_CHART[mood]} />
          <span aria-hidden="true" className="h-px bg-divider" />
          <span className="flex items-center gap-1.5">
            <Layers aria-hidden="true" className="size-3 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate type-mono text-ink-secondary">
              {story.view_name}.{story.metric}
            </span>
          </span>
          <span className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => onAsk(open.text)}>
              <Sparkle aria-hidden="true" className="text-lake" />
              Ask Astro
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenInStudio(open.text)}>
              <ArrowUpRight aria-hidden="true" />
              Open in Studio
            </Button>
          </span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * Text the reader can select; a selection offers Ask Astro, Add to brief (the
 * question box on the right), Share and Copy (SPEC News N4c "Selection toolbar").
 */
function Selectable({
  children,
  onAsk,
  onBrief,
}: {
  children: ReactNode;
  onAsk: (text: string) => void;
  onBrief: (text: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ text: string; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const onChange = () => {
      const current = document.getSelection();
      const node = box.current;
      if (!current || current.isCollapsed || !node || !current.rangeCount) return setSelection(null);
      const range = current.getRangeAt(0);
      if (!node.contains(range.commonAncestorContainer)) return setSelection(null);
      const text = current.toString().trim();
      if (!text) return setSelection(null);
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      const base = node.closest("[data-slot='story-page'] > div")?.getBoundingClientRect();
      if (!base) return;
      setSelection({ text, left: rect.left - base.left - 26, top: rect.top - base.top - 43 });
    };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, []);
  const share = async (text: string) => {
    const url = window.location.href;
    try {
      if (navigator.share) await navigator.share({ text: `“${text}”`, url });
      else {
        await navigator.clipboard.writeText(`“${text}” ${url}`);
        toast.success("Link to the story copied");
      }
    } catch {
      /* The reader closed the share sheet. */
    }
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Copy is not available here");
    }
  };
  const actions: [string, typeof Sparkle, (text: string) => void][] = [
    ["Ask Astro", Sparkle, onAsk],
    ["Add to brief", BookmarkPlus, onBrief],
    ["Share", Share, (text) => void share(text)],
    ["Copy", Copy, (text) => void copy(text)],
  ];
  return (
    <div ref={box} className="selection:bg-diff-added-strong">
      {children}
      {selection ? (
        <div
          role="toolbar"
          aria-label="Selected text"
          data-slot="selection-toolbar"
          className="absolute z-30 flex items-center gap-0.5 rounded-[9px] border border-border bg-surface p-[3px] shadow-(--shadow-popover)"
          style={{ left: selection.left, top: selection.top }}
          onMouseDown={(event) => event.preventDefault()}
        >
          {actions.map(([label, Icon, run]) => (
            <button
              key={label}
              type="button"
              onClick={() => run(selection.text)}
              className="flex h-[26px] items-center gap-[5px] rounded-md px-2 transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Icon aria-hidden="true" className={cn("size-[13px]", label === "Ask Astro" ? "text-lake" : "text-ink-secondary")} />
              <span className="type-caption text-foreground">{label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
