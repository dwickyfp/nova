import { ArrowUpRight, Minus, type LucideIcon } from 'lucide-react'
import { useMediaQuery } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

// The design's "Metric card" as Home (frame 01) and Agents (frame 10) draw it.

export type FigureTone = 'lake' | 'green' | 'amber' | 'teal'

const tileClass: Record<FigureTone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  teal: 'bg-tile-teal-bg text-tile-teal',
}

export type FigureTrend = {
  label: string;
  direction: "up" | "down" | "flat";
  tone: "success" | "danger" | "neutral";
  /** Whether the change is good news for this figure (phone wording). */
  good: boolean;
  /** Phone and tablet wording: "+8.2%", or "2 fewer" for a count. */
  words: string;
};

const trendClass = {
  success: "bg-status-success-bg text-status-success",
  danger: "bg-status-danger-bg text-status-danger",
  neutral: "bg-status-neutral-bg text-status-neutral",
};

// Frame 01 draws the trend chip with arrow-up-right whichever way the figure
// moved; the chip's colour and sign carry the direction.
const trendIcon = { up: ArrowUpRight, down: ArrowUpRight, flat: Minus };

/** SPEC "Metric card": 108 high, padding 12 14 10 14, gap 8, r12, 1 px border. */
export function FigureCard({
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
  tone: FigureTone;
  value?: string;
  trend?: FigureTrend;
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
          {/* SPEC "Metric card": a 13 px icon on the 22 px tile. */}
          <Icon className="size-[13px]" />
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

