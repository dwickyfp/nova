import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarRange,
  Ellipsis,
  Minus,
  Terminal,
  Timer,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatCount,
  formatDuration,
  formatPercent,
  formatSignedCount,
  percentChange,
  todayWindow,
  weekWindow,
  windowParams,
  type QueryStats,
  type Window,
} from "./home-data";

type Tone = "lake" | "green" | "amber" | "teal";
type Compare = "yesterday" | "last-week";
/** good: a rise is good news; bad: a rise is bad news (failures, run time). */
type Polarity = "good" | "bad";

const tileClass: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
};

function statsKey(window: Window) {
  return ["dashboard", "query-stats", window.from.getTime(), window.to.getTime()];
}

function useStats(window: Window, enabled = true) {
  return useQuery<QueryStats>({
    queryKey: statsKey(window),
    queryFn: () => api.get<QueryStats>(`/query/history/stats?${windowParams(window)}`),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * Four headline figures from the signed-in user's own query history
 * (`/query/history/stats`), each against an earlier window.
 */
export function HomeMetrics({ now, onViewQueries }: { now: Date; onViewQueries: () => void }) {
  const [compare, setCompare] = useState<Compare>("yesterday");
  const today = useStats(todayWindow(now));
  const yesterday = useStats(todayWindow(now, 1), compare === "yesterday");
  const lastWeekDay = useStats(todayWindow(now, 7), compare === "last-week");
  const week = useStats(weekWindow(now));
  const previousWeek = useStats(weekWindow(now, true));

  const baseline = compare === "yesterday" ? yesterday : lastWeekDay;
  const compareLabel = compare === "yesterday" ? "vs yesterday" : "vs same day last week";
  const t = today.data;
  const b = baseline.data;

  const menu = (
    <MetricMenu
      compare={compare}
      onCompare={setCompare}
      onViewQueries={onViewQueries}
    />
  );

  return (
    <section aria-label="Your query figures" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <MetricCard
        title="Queries today"
        icon={Terminal}
        tone="lake"
        loading={today.isLoading}
        failed={today.isError}
        value={t ? formatCount(t.total) : undefined}
        trend={t && b ? percentTrend(t.total, b.total, "good") : undefined}
        footer={compareLabel}
        menu={menu}
      />
      <MetricCard
        title="Failed queries"
        icon={TriangleAlert}
        tone="amber"
        loading={today.isLoading}
        failed={today.isError}
        value={t ? formatCount(t.error_count) : undefined}
        trend={t && b ? countTrend(t.error_count - b.error_count, "bad") : undefined}
        footer="Since 00:00"
        menu={menu}
      />
      <MetricCard
        title="Average run time"
        icon={Timer}
        tone="green"
        loading={today.isLoading}
        failed={today.isError}
        value={t ? formatDuration(t.total ? t.avg_duration_ms : null) : undefined}
        trend={
          t?.avg_duration_ms && b?.avg_duration_ms && t.total && b.total
            ? percentTrend(t.avg_duration_ms, b.avg_duration_ms, "bad")
            : undefined
        }
        footer="Today"
        menu={menu}
      />
      <MetricCard
        title="Queries this week"
        icon={CalendarRange}
        tone="teal"
        loading={week.isLoading}
        failed={week.isError}
        value={week.data ? formatCount(week.data.total) : undefined}
        trend={
          week.data && previousWeek.data
            ? percentTrend(week.data.total, previousWeek.data.total, "good")
            : undefined
        }
        footer="Last 7 days"
        menu={<MetricMenu onViewQueries={onViewQueries} />}
      />
    </section>
  );
}

type Trend = { label: string; direction: "up" | "down" | "flat"; tone: "success" | "danger" | "neutral" };

function percentTrend(current: number, previous: number, polarity: Polarity): Trend | undefined {
  const change = percentChange(current, previous);
  if (change === null) return undefined;
  return trendFrom(change, formatPercent(change), polarity);
}

function countTrend(delta: number, polarity: Polarity): Trend {
  return trendFrom(delta, formatSignedCount(delta), polarity);
}

function trendFrom(change: number, label: string, polarity: Polarity): Trend {
  if (label === "0" || label === "0%") return { label, direction: "flat", tone: "neutral" };
  const up = change > 0;
  const good = polarity === "good" ? up : !up;
  return { label, direction: up ? "up" : "down", tone: good ? "success" : "danger" };
}

const trendClass = {
  success: "bg-status-success-bg text-status-success",
  danger: "bg-status-danger-bg text-status-danger",
  neutral: "bg-status-neutral-bg text-status-neutral",
};

const trendIcon = { up: ArrowUpRight, down: ArrowDownRight, flat: Minus };

/** SPEC "Metric card": 108 high, padding 12 14 10 14, gap 8, r12, 1 px border. */
function MetricCard({
  title,
  icon: Icon,
  tone,
  value,
  trend,
  footer,
  loading,
  failed,
  menu,
}: {
  title: string;
  icon: LucideIcon;
  tone: Tone;
  value?: string;
  trend?: Trend;
  footer: string;
  loading: boolean;
  failed: boolean;
  menu: React.ReactNode;
}) {
  const TrendIcon = trend ? trendIcon[trend.direction] : null;
  return (
    <article
      data-slot="home-metric"
      className="flex min-w-0 flex-col gap-[7px] rounded-xl border border-border bg-surface pt-3 pr-3.5 pb-2 pl-3.5"
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("flex size-[22px] shrink-0 items-center justify-center rounded-sm", tileClass[tone])}
        >
          <Icon className="size-[13px]" />
        </span>
        <h2 className="min-w-0 flex-1 truncate type-body-medium text-foreground">{title}</h2>
        {menu}
      </div>
      <div className="flex min-h-7 items-center gap-2">
        {loading ? (
          <span aria-label="Loading" className="h-5 w-20 animate-pulse rounded-xs bg-muted" />
        ) : (
          <p className={cn("min-w-0 flex-1 truncate type-figure-large", failed || !value ? "text-muted-foreground" : "text-foreground")}>
            {failed ? "—" : value ?? "—"}
          </p>
        )}
        {trend && TrendIcon && !loading && !failed ? (
          <span
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-sm pr-1.5 pl-1 type-caption-medium tabular-nums",
              trendClass[trend.tone],
            )}
          >
            <TrendIcon aria-hidden="true" className="size-3" />
            {trend.label}
          </span>
        ) : null}
      </div>
      <div className="h-px bg-divider" />
      <p className="truncate type-caption text-muted-foreground">
        {failed ? "Could not load your query history" : footer}
      </p>
    </article>
  );
}

function MetricMenu({
  compare,
  onCompare,
  onViewQueries,
}: {
  compare?: Compare;
  onCompare?: (value: Compare) => void;
  onViewQueries: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Figure options" className="-my-1 text-muted-foreground">
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onSelect={onViewQueries}>
          <Terminal />
          View queries
        </DropdownMenuItem>
        {compare && onCompare ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Compare with</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={compare} onValueChange={(value) => onCompare(value as Compare)}>
              <DropdownMenuRadioItem value="yesterday">Yesterday</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="last-week">Same day last week</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
