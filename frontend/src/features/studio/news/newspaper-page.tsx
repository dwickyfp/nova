import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, BellRing, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { useAuthStore } from "@/stores/auth-store";
import { byPriority, desk, humanize, kicker, longDate } from "./format";
import { Highlighted } from "./highlight";
import {
  newspaperApi,
  type InvestigationHandoff,
  type Newspaper,
  type Reaction,
  type Story,
} from "./newspaper-api";
import { Reactions } from "./reactions";
import { chartKind } from "./chart-kind";
import { StoryChart, TrendChart } from "./story-chart";
import { StoryPanel } from "./story-panel";
import { HeadFigure, NewsFailure, Severity } from "./story-parts";

type Props = {
  story?: string;
  /** A past edition day; the newest edition when absent. */
  edition?: string;
  onEdition?: (edition?: string) => void;
  onOpen: (id?: string) => void;
  onAlerts: () => void;
  /** Open the Studio Mission the server created for a story. */
  onInvestigate: (handoff: InvestigationHandoff) => void;
  /** The agent that investigates a story; null without one, undefined while loading. */
  investigateAgentId?: string | null;
};
type React_ = (id: string, reaction: Reaction | null) => void;
const REFRESH_MS = 60_000;

/**
 * One story of the edition. The whole block opens the story; the headline is
 * the keyboard target, so the block itself stays out of the tab order.
 */
function Entry({
  story,
  position,
  onOpen,
  onReact,
}: {
  story: Story;
  position: number;
  onOpen: Props["onOpen"];
  onReact: React_;
}) {
  const lead = position === 0;
  const Heading = lead ? "h2" : "h3";
  return (
    <article
      data-slot="news-entry"
      className="group -mx-4 cursor-pointer border-t border-divider px-4 py-6 transition-colors first:border-t-0 hover:bg-subtle sm:-mx-8 sm:px-8"
      onClick={() => onOpen(story.id)}
    >
      {lead && story.head !== false && (
        <p className="mb-3 type-caption-medium text-lake">
          Top story for you
          {story.reason ? (
            <span className="text-muted-foreground normal-case"> · {story.reason}</span>
          ) : null}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="type-caption text-muted-foreground">
          {desk(story) ? <span className="type-caption-medium text-foreground">{desk(story)} · </span> : null}
          {kicker(story)}
        </span>
        <Severity story={story} />
      </div>
      <Heading
        className={`mt-2 text-balance ${lead ? "type-display-small sm:type-display" : "type-display-small"}`}
      >
        <button
          type="button"
          className="rounded-sm text-left group-hover:underline focus-visible:outline focus-visible:outline-ring"
          onClick={(event) => {
            event.stopPropagation();
            onOpen(story.id);
          }}
        >
          {story.narrative.headline}
        </button>
      </Heading>
      {lead ? (
        <>
          <p className="mt-2 max-w-[760px] type-reading-lead text-ink-secondary">{story.narrative.deck}</p>
          <div className="mt-6">
            <HeadFigure story={story} large />
          </div>
          <div className="mt-6">
            <TrendChart story={story} height={260} detailed={false} />
          </div>
          <p className="mt-5 max-w-[760px] type-reading">
            <Highlighted text={story.narrative.what_happened} story={story} />
          </p>
        </>
      ) : (
        <div className="mt-4 grid items-start gap-6 lg:grid-cols-5">
          <div className="min-w-0 lg:col-span-3">
            <HeadFigure story={story} />
            <p className="mt-4 type-body-prose">
              <Highlighted text={story.narrative.what_happened} story={story} />
            </p>
          </div>
          <div className="min-w-0 lg:col-span-2">
            <StoryChart story={story} kind={chartKind(story, position)} />
          </div>
        </div>
      )}
      <div className="mt-5 flex items-center justify-between gap-3">
        <Reactions story={story} reaction={story.reaction} onReact={onReact} />
        <p className="flex items-center gap-1 type-body-medium text-lake">
          Read story
          <ArrowRight
            aria-hidden="true"
            className="size-3.5 transition-transform group-hover:translate-x-0.5"
          />
        </p>
      </div>
    </article>
  );
}

function Edition({
  stories,
  paper,
  onOpen,
  onReact,
}: {
  stories: Story[];
  paper: Newspaper;
  onOpen: Props["onOpen"];
  onReact: React_;
}) {
  // Which desk the reader narrowed the edition to; every desk when null.
  const [only, setOnly] = useState<string | null>(null);
  if (!stories.length)
    return (
      <EmptyState
        className="mt-6"
        title="Nothing material in this edition"
        description="No metric you can read moved beyond its threshold. The next edition is pressed on the view's schedule."
      />
    );
  const desks = paper.sections
    .map((section) => ({
      id: section.view_id,
      name: humanize(section.name),
      count: stories.filter((story) => story.view_id === section.view_id).length,
    }))
    .filter((item) => item.count > 0);
  const active = desks.some((item) => item.id === only) ? only : null;
  const shown = active ? stories.filter((story) => story.view_id === active) : stories;
  const critical = shown.filter((story) => story.severity === "critical").length;
  return (
    <>
      {/* SPEC "Desks": a row of desk tabs, the reader's choice in ink, and
          the edition's counts as status dots on the right. */}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-divider py-2">
        {desks.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Desks">
            <DeskTab pressed={!active} onClick={() => setOnly(null)} label="All desks" count={stories.length} />
            {desks.map((item) => (
              <DeskTab
                key={item.id}
                pressed={active === item.id}
                onClick={() => setOnly(item.id)}
                label={item.name}
                count={item.count}
              />
            ))}
          </div>
        ) : null}
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 type-caption text-ink-secondary">
          <span className="text-muted-foreground">Edition at a glance</span>
          <span className="tabular-nums">
            {shown.length} {shown.length === 1 ? "story" : "stories"}
          </span>
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-status-danger" />
            {critical} critical
          </span>
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-status-warning" />
            {shown.length - critical} material
          </span>
        </p>
      </div>
      <div>
        {shown.map((story, index) => (
          <Entry
            key={story.id}
            story={story}
            position={index}
            onOpen={onOpen}
            onReact={onReact}
          />
        ))}
      </div>
      <p className="border-t border-foreground pt-3 type-caption text-muted-foreground">
        End of edition · {desks.map((item) => item.name).join(" · ")}
      </p>
    </>
  );
}

/** One desk tab: ink when chosen, quiet otherwise; the count follows the name. */
function DeskTab({
  pressed,
  onClick,
  label,
  count,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex h-[26px] items-center gap-1.5 rounded-md px-2.5 type-caption transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        pressed ? "bg-foreground text-background" : "text-ink-secondary hover:bg-subtle hover:text-foreground",
      )}
    >
      <span className={pressed ? "type-caption-medium" : undefined}>{label}</span>
      <span className={cn("tabular-nums", pressed ? "text-background/70" : "text-muted-foreground")}>{count}</span>
    </button>
  );
}

function shiftDay(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

export function NewspaperPage({
  story,
  edition,
  onEdition,
  onOpen,
  onAlerts,
  onInvestigate,
  investigateAgentId,
}: Props) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const client = useQueryClient();
  const key = ["newspaper", epoch, edition ?? "latest"];
  const paper = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => newspaperApi.read(edition, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    // A new pressing appears by itself while the page is on screen; the server
    // answers from the reader's recent access proof, so this stays cheap.
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  // The order is the one the page loaded with. A reaction marks the story at
  // once and reshapes the order on the next load, so nothing jumps under the
  // reader's cursor.
  const react = useMutation({
    mutationFn: ({ id, reaction }: { id: string; reaction: Reaction | null }) =>
      newspaperApi.react(id, reaction),
    onMutate: ({ id, reaction }) => {
      const previous = client.getQueryData<Newspaper>(key);
      client.setQueryData<Newspaper>(key, (current) =>
        current
          ? {
              ...current,
              sections: current.sections.map((section) => ({
                ...section,
                stories: section.stories.map((item) =>
                  item.id === id ? { ...item, reaction } : item,
                ),
              })),
            }
          : current,
      );
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) client.setQueryData(key, context.previous);
    },
  });
  const onReact: React_ = (id, reaction) => react.mutate({ id, reaction });
  const stories = (paper.data?.sections ?? [])
    .flatMap((section) => section.stories)
    .sort(byPriority);
  const pressed = paper.data?.sections
    .map((section) => section.pressed_at)
    .sort()
    .pop();
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[1126px] px-4 pt-5 pb-8 sm:px-8">
        {/* SPEC "Masthead": the edition line and its controls, the paper's
            name centred, then a double rule. */}
        <header className="border-b-[3px] border-double border-foreground pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 type-caption text-ink-secondary">
            {paper.data?.edition_date
              ? `${longDate(paper.data.edition_date)} · ${paper.data.sections.length} ${paper.data.sections.length === 1 ? "view" : "views"} covered${pressed ? ` · Pressed ${new Date(pressed).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" })}` : ""}`
              : edition
                ? `${longDate(edition)}${paper.isFetching ? "" : " · no edition was pressed for this day"}`
                : "Material changes in the business, from the Semantic Views you can read."}
            </p>
            <div className="flex flex-wrap items-center gap-1">
              {onEdition && (edition || paper.data?.edition_date) ? (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      onEdition(shiftDay(edition ?? paper.data!.edition_date!, -1))
                    }
                  >
                    <ChevronLeft aria-hidden="true" />
                    Previous day
                  </Button>
                  {edition ? (
                    <>
                      <Button variant="ghost" size="sm" onClick={() => onEdition(shiftDay(edition, 1))}>
                        Next day
                        <ChevronRight aria-hidden="true" />
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => onEdition()}>
                        Latest edition
                      </Button>
                    </>
                  ) : null}
                </>
              ) : null}
              <Button variant="outline" size="sm" onClick={onAlerts}>
                <BellRing aria-hidden="true" />
                Monitor alerts
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh the edition"
                onClick={() => void paper.refetch()}
              >
                <RefreshCw aria-hidden="true" />
              </Button>
            </div>
          </div>
          <h1 className="mt-2 text-center type-display-large">News</h1>
        </header>
        {react.isError && (
          <p role="alert" className="mt-4 type-body text-destructive">
            Your reaction could not be saved. Try again.
          </p>
        )}
        {paper.isError ? (
          <div className="mt-6">
            <NewsFailure error={paper.error} retry={() => void paper.refetch()} />
          </div>
        ) : paper.isFetching && !paper.data ? (
          <LoadingLines className="mt-6" />
        ) : paper.data && paper.data.sections.length ? (
          <Edition stories={stories} paper={paper.data} onOpen={onOpen} onReact={onReact} />
        ) : (
          <EmptyState
            className="mt-6"
            title={edition ? "No edition for this day" : "No edition to read yet"}
            description={
              edition
                ? "Nothing was pressed for this day, or your role cannot read the views it covered."
                : "News appears after it is switched on for a Semantic View you can read and the first edition is pressed."
            }
          />
        )}
      </div>
      {story && (
        <StoryPanel
          key={`${epoch}:${story}`}
          id={story}
          ids={stories.map((item) => item.id)}
          reaction={stories.find((item) => item.id === story)?.reaction}
          epoch={epoch}
          onOpen={onOpen}
          onReact={onReact}
          onInvestigate={onInvestigate}
          investigateAgentId={investigateAgentId}
        />
      )}
    </div>
  );
}
