import { Link } from "@tanstack/react-router";
import {
  Activity,
  Cpu,
  Database,
  Ellipsis,
  EyeOff,
  LayoutGrid,
  Terminal,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { FigureCard as MetricCard, type FigureTone, type FigureTrend as Trend } from "@/components/ui/figure-card";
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

type Tone = FigureTone;
/** good: a rise is good news; bad: a rise is bad news (failures). */
type Polarity = "good" | "bad";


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

function footerFor(def: MetricDef, period: Period, compare: Compare, compared: boolean): string {
  // "vs yesterday" names a comparison; without a change shown it compares nothing.
  if (def.id === "queries" && compared) {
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
      // Phone (P1) two compact cards a row; tablet (T1), Expanded (S2 rail) and
      // desktop (01) one row of four.
      className={cn(
        "grid grid-cols-2 gap-2 sm:gap-3",
        shown.length >= 4 ? "md:grid-cols-4" : "md:grid-cols-3",
      )}
    >
      {shown.map((def) => {
        const figure = summary.data?.[def.id];
        const value = figure?.value === null || figure === undefined ? undefined : formatCount(figure.value);
        const trend = figure ? trendOf(figure, def) : undefined;
        // A loaded figure with no value is one the engine does not record ("—"), not a zero.
        const footer =
          summary.data && value === undefined ? "Not recorded" : footerFor(def, period, compare, trend !== undefined);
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
function trendFrom(change: number, label: string, polarity: Polarity, count = false): Trend | undefined {
  // No change gets no chip: a grey "−0" reads as noise, and the figure already says it.
  if (change === 0 || /^[−+-]?0(\.0+)?%?$/.test(label)) return undefined;
  const up = change > 0;
  const words = count ? `${formatCount(Math.abs(change))} ${up ? "more" : "fewer"}` : label;
  return { label, direction: up ? "up" : "down", tone: up ? "success" : "danger", good: polarity === "good" ? up : !up, words };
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
