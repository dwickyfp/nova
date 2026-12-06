import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cn } from "@/lib/utils";
import { calendarDay, formatValue } from "./format";
import type { SeriesPoint } from "./newspaper-api";

/** The width of an element as it lays out; charts draw to it. */
export function useWidth<T extends HTMLElement>(initial: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setWidth(Math.max(0, Math.round(node.getBoundingClientRect().width)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function points(values: number[], width: number, height: number, max: number, min = 0) {
  const span = max - min || 1;
  return values.map(
    (value, index) =>
      [values.length > 1 ? (index * width) / (values.length - 1) : 0, height - ((value - min) / span) * height] as const,
  );
}

function path(list: readonly (readonly [number, number])[]) {
  return list.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
}

export type ChartTone = "lake" | "danger" | "warning" | "success" | "muted";

const STROKE: Record<ChartTone, string> = {
  lake: "stroke-lake",
  danger: "stroke-status-danger",
  warning: "stroke-status-warning",
  success: "stroke-status-success",
  muted: "stroke-muted-foreground",
};
const FILL: Record<ChartTone, string> = {
  lake: "fill-lake",
  danger: "fill-status-danger",
  warning: "fill-status-warning",
  success: "fill-status-success",
  muted: "fill-muted-foreground",
};

/** SPEC News "Sparkline": a 1.25 px line with a 5 px dot on the latest value. */
export function Sparkline({
  values,
  width = 72,
  height = 20,
  tone = "muted",
  className,
}: {
  values: number[];
  width?: number;
  height?: number;
  tone?: ChartTone;
  className?: string;
}) {
  if (values.length < 2) return <span aria-hidden="true" style={{ width, height }} className={cn("shrink-0", className)} />;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const list = points(values, width - 3, height - 4, max === min ? max + 1 : max, min).map(
    ([x, y]) => [x, y + 2] as const,
  );
  const [lastX, lastY] = list[list.length - 1];
  return (
    <svg aria-hidden="true" width={width} height={height} className={cn("shrink-0 overflow-visible", className)}>
      <path d={path(list)} fill="none" strokeWidth={1.25} className={STROKE[tone]} />
      <circle cx={lastX} cy={lastY} r={2.5} className={FILL[tone]} />
    </svg>
  );
}

/** SPEC News "Mini bars": one bar per period, the latest in the accent. */
export function MiniBars({
  values,
  width = 100,
  height = 30,
  highlight = true,
}: {
  values: number[];
  width?: number;
  height?: number;
  highlight?: boolean;
}) {
  const max = Math.max(...values.map(Math.abs), 1e-9);
  const slot = width / Math.max(values.length, 1);
  return (
    <svg aria-hidden="true" width={width} height={height} className="shrink-0">
      {values.map((value, index) => {
        const h = Math.max(2, (Math.abs(value) / max) * height);
        const last = index === values.length - 1;
        return (
          <rect
            key={index}
            x={index * slot}
            y={height - h}
            width={Math.max(1, slot - 2)}
            height={h}
            rx={1}
            className={last ? (highlight ? "fill-lake" : "fill-disabled") : "fill-chart-7"}
          />
        );
      })}
    </svg>
  );
}

/** Round a step to 1, 2, 2.5, 4 or 5 times a power of ten. */
function niceStep(raw: number) {
  if (!(raw > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const scaled = raw / power;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 4 ? 4 : scaled <= 5 ? 5 : 10;
  return nice * power;
}

export function tickLabel(value: number, unit: string | null) {
  if (unit === "%") return `${new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(value)}%`;
  return formatValue(value, unit, true);
}

function dayLabel(date: string) {
  const day = calendarDay(date);
  return `${day.getDate()} ${day.toLocaleDateString("en", { month: "short" })}`;
}

function readingDay(date: string) {
  const day = calendarDay(date);
  return `${day.toLocaleDateString("en", { weekday: "long" })} ${day.getDate()} ${day.toLocaleDateString("en", { month: "long" })}`;
}

const LEFT = 34;

/**
 * SPEC News "Hero chart": the lead story's line over its days, an optional
 * comparison line, four grid lines and three date labels. Pointing at a day
 * draws the reading line and a tooltip with both values for that day.
 */
export type ChartMark = { date: string; title: string; detail: string };

export function HeroChart({
  series,
  comparison,
  name,
  comparisonName,
  unit,
  height = 196,
  initialHover,
  marks = [],
}: {
  series: SeriesPoint[];
  comparison?: SeriesPoint[] | null;
  name: string;
  comparisonName?: string;
  unit: string | null;
  height?: number;
  /** A day to read on first paint (the visual check starts from one). */
  initialHover?: number;
  /** Business events marked on their day: a dashed line and a two-line note. */
  marks?: ChartMark[];
}) {
  const [ref, total] = useWidth<HTMLDivElement>(778);
  const [hover, setHover] = useState<number | null>(initialHover ?? null);
  const width = Math.max(40, total - LEFT);
  const byDate = new Map((comparison ?? []).map((point) => [point.date, point.value]));
  const other = comparison?.length ? series.map((point) => byDate.get(point.date) ?? null) : null;
  const values = series.map((point) => point.value);
  const top = Math.max(...values, ...(other ?? []).map((value) => value ?? 0), 0);
  const step = niceStep(top / 3.4);
  const max = step * 3.5;
  const main = points(values, width, height, max).map(([x, y]) => [x + LEFT, y] as const);
  const second = other
    ? points(other.map((value) => value ?? 0), width, height, max).map(([x, y]) => [x + LEFT, y] as const)
    : null;
  const area = main.length
    ? `M${main[0][0]} ${height}` + main.map(([x, y]) => `L${x.toFixed(1)} ${y.toFixed(1)}`).join("") + `L${main[main.length - 1][0]} ${height}Z`
    : "";
  const middle = Math.floor((series.length - 1) / 2);
  const onMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - box.left - LEFT;
    if (series.length < 2) return;
    const index = Math.round((x / width) * (series.length - 1));
    setHover(Math.max(0, Math.min(series.length - 1, index)));
  };
  const at = hover != null && main[hover] ? hover : null;
  const dayIndex = new Map(series.map((point, index) => [point.date, index]));
  const placed = marks.flatMap((mark) => {
    const index = dayIndex.get(mark.date);
    return index == null || !main[index] ? [] : [{ ...mark, x: main[index][0] }];
  });
  const tipLeft = at != null ? (main[at][0] - 208 >= LEFT ? main[at][0] - 208 : main[at][0] + 12) : 0;
  return (
    <div ref={ref} data-slot="hero-chart" className="relative w-full" style={{ height: height + 22 }}>
      <svg
        role="img"
        aria-label={`${name} by day`}
        width={total}
        height={height + 22}
        className="absolute inset-0 overflow-visible"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(initialHover ?? null)}
      >
        {[0, 1, 2, 3].map((tick) => {
          const y = Math.round(height - ((tick * step) / max) * height);
          return (
            <rect key={tick} x={LEFT} y={tick === 0 ? y : y} width={width} height={1} className={tick === 0 ? "fill-input" : "fill-divider"} />
          );
        })}
        {area ? <path d={area} className="fill-lake/8" /> : null}
        {placed.map((mark) => (
          <line
            key={mark.date}
            data-slot="event-line"
            x1={mark.x + 0.5}
            x2={mark.x + 0.5}
            y1={0}
            y2={height}
            strokeWidth={1}
            strokeDasharray="3 3"
            className="stroke-disabled"
          />
        ))}
        {second ? <path d={path(second)} fill="none" strokeWidth={1.5} className="stroke-disabled" /> : null}
        <path d={path(main)} fill="none" strokeWidth={2} className="stroke-lake" />
        {at != null ? (
          <g data-slot="reading-line">
            <rect x={main[at][0]} y={0} width={1} height={height} className="fill-ink" />
            {second ? <circle cx={second[at][0]} cy={second[at][1]} r={4.5} strokeWidth={2} className="fill-disabled stroke-surface" /> : null}
            <circle cx={main[at][0]} cy={main[at][1]} r={4.5} strokeWidth={2} className="fill-lake stroke-surface" />
          </g>
        ) : null}
      </svg>
      {[0, 1, 2, 3].map((tick) => (
        <span
          key={tick}
          aria-hidden="true"
          className="absolute left-0 type-caption text-muted-foreground tabular-nums"
          style={{ top: Math.round(height - ((tick * step) / max) * height) - 7 }}
        >
          {tickLabel(tick * step, unit)}
        </span>
      ))}
      {placed.map((mark) => {
        // The note sits to the left of its line, or to the right near the axis.
        const before = mark.x - 196 >= LEFT;
        return (
          <div
            key={mark.date}
            data-slot="event-note"
            className={cn("absolute flex w-[188px] flex-col", before ? "items-end text-right" : "items-start")}
            style={{ left: before ? mark.x - 196 : mark.x + 8, top: 4 }}
          >
            <span className="type-caption-medium text-foreground">{mark.title}</span>
            <span className="type-caption text-muted-foreground">{mark.detail}</span>
          </div>
        );
      })}
      {series.length ? (
        <>
          <span aria-hidden="true" className="absolute type-caption text-muted-foreground" style={{ left: LEFT, top: height + 6 }}>
            {dayLabel(series[0].date)}
          </span>
          <span
            aria-hidden="true"
            className="absolute -translate-x-1/2 type-caption text-muted-foreground"
            style={{ left: main[middle][0], top: height + 6 }}
          >
            {dayLabel(series[middle].date)}
          </span>
          <span aria-hidden="true" className="absolute right-0 type-caption text-muted-foreground" style={{ top: height + 6, right: total - LEFT - width }}>
            {dayLabel(series[series.length - 1].date)}
          </span>
        </>
      ) : null}
      {at != null ? (
        <div
          role="tooltip"
          data-slot="chart-tooltip"
          className="pointer-events-none absolute flex w-[196px] flex-col gap-1 rounded-[10px] border border-border bg-surface px-2.5 py-2 shadow-(--shadow-popover)"
          style={{ left: tipLeft, top: Math.round(main[at][1] + 8) }}
        >
          <p className="type-caption-medium text-foreground">{readingDay(series[at].date)}</p>
          <p className="flex items-center gap-1.5">
            <span aria-hidden="true" className="h-0.5 w-2 rounded-[1px] bg-lake" />
            <span className="min-w-0 flex-1 truncate type-caption text-ink-secondary">{name}</span>
            <span className="type-caption-medium text-foreground tabular-nums">{tickLabel(series[at].value, unit)}</span>
          </p>
          {other && other[at] != null ? (
            <p className="flex items-center gap-1.5">
              <span aria-hidden="true" className="h-0.5 w-2 rounded-[1px] bg-disabled" />
              <span className="min-w-0 flex-1 truncate type-caption text-ink-secondary">{comparisonName}</span>
              <span className="type-caption-medium text-foreground tabular-nums">{tickLabel(other[at]!, unit)}</span>
            </p>
          ) : null}
          <span aria-hidden="true" className="h-px bg-divider" />
          <p className="type-caption text-muted-foreground tabular-nums">
            {new Intl.NumberFormat("en").format(series[at].count)} records that day
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The days since a story's move began: the trailing run of days that sit on
 * the story's side of its baseline by at least half the change.
 */
export function moveStart(values: number[], before: number, change: number) {
  let start = values.length - 1;
  while (start > 0) {
    const value = values[start - 1];
    const moved = change > 0 ? value - before >= change / 2 : before - value >= -change / 2;
    if (!moved) break;
    start -= 1;
  }
  return Math.max(0, start);
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/**
 * SPEC News "Scrubbable chart": one bar per day, a selected range with two
 * handles and a summary of the range against the same number of days before.
 */
export function ScrubChart({
  series,
  unit,
  initial,
  height = 84,
}: {
  series: SeriesPoint[];
  unit: string | null;
  initial: [number, number];
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [range, setRange] = useState<[number, number]>(initial);
  const drag = useRef<0 | 1 | null>(null);
  const count = series.length;
  const slot = width / Math.max(count, 1);
  const max = Math.max(...series.map((point) => point.value), 1e-9) * 1.07;
  const [start, end] = range;
  const left = start * slot - 2;
  const span = (end - start + 1) * slot;
  const indexAt = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return 0;
    return Math.max(0, Math.min(count - 1, Math.floor((clientX - box.left) / slot)));
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current == null) return;
    const index = indexAt(event.clientX);
    setRange(([low, high]) =>
      drag.current === 0 ? [Math.min(index, high), high] : [low, Math.max(index, low)],
    );
  };
  const inside = series.slice(start, end + 1).map((point) => point.value);
  const length = end - start + 1;
  const prior = series.slice(Math.max(0, start - length), start).map((point) => point.value);
  const ratio = prior.length && mean(prior) ? mean(inside) / mean(prior) : null;
  const handle = (side: 0 | 1, x: number) => (
    <span
      role="slider"
      tabIndex={0}
      aria-label={side === 0 ? "Start of the selected days" : "End of the selected days"}
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={side === 0 ? start : end}
      aria-valuetext={dayLabel(series[side === 0 ? start : end].date)}
      onPointerDown={(event) => {
        drag.current = side;
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onKeyDown={(event) => {
        const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        if (!delta) return;
        event.preventDefault();
        setRange(([low, high]) =>
          side === 0
            ? [Math.max(0, Math.min(high, low + delta)), high]
            : [low, Math.min(count - 1, Math.max(low, high + delta))],
        );
      }}
      className="absolute w-[7px] cursor-ew-resize rounded-[3px] border-[1.5px] border-lake bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      style={{ left: x, top: height / 2 - 11, height: 22 }}
    />
  );
  if (!count) return null;
  return (
    <div data-slot="scrub-chart" className="w-full">
      <div
        ref={ref}
        className="relative w-full touch-none select-none"
        style={{ height: height + 40 }}
        onPointerMove={move}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
      >
        <svg aria-hidden="true" width={width} height={height + 1} className="absolute inset-x-0 top-0 overflow-visible">
          {series.map((point, index) => {
            const h = (point.value / max) * height;
            return (
              <rect
                key={point.date}
                x={index * slot}
                y={height - h}
                width={Math.max(1, slot - 3)}
                height={h}
                rx={2}
                className={index >= start && index <= end ? "fill-lake" : "fill-chart-7"}
              />
            );
          })}
          <rect x={0} y={height} width={width} height={1} className="fill-input" />
          <rect x={left + 0.5} y={-2.5} width={span - 1} height={height + 5} rx={4} strokeWidth={1} className="fill-lake/6 stroke-lake" />
        </svg>
        {handle(0, left - 3)}
        {handle(1, left + span - 4)}
        <span aria-hidden="true" className="absolute left-0 type-caption text-muted-foreground" style={{ top: height + 6 }}>
          {dayLabel(series[0].date)}
        </span>
        {start > 0 ? (
          <span aria-hidden="true" className="absolute type-caption-medium text-lake" style={{ left, top: height + 6 }}>
            {dayLabel(series[start].date)}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={cn("absolute right-0 type-caption", end === count - 1 ? "type-caption-medium text-lake" : "text-muted-foreground")}
          style={{ top: height + 6 }}
        >
          {dayLabel(series[count - 1].date)}
        </span>
        <p className="absolute left-0 flex items-center gap-1.5" style={{ top: height + 24 }} aria-live="polite">
          <span className="type-caption-medium text-foreground">
            {start === end ? dayLabel(series[start].date) : `${calendarDay(series[start].date).getDate()}–${dayLabel(series[end].date)}`}
          </span>
          <span className="type-caption text-muted-foreground tabular-nums">
            Average {tickLabel(mean(inside), unit)}
            {ratio != null ? `, ${ratio.toFixed(1)}× the ${prior.length} days before` : ""}. Drag the handles to compare other days.
          </span>
        </p>
      </div>
    </div>
  );
}
