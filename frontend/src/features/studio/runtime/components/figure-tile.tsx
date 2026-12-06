/**
 * One headline figure: the shared tile of registry `KpiTiles` and page
 * `Metric`s. A change reads as an arrow and a coloured figure (+12.4%) and a
 * badge as a muted note beside it, so a row of tiles scans like a dashboard header.
 */
import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";

export type Figure = {
  label: string;
  value: number | null;
  format?: "number" | "currency" | "percent";
  /** Relative change as a fraction: 0.12 reads as +12%. */
  delta?: number | null;
  badge?: string;
  currency?: string;
  decimals?: number;
  /** "points": the delta is a difference of two percentages as a fraction; 0.031 reads as +3.1 pts. */
  deltaUnit?: "relative" | "points";
  /** "down" where a fall is good (refunds, costs): a rise then reads red and a fall green. */
  better?: "up" | "down";
};

function formatter(figure: Figure): Intl.NumberFormat {
  const options: Intl.NumberFormatOptions = {
    maximumFractionDigits: figure.decimals ?? 2,
    minimumFractionDigits: figure.decimals !== undefined ? Math.min(figure.decimals, 2) : 0,
  };
  if (figure.format === "currency" && figure.currency) {
    Object.assign(options, { style: "currency", currency: figure.currency });
  }
  if (figure.format === "percent") options.style = "percent";
  return new Intl.NumberFormat(undefined, options);
}

/** The exact value, as shown in the tile's title. */
function exactFigure(figure: Figure): string {
  return figure.value === null ? "" : formatter(figure).format(figure.value);
}

/** Large figures read compact on a tile; the exact value stays in its title. */
function compactFigure(figure: Figure): string {
  if (figure.value === null) return "";
  if (Math.abs(figure.value) < 1_000_000 || figure.format === "percent") return exactFigure(figure);
  return new Intl.NumberFormat(undefined, {
    notation: "compact",
    maximumFractionDigits: 1,
    ...(figure.format === "currency" && figure.currency
      ? { style: "currency", currency: figure.currency }
      : {}),
  }).format(figure.value);
}

/**
 * Tile columns follow the space the tiles get, not the window: at most three
 * per row and never narrower than 7rem, so tiles in a half-width row wrap
 * instead of cutting their figures short, and a lone tile keeps its size.
 * In a narrow card (under 28rem, as in the conversation pane of O2) three
 * tiles still share a row and each switches to the compact figure. A phone
 * (M2) is not such a pane: two tiles share a row and keep the large figure.
 */
export const FIGURE_GRID =
  "@container grid gap-2.5 grid-cols-[repeat(auto-fill,minmax(max(min(100%,7rem),calc((100%_-_1.25rem)/3)),1fr))]";

const change = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});
const points = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, signDisplay: "exceptZero" });

function changeText(delta: number, unit: Figure["deltaUnit"]): string {
  return unit === "points" ? `${points.format(delta * 100)} pts` : change.format(delta);
}

export function FigureTile({ figure }: { figure: Figure }) {
  const delta = typeof figure.delta === "number" && Number.isFinite(figure.delta) ? figure.delta : null;
  const good = delta === null ? 0 : figure.better === "down" ? -delta : delta;
  return (
    <div
      className="flex min-w-0 flex-col gap-1 rounded-lg border border-divider bg-card px-3 py-2.5 @max-[28rem]:gap-0.5 @max-[28rem]:px-2.5 @max-[28rem]:py-2 max-sm:gap-1! max-sm:px-3! max-sm:py-2.5!"
      data-figure
    >
      <dt className="line-clamp-2 type-caption text-muted-foreground" title={figure.label}>
        {figure.label}
      </dt>
      <dd
        className="truncate type-figure-large @max-[28rem]:type-figure-small max-sm:type-figure-large!"
        title={figure.value === null ? undefined : exactFigure(figure)}
      >
        {figure.value === null ? (
          <span className="text-muted-foreground">No value</span>
        ) : (
          compactFigure(figure)
        )}
      </dd>
      {delta !== null || figure.badge ? (
        <dd className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 type-caption">
          {delta !== null ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 tabular-nums",
                good > 0 ? "text-success-strong" : good < 0 ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {delta > 0 ? (
                <ArrowUpRight className="size-3" aria-hidden="true" />
              ) : delta < 0 ? (
                <ArrowDownRight className="size-3" aria-hidden="true" />
              ) : null}
              {changeText(delta, figure.deltaUnit)}
            </span>
          ) : null}
          {figure.badge ? (
            <span className="truncate text-muted-foreground">
              {figure.badge}
            </span>
          ) : null}
        </dd>
      ) : null}
    </div>
  );
}
