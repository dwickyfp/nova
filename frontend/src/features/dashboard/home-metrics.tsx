import { Link } from "@tanstack/react-router";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Cpu,
  Database,
  Ellipsis,
  EyeOff,
  Minus,
  Terminal,
  Workflow,
  type LucideIcon,
} from "lucide-react";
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
import { formatCount, formatPercent, formatSignedCount, percentChange } from "./home-data";
import { useHomeSummary, type Compare, type Figure, type MetricId, type Period } from "./home-api";

type Tone = "lake" | "green" | "amber" | "teal";
/** good: a rise is good news; bad: a rise is bad news (failures). */
type Polarity = "good" | "bad";

const tileClass: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
};

const periodLabel: Record<Period, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };

type MetricDef = {
  id: MetricId;
  title: (period: Period) => string;
  icon: LucideIcon;
  tone: Tone;
  polarity: Polarity;
  /** Failures change by a count; the other figures by a percentage. */
  delta: "count" | "percent";
  open: { label: string; to: string };
  viewQueries?: boolean;
};

const METRICS: MetricDef[] = [
  {
    id: "queries",
    title: (period) => (period === "today" ? "Queries today" : `Queries, ${period === "7d" ? "7" : "30"} days`),
    icon: Terminal,
    tone: "lake",
    polarity: "good",
    delta: "percent",
    open: { label: "Open in Monitoring", to: "/monitoring/queries" },
    viewQueries: true,
  },
  {
    id: "rows",
    title: () => "Rows returned",
    icon: Database,
    tone: "green",
    polarity: "good",
    delta: "percent",
    open: { label: "Open in Monitoring", to: "/monitoring/queries" },
    viewQueries: true,
  },
  {
    id: "failed_tasks",
    title: () => "Failed tasks",
    icon: Workflow,
    tone: "amber",
    polarity: "bad",
    delta: "count",
    open: { label: "Open in Tasks", to: "/tasks" },
  },
  {
    id: "ai_tokens",
    title: () => "AI tokens",
    icon: Cpu,
    tone: "teal",
    polarity: "good",
    delta: "percent",
    open: { label: "Open in AI Monitoring", to: "/monitoring/ai" },
  },
];

function footerFor(def: MetricDef, period: Period, compare: Compare): string {
  if (def.id === "queries") {
    if (period !== "today") return `vs the ${period === "7d" ? "7" : "30"} days before`;
    return compare === "last_week" ? "vs same day last week" : "vs yesterday";
  }
  if (def.id === "failed_tasks" && period === "today") return "Since 00:00";
  return periodLabel[period];
}

/**
 * Four headline figures from `/home/summary`: the caller's own queries, rows,
 * failed task runs on graphs they can see, and AI tokens, each against an
 * earlier window.
 */
export function HomeMetrics({
  period,
  compare,
  hidden,
  onCompare,
  onHide,
  onViewQueries,
}: {
  period: Period;
  compare: Compare;
  hidden: MetricId[];
  onCompare: (value: Compare) => void;
  onHide: (id: MetricId) => void;
  onViewQueries: () => void;
}) {
  const summary = useHomeSummary(period, period === "today" ? compare : "previous");
  const shown = METRICS.filter((def) => !hidden.includes(def.id));
  if (shown.length === 0) return null;

  return (
    <section
      aria-label="Your figures"
      className={cn("grid grid-cols-2 gap-2 sm:gap-3", shown.length >= 4 ? "xl:grid-cols-4" : "xl:grid-cols-3")}
    >
      {shown.map((def) => {
        const figure = summary.data?.[def.id];
        return (
          <MetricCard
            key={def.id}
            title={def.title(period)}
            icon={def.icon}
            tone={def.tone}
            loading={summary.isLoading}
            failed={summary.isError}
            value={figure?.value === null || figure === undefined ? undefined : formatCount(figure.value)}
            trend={figure ? trendOf(figure, def) : undefined}
            footer={footerFor(def, period, compare)}
            menu={
              <MetricMenu
                def={def}
                compare={period === "today" ? compare : undefined}
                onCompare={onCompare}
                onHide={() => onHide(def.id)}
                onViewQueries={onViewQueries}
              />
            }
          />
        );
      })}
    </section>
  );
}

type Trend = { label: string; direction: "up" | "down" | "flat"; tone: "success" | "danger" | "neutral" };

function trendOf(figure: Figure, def: MetricDef): Trend | undefined {
  if (figure.value === null || figure.previous === null) return undefined;
  if (def.delta === "count") {
    const delta = figure.value - figure.previous;
    return trendFrom(delta, formatSignedCount(delta), def.polarity);
  }
  const change = percentChange(figure.value, figure.previous);
  if (change === null) return undefined;
  return trendFrom(change, formatPercent(change), def.polarity);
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
          <p
            className={cn(
              "min-w-0 flex-1 truncate type-figure-large",
              failed || !value ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {failed ? "—" : (value ?? "—")}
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
      <p className="truncate type-caption text-muted-foreground">{failed ? "Could not load this figure" : footer}</p>
    </article>
  );
}

/** Frame 01d: view, open, compare and hide. */
function MetricMenu({
  def,
  compare,
  onCompare,
  onHide,
  onViewQueries,
}: {
  def: MetricDef;
  compare?: Compare;
  onCompare: (value: Compare) => void;
  onHide: () => void;
  onViewQueries: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Figure options" className="-my-1 text-muted-foreground">
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[210px]">
        {def.viewQueries ? (
          <DropdownMenuItem onSelect={onViewQueries}>
            <Terminal />
            View queries
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem asChild>
          <Link to={def.open.to}>
            <Activity />
            {def.open.label}
          </Link>
        </DropdownMenuItem>
        {compare ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Compare with</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={compare} onValueChange={(value) => onCompare(value as Compare)}>
              <DropdownMenuRadioItem value="previous">Yesterday</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="last_week">Same day last week</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onHide}>
          <EyeOff />
          Hide from Home
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
