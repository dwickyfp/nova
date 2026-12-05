import { Link } from "@tanstack/react-router";
import {
  Activity,
  ArrowUpRight,
  Cpu,
  Database,
  Ellipsis,
  EyeOff,
  LayoutGrid,
  Minus,
  Terminal,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { useMediaQuery } from "@/hooks/use-mobile";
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
import { AddToDashboardDialog, type FigureSnapshot } from "./home-add-to-dashboard";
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
    title: () => "Rows scanned",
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
      // Phone (P1) two compact cards a row, tablet (T1) four; desktop (01) full cards.
      className={cn(
        "grid grid-cols-2 gap-2 sm:gap-3",
        shown.length >= 4 ? "md:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3",
      )}
    >
      {shown.map((def) => {
        const figure = summary.data?.[def.id];
        const value = figure?.value === null || figure === undefined ? undefined : formatCount(figure.value);
        const trend = figure ? trendOf(figure, def) : undefined;
        const footer = footerFor(def, period, compare);
        const snapshot: FigureSnapshot | undefined =
          value === undefined
            ? undefined
            : {
                title: def.title(period),
                value,
                change: trend ? `${trend.label} vs ${compareLabel(period, compare)}` : undefined,
                window: footer,
              };
        return (
          <MetricCard
            key={def.id}
            title={def.title(period)}
            icon={def.icon}
            tone={def.tone}
            loading={summary.isLoading}
            failed={summary.isError}
            value={value}
            trend={trend}
            footer={footer}
            menu={
              <MetricMenu
                def={def}
                compare={period === "today" ? compare : undefined}
                onCompare={onCompare}
                onHide={() => onHide(def.id)}
                onViewQueries={onViewQueries}
                figure={snapshot}
              />
            }
          />
        );
      })}
    </section>
  );
}

type Trend = {
  label: string;
  direction: "up" | "down" | "flat";
  tone: "success" | "danger" | "neutral";
  /** Whether the change is good news for this figure (phone wording). */
  good: boolean;
  /** Phone and tablet wording: "+8.2%", or "2 fewer" for a count. */
  words: string;
};

function trendOf(figure: Figure, def: MetricDef): Trend | undefined {
  if (figure.value === null || figure.previous === null) return undefined;
  if (def.delta === "count") {
    const delta = figure.value - figure.previous;
    return trendFrom(delta, formatSignedCount(delta), def.polarity, true);
  }
  const change = percentChange(figure.value, figure.previous);
  if (change === null) return undefined;
  return trendFrom(change, formatPercent(change), def.polarity);
}

/**
 * Frame 01 (desktop) colours a trend by direction alone: a rise is green, a
 * fall red, failed tasks included ("−2" in red). The phone frame P1 words the
 * same change by meaning instead ("2 fewer" in green), so `good` keeps the
 * metric's polarity for that layout.
 */
function trendFrom(change: number, label: string, polarity: Polarity, count = false): Trend {
  if (label === "0" || label === "0%") return { label, direction: "flat", tone: "neutral", good: true, words: "no change" };
  const up = change > 0;
  const words = count ? `${formatCount(Math.abs(change))} ${up ? "more" : "fewer"}` : label;
  return { label, direction: up ? "up" : "down", tone: up ? "success" : "danger", good: polarity === "good" ? up : !up, words };
}

const trendClass = {
  success: "bg-status-success-bg text-status-success",
  danger: "bg-status-danger-bg text-status-danger",
  neutral: "bg-status-neutral-bg text-status-neutral",
};

// Frame 01 draws the trend chip with arrow-up-right whichever way the figure
// moved; the chip's colour and sign carry the direction.
const trendIcon = { up: ArrowUpRight, down: ArrowUpRight, flat: Minus };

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
  // One trend, rendered once: the chip on desktop, the words under the value below lg.
  const compact = !useMediaQuery("(min-width: 1024px)");
  const showTrend = trend && !loading && !failed;
  return (
    <article
      data-slot="home-metric"
      // Below lg the card is compact (P1, T1): no icon or menu, the trend in words under the value.
      className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-surface px-3.5 py-3 lg:gap-2 lg:pt-3 lg:pr-3.5 lg:pb-[5px] lg:pl-3.5"
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("hidden size-[22px] shrink-0 items-center justify-center rounded-sm lg:flex", tileClass[tone])}
        >
          <Icon className="size-4" />
        </span>
        <h2 className="min-w-0 flex-1 truncate type-caption text-ink-secondary lg:type-body-medium lg:text-foreground">{title}</h2>
        <span className="hidden lg:contents">{menu}</span>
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
        {showTrend && TrendIcon && !compact ? (
          <span
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-sm pr-1.5 pl-1 type-caption-medium",
              trendClass[trend.tone],
            )}
          >
            <TrendIcon aria-hidden="true" className="size-3" />
            {trend.label}
          </span>
        ) : null}
      </div>
      <div className="hidden h-px bg-divider lg:block" />
      <p className="truncate type-caption text-muted-foreground">
        {showTrend && compact ? (
          <span className={cn("me-1.5", trend.tone === "neutral" ? "text-muted-foreground" : trend.good ? "text-status-success" : "text-status-danger")}>
            {trend.words}
          </span>
        ) : null}
        {failed ? (
          "Could not load this figure"
        ) : showTrend && compact ? (
          footer.charAt(0).toLowerCase() + footer.slice(1)
        ) : (
          footer
        )}
      </p>
    </article>
  );
}

function compareLabel(period: Period, compare: Compare): string {
  if (period !== "today") return "the period before";
  return compare === "last_week" ? "same day last week" : "yesterday";
}

/** Frame 01d: view, open, add to a dashboard, compare and hide. */
function MetricMenu({
  def,
  compare,
  onCompare,
  onHide,
  onViewQueries,
  figure,
}: {
  def: MetricDef;
  compare?: Compare;
  onCompare: (value: Compare) => void;
  onHide: () => void;
  onViewQueries: () => void;
  figure?: FigureSnapshot;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Figure options" className="-my-1 -me-1 text-muted-foreground">
          <Ellipsis className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      {/* 01d: the menu's right edge sits 8 px inside the ⋯ icon's. */}
      <DropdownMenuContent align="end" alignOffset={8} className="w-[210px]">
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
        <DropdownMenuItem disabled={!figure} onSelect={() => setAdding(true)}>
          <LayoutGrid />
          Add to a dashboard
        </DropdownMenuItem>
        {compare ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Compare with</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={compare} onValueChange={(value) => onCompare(value as Compare)}>
              {/* 01d indents the choices to the icon column's text edge. */}
              <DropdownMenuRadioItem value="previous" className="ps-[30px]">
                Yesterday
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="last_week" className="ps-[30px]">
                Same day last week
              </DropdownMenuRadioItem>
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
    {figure ? <AddToDashboardDialog figure={figure} open={adding} onOpenChange={setAdding} /> : null}
    </>
  );
}
