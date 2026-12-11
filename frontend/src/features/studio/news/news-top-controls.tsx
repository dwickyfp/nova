import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, Calendar, ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { intelligenceApi, type News } from "@/features/intelligence/lifecycle-api";
import { calendarDay } from "./format";
import { newspaperApi, type EditionDay } from "./newspaper-api";
import { dayTitle } from "./paper-parts";
import { editionNumber, useNewspaper } from "./use-newspaper";

const CLOSED = new Set(["resolved", "dismissed"]);

export function shiftDay(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function monthOf(value: string) {
  return value.slice(0, 7);
}

function shiftMonth(month: string, by: number) {
  const [year, number] = month.split("-").map(Number);
  const date = new Date(Date.UTC(year, number - 1 + by, 1));
  return date.toISOString().slice(0, 7);
}

/**
 * SPEC News "Top bar actions": previous and next edition around the edition
 * picker, refresh, and Monitor alerts with its open count. They sit in
 * LakeStudio's top bar before the role switcher.
 */
export function NewsTopControls({
  edition,
  onEdition,
  onAlerts,
  alerts,
}: {
  edition?: string;
  onEdition: (edition?: string) => void;
  onAlerts: () => void;
  /** The alerts desk is open. */
  alerts: boolean;
}) {
  const client = useQueryClient();
  const paper = useNewspaper(edition);
  const latest = useNewspaper(undefined);
  const day = edition ?? paper.data?.edition_date ?? null;
  const newest = latest.data?.edition_date ?? null;
  const number = editionNumber(paper.data);
  const [open, setOpen] = useState(false);
  const count = useQuery({
    queryKey: ["intelligence", paper.epoch, "news", "open-count"],
    queryFn: () => intelligenceApi.page<News>("news"),
    staleTime: 30_000,
    retry: false,
    select: (page) => page.items.filter((item) => !CLOSED.has(item.status)).length,
  });
  const go = (next: string) => onEdition(newest && next >= newest ? undefined : next);
  // News switched off for this account: the page says so, and editions,
  // refresh and alerts have nothing to act on.
  if (paper.error instanceof ApiError && paper.error.status === 403) return null;
  const label = !edition ? "Today" : calendarDay(edition).toLocaleDateString("en", { day: "numeric", month: "short" });
  return (
    <div data-slot="news-top-controls" className="flex shrink-0 items-center gap-1.5">
      <div className="flex items-center gap-0.5 max-sm:hidden">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous edition" disabled={!day} onClick={() => day && go(shiftDay(day, -1))}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            aria-label={`Choose an edition. Showing ${label}${number ? `, edition ${number}` : ""}`}
            className={cn(
              "flex h-[26px] items-center gap-1.5 rounded-[7px] border px-2 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              open ? "border-input bg-surface" : "border-transparent hover:bg-muted",
            )}
          >
            <Calendar aria-hidden="true" className="size-[13px] text-muted-foreground" />
            <span className="type-caption text-foreground">
              {label}
              {number ? ` · Edition ${number}` : ""}
            </span>
            <ChevronDown aria-hidden="true" className="size-[11px] text-muted-foreground" />
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={4} className="flex w-[300px] flex-col gap-2 rounded-xl p-3">
            <EditionPicker
              selected={day}
              newest={newest}
              onPick={(next) => {
                setOpen(false);
                go(next);
              }}
            />
          </PopoverContent>
        </Popover>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next edition"
          disabled={!edition}
          onClick={() => edition && go(shiftDay(edition, 1))}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Refresh the edition"
        onClick={() => void client.invalidateQueries({ queryKey: ["newspaper", paper.epoch] })}
      >
        <RefreshCw aria-hidden="true" />
      </Button>
      <button
        type="button"
        aria-pressed={alerts}
        onClick={onAlerts}
        className={cn(
          "flex h-[26px] items-center gap-1.5 rounded-[7px] border border-border ps-2 pe-1.5 transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          alerts ? "bg-muted" : "bg-surface",
        )}
      >
        <BellRing aria-hidden="true" className="size-[13px] text-ink-secondary" />
        <span className="type-caption text-foreground max-sm:sr-only">Monitor alerts</span>
        {count.data ? (
          <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-status-danger px-[5px] type-caption-medium text-surface tabular-nums">
            <span className="sr-only">, open: </span>
            {count.data}
          </span>
        ) : null}
      </button>
    </div>
  );
}

const WEEK = ["M", "T", "W", "T", "F", "S", "S"];

/** SPEC News N6a "Edition picker": a month of editions, critical days marked. */
function EditionPicker({
  selected,
  newest,
  onPick,
}: {
  selected: string | null;
  newest: string | null;
  onPick: (day: string) => void;
}) {
  const [month, setMonth] = useState(() => monthOf(selected ?? newest ?? new Date().toISOString().slice(0, 10)));
  const [focus, setFocus] = useState<string | null>(null);
  const days = useQuery({
    queryKey: ["newspaper", "editions", month],
    queryFn: ({ signal }) => newspaperApi.editions(month, signal),
    staleTime: 60_000,
    retry: false,
  });
  const known = new Map((days.data?.days ?? []).map((day) => [day.date, day]));
  const [year, number] = month.split("-").map(Number);
  const first = new Date(Date.UTC(year, number - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const preview: EditionDay | undefined =
    known.get(focus ?? "") ?? known.get(selected ?? "") ?? [...known.values()].pop();
  const title = first.toLocaleDateString("en", { month: "long", year: "numeric", timeZone: "UTC" });
  return (
    <>
      <div className="flex items-center gap-1">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <p className="flex-1 text-center type-title-section text-foreground" aria-live="polite">{title}</p>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next month"
          disabled={!!newest && month >= monthOf(newest)}
          onClick={() => setMonth(shiftMonth(month, 1))}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      <div role="grid" aria-label={`Editions in ${title}`} className="grid w-[276px] grid-cols-7">
        {WEEK.map((name, index) => (
          <span key={index} aria-hidden="true" className="flex h-[22px] items-center justify-center type-caption text-muted-foreground">
            {name}
          </span>
        ))}
        {Array.from({ length: lead }, (_, index) => (
          <span key={`pad-${index}`} aria-hidden="true" className="h-[34px]" />
        ))}
        {Array.from({ length }, (_, index) => {
          const date = `${month}-${String(index + 1).padStart(2, "0")}`;
          const entry = known.get(date);
          const on = date === selected;
          const mark = entry?.critical ? "bg-status-danger" : entry?.material ? "bg-status-warning" : "bg-transparent";
          return (
            <button
              key={date}
              type="button"
              disabled={!entry}
              aria-pressed={on}
              aria-label={`${dayTitle(date)}${entry?.number ? `, edition ${entry.number}` : entry ? "" : ", no edition"}`}
              onMouseEnter={() => setFocus(date)}
              onFocus={() => setFocus(date)}
              onClick={() => onPick(date)}
              className="group flex h-[34px] flex-col items-center justify-center gap-0.5 rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default"
            >
              <span
                className={cn(
                  "flex h-[22px] w-7 items-center justify-center rounded-[7px] type-caption tabular-nums",
                  on ? "bg-ink text-surface" : entry ? "text-foreground group-hover:bg-muted" : "text-disabled",
                  focus === date && !on && "bg-muted",
                )}
              >
                {index + 1}
              </span>
              <span aria-hidden="true" className={cn("size-1 rounded-full", mark)} />
            </button>
          );
        })}
      </div>
      <span aria-hidden="true" className="h-px bg-divider" />
      {preview ? (
        <div className="flex flex-col gap-0.5">
          <p className="type-caption-medium text-foreground">
            {dayTitle(preview.date)}
            {preview.number ? ` · Edition ${preview.number}` : ""}
          </p>
          <p className="w-[270px] type-caption text-ink-secondary">
            {preview.lead ? `Lead: ${preview.lead.headline}` : "Open this edition to see its stories."}
          </p>
        </div>
      ) : (
        <p className="type-caption text-muted-foreground">{days.isFetching ? "Loading editions…" : "No edition this month."}</p>
      )}
      <div className="flex items-center gap-2.5">
        <span className="flex items-center gap-[5px]">
          <span aria-hidden="true" className="size-[5px] rounded-full bg-status-danger" />
          <span className="type-caption text-muted-foreground">Critical story</span>
        </span>
        <span className="flex items-center gap-[5px]">
          <span aria-hidden="true" className="size-[5px] rounded-full bg-status-warning" />
          <span className="type-caption text-muted-foreground">Material only</span>
        </span>
      </div>
    </>
  );
}
