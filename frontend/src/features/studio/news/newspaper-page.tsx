import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { HeroChart, tickLabel } from "./charts";
import { eventMark, humanize, longDate, othersName } from "./format";
import { newspaperApi, type InvestigationHandoff, type Newspaper, type Reaction, type Story } from "./newspaper-api";
import { shiftDay } from "./news-top-controls";
import {
  Byline,
  Chips,
  CondensedMasthead,
  Conditions,
  DeskBar,
  DeskSection,
  EditionEnd,
  InBrief,
  Kicker,
  Masthead,
  Ticker,
  clock,
  paperFacts,
  since,
} from "./paper-parts";
import { CompactFront, NewsPhoneBar, TabletFront } from "./news-small";
import { StoryPage } from "./story-page";
import { useStudioSize, type StudioSize } from "../use-studio-size";
import { NewsFailure } from "./story-parts";
import { allStories, editionNumber, newspaperKey, paperName, reportNewsPlace, useNewspaper } from "./use-newspaper";
import { YourDesks } from "./your-desks";

type Props = {
  story?: string;
  /** A past edition day; the newest edition when absent. */
  edition?: string;
  onEdition?: (edition?: string) => void;
  onOpen: (id?: string) => void;
  /** Open the Studio Mission the server created for a story. */
  onInvestigate: (handoff: InvestigationHandoff) => void;
  /** The agent that investigates a story; null without one, undefined while loading. */
  investigateAgentId?: string | null;
  /** Start a Studio chat with a question about the paper. */
  onAsk?: (prompt: string) => void;
  /** Open Monitor alerts from the phone app bar's bell. */
  onAlerts?: () => void;
};

export { paperName };

type Range = "7 d" | "30 d" | "90 d";
const RANGES = ["7 d", "30 d", "90 d"] as const;

/** A figure with its unit; a pair of percentages shares one precision ("6.0%" beside "6.1%"). */
function value(amount: number, unit: string | null, digits = 0) {
  if (unit !== "%") return tickLabel(amount, unit);
  return `${new Intl.NumberFormat("en", { minimumFractionDigits: digits, maximumFractionDigits: 1 }).format(amount)}%`;
}

/** What changed between the numbers on screen and a newer pressing. */
function changes(shown: Newspaper, next: Newspaper) {
  const before = new Map(shown.sections.flatMap((section) => (section.conditions ?? []).map((item) => [item.metric, item] as const)));
  const moved = new Set<string>();
  let line = "";
  const zone = paperFacts(shown).zone;
  for (const section of next.sections) {
    for (const condition of section.conditions ?? []) {
      const old = before.get(condition.metric);
      if (!old || old.value === condition.value) continue;
      moved.add(condition.metric);
      if (!line) {
        const way = condition.value > old.value ? "up" : "down";
        const digits = [condition.value, old.value].some((item) => !Number.isInteger(item)) ? 1 : 0;
        line = `${condition.metric_label} is now ${value(condition.value, condition.unit, digits)}, ${way} from ${value(old.value, old.unit, digits)} at ${clock(paperFacts(shown).pressed, zone)}.`;
      }
    }
  }
  const ids = (paper: Newspaper) => allStories(paper).map((story) => story.id).join();
  const newStories = ids(shown) !== ids(next);
  if (!line && !newStories) return null;
  const sameLead = allStories(shown)[0]?.id === allStories(next)[0]?.id;
  return {
    moved,
    text: `${line || "New stories reached this edition."}${sameLead ? " The lead story still holds." : " The lead story changed."}`,
  };
}

/**
 * The paper on screen belongs to one principal: a new sign-in or role starts
 * a fresh reader, so no number from the previous security context stays up
 * while the new edition loads.
 */
export function NewspaperPage(props: Props) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  return <NewspaperReader key={epoch} {...props} />;
}

function NewspaperReader(props: Props) {
  const { story, edition, onEdition, onOpen, onInvestigate, investigateAgentId, onAsk, onAlerts } = props;
  const client = useQueryClient();
  const size = useStudioSize();
  const paper = useNewspaper(edition);
  const key = newspaperKey(paper.epoch, edition);
  // The numbers on screen. A newer pressing of the same edition waits behind
  // a notice so nothing moves under the reader (SPEC News N4b "Live update").
  const [shown, setShown] = useState<Newspaper | undefined>(paper.data);
  const [pending, setPending] = useState<{ paper: Newspaper; moved: Set<string>; text: string; at: number } | null>(null);
  const [updated, setUpdated] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const next = paper.data;
    if (!next || next === shown) return;
    if (!shown || shown.edition_date !== next.edition_date) {
      setShown(next);
      setPending(null);
      setUpdated(new Set());
      return;
    }
    const diff = changes(shown, next);
    if (diff) setPending({ paper: next, ...diff, at: paper.dataUpdatedAt });
    else setShown(next);
  }, [paper.data, paper.dataUpdatedAt, shown]);

  const react = useMutation({
    mutationFn: ({ id, reaction }: { id: string; reaction: Reaction | null }) => newspaperApi.react(id, reaction),
    onMutate: ({ id, reaction }) => {
      const mark = (current: Newspaper | undefined) =>
        current && {
          ...current,
          sections: current.sections.map((section) => ({
            ...section,
            stories: section.stories.map((item) => (item.id === id ? { ...item, reaction } : item)),
          })),
        };
      const previous = client.getQueryData<Newspaper>(key);
      client.setQueryData<Newspaper | undefined>(key, mark);
      setShown(mark);
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (!context?.previous) return;
      client.setQueryData(key, context.previous);
      setShown(context.previous);
    },
  });
  const onReact = (id: string, reaction: Reaction | null) => react.mutate({ id, reaction });
  const data = shown ?? paper.data;
  const stories = useMemo(() => allStories(data), [data]);

  if (story) {
    return (
      <StoryPage
        key={`${paper.epoch}:${story}`}
        id={story}
        paper={data}
        paperName={paperName(data)}
        epoch={paper.epoch}
        reaction={stories.find((item) => item.id === story)?.reaction}
        onOpen={onOpen}
        onDesk={() => onOpen(undefined)}
        onReact={onReact}
        onInvestigate={onInvestigate}
        investigateAgentId={investigateAgentId}
        onAsk={onAsk}
      />
    );
  }
  const pressed = data ? paperFacts(data) : null;
  const body = (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      {react.isError ? (
        <p role="alert" className="absolute inset-x-0 top-0 z-30 bg-status-danger-bg px-8 py-1 type-caption text-status-danger">
          Your reaction could not be saved. Try again.
        </p>
      ) : null}
      {paper.isError && !data ? (
        <div className="min-w-0 flex-1 p-8">
          <NewsFailure error={paper.error} retry={() => void paper.refetch()} />
        </div>
      ) : !data ? (
        <LoadingLines className="m-8 flex-1" />
      ) : data.sections.length === 0 ? (
        <div className="min-w-0 flex-1 p-8">
          <EmptyState
            title={edition ? "No edition for this day" : "No edition to read yet"}
            description={
              edition
                ? `Nothing was pressed for ${longDate(edition)}, or your role cannot read the views it covered.`
                : "News appears after it is switched on for a Semantic View you can read and the first edition is pressed."
            }
          />
        </div>
      ) : stories.length === 0 ? (
        <div className="min-w-0 flex-1 p-8">
          <EmptyState
            title="Nothing material in this edition"
            description="No change in the views your role can read passed the materiality threshold."
          />
        </div>
      ) : (
        <Paper
          size={size}
          paper={data}
          stories={stories}
          updated={updated}
          onOpen={(id) => onOpen(id)}
          onPrevious={onEdition && data.edition_date ? () => onEdition(shiftDay(data.edition_date!, -1)) : undefined}
          onSaved={() => void client.invalidateQueries({ queryKey: ["newspaper", paper.epoch] })}
        />
      )}
      {pending ? (
        <div
          role="status"
          data-slot="live-update"
          className="absolute end-5 bottom-11 z-30 flex w-[360px] flex-col gap-1.5 rounded-xl border border-border bg-surface px-3.5 py-3 shadow-(--shadow-popover) max-sm:inset-x-4 max-sm:w-auto"
        >
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-lake" />
            <p className="min-w-0 flex-1 type-caption-medium text-foreground">
              Updated {since(paperFacts(pending.paper).pressed ?? new Date(pending.at).toISOString(), pressed?.zone)}
            </p>
            <button
              type="button"
              aria-label="Dismiss the update"
              onClick={() => setPending(null)}
              className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <X aria-hidden="true" className="size-[13px]" />
            </button>
          </div>
          <p className="type-body text-ink-secondary">{pending.text}</p>
          <div className="flex items-center gap-3.5">
            <button
              type="button"
              onClick={() => {
                setShown(pending.paper);
                setUpdated(pending.moved);
                setPending(null);
              }}
              className="rounded-sm type-caption-medium text-lake hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Show what changed
            </button>
            <button
              type="button"
              onClick={() => setPending(null)}
              className="rounded-sm type-caption text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Keep the {clock(pressed?.pressed, pressed?.zone)} numbers
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
  // Compact (M7): the News tab draws its own phone app bar above the paper.
  if (size !== "compact") return body;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <NewsPhoneBar paper={data} onAlerts={onAlerts} />
      {body}
    </div>
  );
}

/** The reader's front-page threshold; a hidden desk still raises critical stories. */
function frontPageStories(paper: Newspaper, stories: Story[]) {
  const threshold = paper.preferences?.front_page ?? "material";
  const hidden = new Set(paper.sections.filter((section) => section.hidden).map((section) => section.view_id));
  return stories.filter((story) => story.severity === "critical" || (threshold === "material" && !hidden.has(story.view_id)));
}

function deskAt(paper: Newspaper, node: HTMLElement): string | null {
  const top = node.getBoundingClientRect().top;
  let desk: string | null = null;
  for (const section of node.querySelectorAll<HTMLElement>("[data-desk]")) {
    if (section.getBoundingClientRect().top - top < 120) desk = section.dataset.desk ?? null;
  }
  return paper.sections.some((section) => section.view_id === desk) ? desk : null;
}

function Paper({
  size,
  paper,
  stories,
  updated,
  onOpen,
  onPrevious,
  onSaved,
}: {
  size: StudioSize;
  paper: Newspaper;
  stories: Story[];
  updated: Set<string>;
  onOpen: (id: string) => void;
  onPrevious?: () => void;
  onSaved: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const masthead = useRef<HTMLDivElement>(null);
  const [only, setOnly] = useState<string | null>(null);
  const [place, setPlace] = useState<{ condensed: boolean; progress: number; desk: string | null }>({
    condensed: false,
    progress: 0,
    desk: null,
  });
  const [desks, setDesks] = useState(false);
  const [range, setRange] = useState<Range>("30 d");
  const active = paper.sections.some((section) => section.view_id === only) ? only : null;
  const visible = active ? stories.filter((story) => story.view_id === active) : stories;
  const front = frontPageStories(paper, visible);
  const lead = front[0] ?? visible[0];
  const brief = front.filter((story) => story !== lead);
  const read = new Set(paper.read ?? []);
  const facts = paperFacts(paper);
  const conditions = paper.sections.flatMap((section) => section.conditions ?? []);
  const sections = paper.sections.filter((section) => section.stories.length && (!active || section.view_id === active));
  const when = (story: Story) => since(paper.sections.find((section) => section.view_id === story.view_id)?.pressed_at, facts.zone);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const onScroll = () => {
      const max = node.scrollHeight - node.clientHeight;
      const head = masthead.current;
      const desk = deskAt(paper, node);
      setPlace({
        condensed: !!head && head.getBoundingClientRect().bottom <= node.getBoundingClientRect().top,
        progress: max > 0 ? node.scrollTop / max : 0,
        desk,
      });
      reportNewsPlace({ desk: paper.sections.find((section) => section.view_id === desk)?.name ?? null, story: null });
    };
    onScroll();
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      reportNewsPlace({ desk: null, story: null });
    };
  }, [paper]);

  const days = range === "7 d" ? 7 : range === "30 d" ? 30 : 90;
  const overall = lead?.slice ? conditions.find((condition) => condition.metric === lead.metric) : undefined;
  const leadName = lead ? (lead.slice?.value ?? lead.metric_label) : "";
  // The slice's peers when the reader can read them all; else the whole view.
  const compare = lead?.slice && lead.comparison?.length
    ? { name: othersName(lead.slice.dimension), series: lead.comparison }
    : overall ? { name: "Overall", series: overall.series } : null;
  const toTop = () => scroller.current?.scrollTo({ top: 0, behavior: "smooth" });

  return (
    <>
      <div ref={scroller} data-slot="newspaper" className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
        {place.condensed && size === "wide" ? (
          <div className="sticky top-0 z-20 h-0">
            <CondensedMasthead
              name={paperName(paper)}
              date={paper.edition_date}
              desks={sections.map((section) => ({ id: section.view_id, name: humanize(section.name) }))}
              active={place.desk}
              progress={place.progress}
              onDesk={(id) => {
                if (!id) return toTop();
                scroller.current?.querySelector(`#desk-${CSS.escape(id)}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            />
          </div>
        ) : null}
        {size === "compact" ? (
          <CompactFront paper={paper} lead={lead} brief={brief} onOpen={onOpen} />
        ) : size === "medium" ? (
          <TabletFront paper={paper} lead={lead} brief={brief} onOpen={onOpen} />
        ) : (
        <div data-slot="front-page" className="flex min-h-full w-full flex-col">
          <div ref={masthead}>
            <Masthead paper={paper} name={paperName(paper)} number={editionNumber(paper)} />
          </div>
          <Conditions conditions={conditions} updated={updated} />
          <DeskBar sections={paper.sections} stories={stories} active={active} onDesk={setOnly} />
          <div className="flex flex-1 gap-6 px-4 pt-4 pb-6 sm:px-8 max-md:flex-col">
            {lead ? (
              <article data-slot="lead-story" aria-label="Lead story" className="flex min-w-0 flex-1 flex-col gap-[9px]">
                <Kicker story={lead} desk={`${humanize(lead.view_name ?? "")} desk`} when={when(lead)} />
                <h2 className="type-display text-foreground max-sm:type-display-small">
                  <button
                    type="button"
                    onClick={() => onOpen(lead.id)}
                    className="rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {lead.narrative.headline}
                  </button>
                </h2>
                <p className="max-w-[740px] type-reading text-ink-secondary">{lead.narrative.deck}</p>
                <Byline story={lead} updated={clock(facts.pressed, facts.zone)} />
                <div className="flex flex-col gap-2 pt-1.5">
                  <div className="flex items-center gap-2.5">
                    <h3 className="type-caption-medium text-foreground">
                      {lead.metric_label}
                      {lead.slice ? ` by ${humanize(lead.slice.dimension).toLowerCase()}` : ""}
                    </h3>
                    <span className="flex items-center gap-3.5 max-sm:hidden">
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden="true" className="h-0.5 w-3 rounded-[1px] bg-lake" />
                        <span className="type-caption text-ink-secondary">{leadName}</span>
                      </span>
                      {compare ? (
                        <span className="flex items-center gap-1.5">
                          <span aria-hidden="true" className="h-0.5 w-3 rounded-[1px] bg-disabled" />
                          <span className="type-caption text-ink-secondary">{compare.name}</span>
                        </span>
                      ) : null}
                    </span>
                    <span className="flex-1" />
                    <Chips
                      label="Days shown"
                      items={RANGES}
                      value={range}
                      onChange={setRange}
                      disabled={lead.series.length <= 30 ? (["90 d"] as const) : []}
                    />
                  </div>
                  <HeroChart
                    series={lead.series.slice(-days)}
                    comparison={compare?.series.slice(-days)}
                    name={leadName}
                    comparisonName={compare?.name}
                    unit={lead.unit}
                    marks={(lead.events ?? []).map((event) => eventMark(lead, event))}
                  />
                </div>
                <div className="flex gap-6 pt-1 max-sm:flex-col">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <h3 className="type-caption-medium text-ink-secondary">What happened</h3>
                    <p className="max-w-[370px] type-body-prose text-foreground">{lead.narrative.what_happened}</p>
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <h3 className="type-caption-medium text-ink-secondary">What to check</h3>
                    <p className="max-w-[370px] type-body-prose text-foreground">{lead.narrative.what_to_check}</p>
                  </div>
                </div>
              </article>
            ) : (
              <p className="flex-1 type-body text-muted-foreground">Nothing in this desk reaches the front page today.</p>
            )}
            {brief.length ? (
              <>
                <span aria-hidden="true" className="w-px shrink-0 self-stretch bg-border max-md:hidden" />
                <div className="w-[300px] shrink-0 max-lg:w-[250px] max-md:w-full">
                  <InBrief stories={brief.slice(0, 5)} total={brief.length} paper={paper} onOpen={onOpen} />
                </div>
              </>
            ) : null}
          </div>
          <Ticker stories={visible} onOpen={onOpen} />
        </div>
        )}
        <div data-slot="desks" className="flex w-full flex-col gap-4 px-4 pt-[18px] pb-10 sm:px-8">
          {sections.map((section, index) => (
            <div key={section.view_id} className={cn(index > 0 && "pt-1.5")}>
              <DeskSection
                section={section}
                paper={paper}
                read={read}
                onOpen={onOpen}
                onOnly={(id) => {
                  setOnly(id);
                  toTop();
                }}
                others={stories}
                when={when}
              />
            </div>
          ))}
          <EditionEnd
            paper={paper}
            stories={stories}
            read={read}
            onOpen={onOpen}
            onPrevious={onPrevious}
            onTop={toTop}
            desksButton={
              desks ? null : (
                <Button type="button" variant="ghost" size="sm" onClick={() => setDesks(true)}>
                  <SlidersHorizontal aria-hidden="true" />
                  Your desks
                </Button>
              )
            }
          />
        </div>
      </div>
      {desks ? (
        <YourDesks
          paper={paper}
          onClose={() => setDesks(false)}
          onSaved={() => {
            setDesks(false);
            onSaved();
          }}
        />
      ) : null}
    </>
  );
}
