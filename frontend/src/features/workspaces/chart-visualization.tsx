/**
 * The chart for a tabular result (Workspaces query results and notebook table
 * outputs), frame 02h: settings on the left (chart type, X axis, Y axis with
 * its aggregate, group by, sort, stack bars, value labels), the chart with its
 * title and legend on the right. The data is the result already on screen,
 * never a second query.
 */
import { useColumnFormats, withFormat } from "./column-format";
import { memo, useEffect, useMemo, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import {
  CalendarDays,
  ChartArea,
  ChartBar,
  ChartColumn,
  ChartLine,
  ChartPie,
  ChartScatter,
  Plus,
  SlidersHorizontal,
  X,
} from "./icons";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@/lib/utils";
import { useTheme } from "@/context/theme-provider";
import { readToken } from "@/lib/read-token";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { columnKind, type ColumnKind } from "./result-format";
import type { QueryResponse } from "./types";

const CHART_TYPES = [
  { value: "column", label: "Column chart", icon: ChartColumn },
  { value: "bar", label: "Bar chart", icon: ChartBar },
  { value: "line", label: "Line chart", icon: ChartLine },
  { value: "area", label: "Area chart", icon: ChartArea },
  { value: "scatter", label: "Scatter chart", icon: ChartScatter },
  { value: "pie", label: "Pie chart", icon: ChartPie },
] as const;
const AGGREGATES = [
  { value: "sum", label: "Sum" },
  { value: "average", label: "Average" },
  { value: "count", label: "Count" },
  { value: "min", label: "Min" },
  { value: "max", label: "Max" },
  { value: "median", label: "Median" },
  { value: "none", label: "None" },
] as const;
const NONE = "__none__";
/** Series beyond this many group values are left out, so colours stay distinct. */
const MAX_GROUPS = 8;

type ChartType = (typeof CHART_TYPES)[number]["value"];
type Aggregate = (typeof AGGREGATES)[number]["value"];
type SortBy = "x" | "y";
type Metric = { column: string; aggregate: Aggregate };

/** Data key of a series; the same column twice (Sum and Average) gets the aggregate in its key. */
function metricKey(metric: Metric, metrics: Metric[]): string {
  if (metric.aggregate === "count") return "__count";
  return metrics.filter((item) => item.column === metric.column).length > 1 ? `${metric.column}·${metric.aggregate}` : metric.column;
}

function metricLabel(metric: Metric, metrics: Metric[]): string {
  if (metric.aggregate === "count") return "Count";
  if (metrics.filter((item) => item.column === metric.column).length < 2) return metric.column;
  const label = AGGREGATES.find((option) => option.value === metric.aggregate)?.label ?? metric.aggregate;
  return `${label} of ${metric.column}`;
}

/**
 * The series "Add series" appends: the next number column not charted yet, or,
 * once every one is, an unused aggregate of the first one (Average next to Sum).
 */
function nextMetric(numeric: string[], current: Metric[]): Metric | null {
  const aggregate = current[0]?.aggregate && current[0].aggregate !== "count" ? current[0].aggregate : "sum";
  const unused = numeric.find((column) => !current.some((series) => series.column === column));
  if (unused) return { column: unused, aggregate };
  for (const column of numeric) {
    for (const option of ["sum", "average", "min", "max", "median"] as const) {
      if (!current.some((series) => series.column === column && series.aggregate === option)) return { column, aggregate: option };
    }
  }
  return null;
}
type Grain = "Day" | "Week" | "Month" | null;
type Series = { key: string; label: string; color: string };
type Datum = Record<string, string | number>;

function seriesPalette() {
  return Array.from({ length: 9 }, (_, index) => readToken(`--chart-${index + 1}`, "currentColor"));
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const normalized = value.replace(/,/g, "").trim();
    if (!normalized) return null;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function labelOf(value: unknown) {
  if (value === null || value === undefined || value === "") return "Unknown";
  return String(value);
}

function summarize(values: number[], aggregate: Aggregate) {
  if (aggregate === "count") return values.length;
  if (values.length === 0) return 0;
  switch (aggregate) {
    case "min":
      return Math.min(...values);
    case "max":
      return Math.max(...values);
    case "average":
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    case "median": {
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
    }
    default:
      return values.reduce((sum, value) => sum + value, 0);
  }
}

/** 402400 → "402.4k", 4812330 → "4.8M": the frame's compact figures. */
function compact(value: number, digits = 1) {
  const abs = Math.abs(value);
  const scaled = (n: number, unit: string) => `${Number((value / n).toFixed(digits))}${unit}`;
  if (abs >= 1e9) return scaled(1e9, "B");
  if (abs >= 1e6) return scaled(1e6, "M");
  if (abs >= 1e3) return scaled(1e3, "k");
  return String(Number(value.toFixed(2)));
}

const STEPS = [1, 2, 2.5, 5];

/**
 * Value-axis ticks chosen here rather than by Recharts (02h: a 421k peak reads
 * 0, 100k … 400k): the largest 1-2-2.5-5 step within a quarter of the peak, at
 * most five steps, and half a step of room above the peak. Null when the data
 * has no positive peak or goes below zero; Recharts then picks the ticks.
 */
export function valueAxis(values: number[]): { ticks: number[]; domain: [number, number] } | null {
  const finite = values.filter(Number.isFinite);
  if (!finite.length || finite.some((value) => value < 0)) return null;
  const peak = Math.max(...finite);
  if (!(peak > 0)) return null;
  const candidates: number[] = [];
  const base = 10 ** Math.floor(Math.log10(peak / 4)) / 10;
  for (let scale = base; candidates.length < 12; scale *= 10)
    for (const step of STEPS) candidates.push(step * scale);
  let step = candidates.filter((candidate) => candidate <= peak / 4).pop() ?? candidates[0];
  for (const candidate of candidates) {
    if (candidate < step) continue;
    step = candidate;
    if (Math.floor(peak / step) <= 5) break;
  }
  const count = Math.floor(peak / step);
  const ticks = Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
  const half = step / 2;
  const top = Number((Math.ceil(peak / half) * half).toPrecision(12));
  return { ticks, domain: [0, Math.max(top, ticks[ticks.length - 1])] };
}

function parseDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
}

/** The step between a date column's distinct values: weekly data reads "Week". */
function dateGrain(values: string[]): Grain {
  const days = [...new Set(values)]
    .map((value) => parseDate(value)?.getTime())
    .filter((time): time is number => time !== undefined)
    .sort((a, b) => a - b);
  if (days.length < 2) return null;
  let step = Infinity;
  for (let index = 1; index < days.length; index++) step = Math.min(step, days[index] - days[index - 1]);
  const stepDays = Math.round(step / 86_400_000);
  if (stepDays >= 28) return "Month";
  if (stepDays === 7) return "Week";
  return "Day";
}

const MONTH = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const MONTH_LONG = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function tickLabel(value: string, grain: Grain) {
  const date = grain ? parseDate(value) : null;
  if (!date) return value.length > 18 ? `${value.slice(0, 18)}…` : value;
  if (grain === "Month") return `${MONTH.format(date)} ${date.getUTCFullYear()}`;
  return `${MONTH.format(date)} ${date.getUTCDate()}`;
}

function tooltipTitle(value: string, grain: Grain) {
  const date = grain ? parseDate(value) : null;
  if (!date) return value;
  if (grain === "Month") return MONTH_LONG.format(date);
  const day = `${MONTH.format(date)} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
  return grain === "Week" ? `Week of ${day}` : day;
}

/** REGION_NAME → "region", ORDER_WEEK → "order week". */
function humanize(column: string) {
  return column
    .toLowerCase()
    .replace(/_(name|id|key)$/, "")
    .replace(/_/g, " ");
}

const GRAIN_ADJECTIVE: Record<Exclude<Grain, null>, string> = { Day: "Daily", Week: "Weekly", Month: "Monthly" };

function chartTitle(y: string, by: string, grain: Grain) {
  const measure = y ? humanize(y) : "count";
  const title = grain ? `${GRAIN_ADJECTIVE[grain]} ${measure}` : measure;
  return `${title.charAt(0).toUpperCase()}${title.slice(1)}${by ? ` by ${humanize(by)}` : ""}`;
}

export const ChartVisualization = memo(function ChartVisualization({
  queryResult,
  sourceResult,
  builderInitiallyCollapsed,
  plotHeight,
  fileId,
}: {
  /** The SQL file the rows came from: a Y column's money or percent format (02h). */
  fileId?: string | null;
  /** The tallest the plot grows, axis labels included (02h: 352 in the results panel). */
  plotHeight?: number;
  /** The rows to chart: the result after any filters. */
  queryResult: QueryResponse | null;
  /** The whole returned result, for "2 of 6 values" when filters narrow the groups. */
  sourceResult?: QueryResponse | null;
  /** Narrow hosts start with the chart alone and a settings button to open the panel. */
  builderInitiallyCollapsed?: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const { formats } = useColumnFormats(fileId ?? null);
  // Tokens resolve to other values when the theme flips. Declared with the
  // other hooks, above the empty-result return, so the hook order never changes.
  const theme = useMemo(
    () => ({
      muted: readToken("--muted-foreground", "#71717A"),
      secondary: readToken("--text-secondary", "#52525B"),
      subtle: readToken("--border-subtle", "#F0F0F2"),
      strong: readToken("--border-strong", "#D4D4D8"),
      band: readToken("--muted", "#F4F4F5"),
      surface: readToken("--bg-surface", "#FFFFFF"),
      palette: seriesPalette(),
    }),
    [resolvedTheme],
  );
  const collapsible = builderInitiallyCollapsed !== undefined;
  const [settingsOpen, setSettingsOpen] = useState(!builderInitiallyCollapsed);
  const [chartType, setChartType] = useState<ChartType>("column");
  const [xCol, setXCol] = useState("");
  const [ySeries, setYSeries] = useState<Array<{ column: string; aggregate: Aggregate }>>([]);
  const [groupBy, setGroupBy] = useState("");
  const [sortBy, setSortBy] = useState<SortBy>("x");
  const [ascending, setAscending] = useState(true);
  const [stacked, setStacked] = useState(false);
  const [plotWidth, setPlotWidth] = useState(0);
  const [valueLabels, setValueLabels] = useState(false);

  const columns = useMemo(() => queryResult?.columns ?? [], [queryResult]);
  const kinds = useMemo<ColumnKind[]>(
    () => columns.map((_, index) => columnKind(queryResult?.rows ?? [], index, queryResult?.column_types?.[index])),
    [columns, queryResult],
  );
  const kindOf = (column: string) => kinds[columns.indexOf(column)] ?? "text";
  const numeric = useMemo(() => columns.filter((_, index) => kinds[index] === "number"), [columns, kinds]);

  // A new result picks the frame's defaults: dates on X, the first number
  // summed on Y, and a text column as the groups.
  const shape = columns.join("\u0000");
  useEffect(() => {
    if (!columns.length) return;
    const dates = columns.filter((_, index) => kinds[index] === "date");
    const texts = columns.filter((_, index) => kinds[index] === "text");
    const numbers = columns.filter((_, index) => kinds[index] === "number");
    const x = dates[0] ?? texts[0] ?? columns.find((column) => !numbers.includes(column)) ?? columns[0];
    const group = dates.length && texts.length ? texts[0] : "";
    setXCol(x);
    setYSeries(numbers.length ? [{ column: numbers[0], aggregate: "sum" }] : [{ column: "", aggregate: "count" }]);
    setGroupBy(group);
    setChartType(dates.length && !group ? "line" : numbers.length || x ? "column" : "pie");
    setSortBy(dates.length ? "x" : "y");
    setAscending(Boolean(dates.length));
    setStacked(false);
    setValueLabels(false);
  }, [shape]);

  const grain = useMemo<Grain>(() => {
    const index = columns.indexOf(xCol);
    if (index < 0 || kinds[index] !== "date") return null;
    return dateGrain((queryResult?.rows ?? []).map((row) => String(row[index] ?? "")));
  }, [columns, kinds, queryResult, xCol]);

  const groupTotal = useMemo(() => {
    const source = sourceResult ?? queryResult;
    const index = source?.columns.indexOf(groupBy) ?? -1;
    if (!source || index < 0) return 0;
    return new Set(source.rows.map((row) => labelOf(row[index]))).size;
  }, [groupBy, queryResult, sourceResult]);

  const model = useMemo(() => {
    const empty = (reason: string) => ({ data: [] as Datum[], series: [] as Series[], reason });
    if (!queryResult || !xCol) return empty("Pick an X axis to draw the chart.");
    const xi = columns.indexOf(xCol);
    const rows = queryResult.rows;
    const metrics = ySeries.filter((series) => series.aggregate === "count" || numeric.includes(series.column));
    if (metrics.length === 0) return empty("This result has no number columns to chart.");
    const raw = metrics.every((series) => series.aggregate === "none") && !groupBy && chartType !== "pie";

    let data: Datum[];
    let series: Series[];
    if (groupBy) {
      // One series per group value, and per measure when there are several:
      // "North America" alone, "North America · REVENUE" next to "North America · ORDERS".
      const gi = columns.indexOf(groupBy);
      const groups = [...new Set(rows.map((row) => labelOf(row[gi])))].slice(0, MAX_GROUPS);
      const several = metrics.length > 1;
      const keyOf = (group: string, index: number) => (several ? `${group}·${index}` : group);
      const buckets = new Map<string, Map<string, number[]>>();
      for (const row of rows) {
        const group = labelOf(row[gi]);
        if (!groups.includes(group)) continue;
        const x = labelOf(row[xi]);
        const bucket = buckets.get(x) ?? new Map<string, number[]>();
        metrics.forEach((metric, index) => {
          const yi = columns.indexOf(metric.column);
          const value = metric.aggregate === "count" ? 1 : yi >= 0 ? toNumber(row[yi]) : null;
          if (value === null) return;
          const key = keyOf(group, index);
          bucket.set(key, [...(bucket.get(key) ?? []), value]);
        });
        buckets.set(x, bucket);
      }
      data = [...buckets].map(([x, bucket]) => {
        const datum: Datum = { __x: x };
        for (const group of groups) {
          metrics.forEach((metric, index) => {
            datum[keyOf(group, index)] = summarize(bucket.get(keyOf(group, index)) ?? [], metric.aggregate === "none" ? "sum" : metric.aggregate);
          });
        }
        return datum;
      });
      series = groups.flatMap((group, groupIndex) =>
        metrics.map((metric, index) => ({
          key: keyOf(group, index),
          label: several ? `${group} · ${metricLabel(metric, metrics)}` : group,
          color: theme.palette[(groupIndex * metrics.length + index) % theme.palette.length],
        })),
      );
    } else if (raw) {
      data = rows.map((row) => {
        const datum: Datum = { __x: labelOf(row[xi]) };
        for (const metric of metrics) datum[metricKey(metric, metrics)] = toNumber(row[columns.indexOf(metric.column)]) ?? 0;
        return datum;
      });
      series = metrics.map((metric, index) => ({ key: metricKey(metric, metrics), label: metricLabel(metric, metrics), color: theme.palette[index % theme.palette.length] }));
    } else {
      const keys = metrics.map((metric) => metricKey(metric, metrics));
      const buckets = new Map<string, number[][]>();
      for (const row of rows) {
        const x = labelOf(row[xi]);
        const bucket = buckets.get(x) ?? metrics.map(() => []);
        metrics.forEach((metric, index) => {
          const value = metric.aggregate === "count" ? 1 : toNumber(row[columns.indexOf(metric.column)]);
          if (value !== null) bucket[index].push(value);
        });
        buckets.set(x, bucket);
      }
      data = [...buckets].map(([x, bucket]) => {
        const datum: Datum = { __x: x };
        metrics.forEach((metric, index) => {
          datum[keys[index]] = summarize(bucket[index], metric.aggregate === "none" ? "sum" : metric.aggregate);
        });
        return datum;
      });
      series = metrics.map((metric, index) => ({
        key: keys[index],
        label: metricLabel(metric, metrics),
        color: theme.palette[index % theme.palette.length],
      }));
    }

    const total = (datum: Datum) => series.reduce((sum, item) => sum + (Number(datum[item.key]) || 0), 0);
    const direction = ascending ? 1 : -1;
    data = [...data].sort((left, right) => {
      if (sortBy === "y") return (total(left) - total(right)) * direction;
      const a = toNumber(left.__x);
      const b = toNumber(right.__x);
      const order = a !== null && b !== null && kindOf(xCol) === "number" ? a - b : String(left.__x).localeCompare(String(right.__x));
      return order * direction;
    });
    return { data, series, reason: "" };
  }, [ascending, chartType, columns, groupBy, kinds, numeric, queryResult, sortBy, theme, xCol, ySeries]);

  if (!queryResult?.columns.length || !queryResult.rows.length) {
    return (
      <div className="flex h-full items-center justify-center p-4 type-body text-muted-foreground">
        Run a query with results to see them as a chart.
      </div>
    );
  }

  const firstY = ySeries[0];
  // The first Y column's format (set from its ⋯ menu) dresses ticks, labels and the tooltip: "$100k".
  const valueFormat = firstY && firstY.aggregate !== "count" ? formats[firstY.column] : undefined;
  const shown = (value: number, digits = 1) => withFormat(compact(value, digits), valueFormat);
  const yName = firstY?.aggregate === "count" ? "" : (firstY?.column ?? "");
  const aggregateLabel = AGGREGATES.find((option) => option.value === firstY?.aggregate)?.label ?? "Sum";
  const title = chartTitle(yName, groupBy || (grain ? "" : xCol), grain);
  const subtitle = [
    firstY?.aggregate === "count" ? "Count of rows" : firstY?.aggregate === "none" ? yName : `${aggregateLabel} of ${yName}`,
    `by ${xCol}`,
  ].join(" ") + (groupBy ? `, grouped by ${groupBy}` : "");
  const xTitle = grain ?? xCol;
  const xTick = (value: unknown) => tickLabel(String(value), grain);
  const hasData = model.data.length > 0 && model.series.length > 0;
  const axisTick = { fontSize: 12, fill: theme.muted };
  const added = nextMetric(numeric, ySeries);
  const canAddSeries = chartType !== "pie" && added !== null;
  const groupChoices = columns.filter((column, index) => column !== xCol && kinds[index] !== "number");

  const peaks = model.data.map((row) =>
    stacked && chartType !== "line" && chartType !== "scatter"
      ? model.series.reduce((sum, series) => sum + (Number(row[series.key]) || 0), 0)
      : Math.max(...model.series.map((series) => Number(row[series.key]) || 0)),
  );
  const scale = valueAxis(peaks);
  const valueTicks = scale ? { ticks: scale.ticks, domain: scale.domain, interval: 0 as const } : {};
  // Room above the plot only when the top tick sits on its edge (02h: 400k under a 450k top).
  const margin = { top: scale && scale.domain[1] > scale.ticks[scale.ticks.length - 1] ? 0 : 8, right: 4, bottom: 0, left: 0 };
  // The tooltip stands half a column group plus 6 px clear of the hovered group (02h).
  const slot = model.data.length ? (plotWidth - 44 - margin.right) / model.data.length : 0;
  const tooltip = (
    <Tooltip
      // Pinned near the plot's top beside the hovered group (02h), not under the pointer.
      position={chartType === "bar" || chartType === "pie" ? undefined : { y: 12 }}
      offset={chartType === "column" && slot > 0 ? Math.round(slot / 2 + 6) : 10}
      cursor={chartType === "line" || chartType === "area" || chartType === "scatter" ? { stroke: theme.strong } : <HoverBand fill={theme.band} />}
      content={({ active, label, payload }) =>
        active && payload?.length ? (
          <div className="flex w-[176px] flex-col gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-2 shadow-md">
            <p className="type-caption text-muted-foreground">{tooltipTitle(String(label ?? payload[0]?.payload?.__x ?? ""), grain)}</p>
            {payload.map((item) => (
              <p key={String(item.dataKey)} className="flex h-4 items-center gap-1.5 type-caption">
                <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: item.color ?? item.payload?.fill }} />
                <span className="min-w-0 flex-1 truncate text-ink-secondary">{item.name}</span>
                <span className="text-foreground tabular-nums">{shown(Number(item.value ?? 0))}</span>
              </p>
            ))}
          </div>
        ) : null
      }
    />
  );
  const grid = <CartesianGrid stroke={theme.subtle} vertical={false} />;
  const xAxis = (
    <XAxis
      dataKey="__x"
      tick={axisTick}
      tickFormatter={xTick}
      axisLine={{ stroke: theme.strong }}
      tickLine={false}
      tickMargin={6}
      height={22}
      interval="preserveStartEnd"
      minTickGap={24}
    />
  );
  const yAxis = (
    <YAxis tick={axisTick} tickFormatter={(value) => shown(Number(value), 0)} axisLine={false} tickLine={false} width={44} {...valueTicks} />
  );
  const labels = (key: string) =>
    valueLabels ? <LabelList dataKey={key} position="top" formatter={(value: unknown) => shown(Number(value ?? 0))} style={{ fontSize: 11, fill: theme.secondary }} /> : null;

  let chart: ReactElement;
  if (chartType === "pie") {
    const series = model.series[0];
    chart = (
      <PieChart>
        {tooltip}
        <Pie data={model.data} dataKey={series?.key ?? ""} nameKey="__x" innerRadius="48%" outerRadius="74%" paddingAngle={1} stroke={theme.surface} strokeWidth={2}>
          {model.data.map((_, index) => (
            <Cell key={index} fill={theme.palette[index % theme.palette.length]} />
          ))}
        </Pie>
      </PieChart>
    );
  } else if (chartType === "line") {
    chart = (
      <LineChart data={model.data} margin={margin}>
        {grid}
        {xAxis}
        {yAxis}
        {tooltip}
        {model.series.map((series) => (
          <Line key={series.key} type="monotone" dataKey={series.key} name={series.label} stroke={series.color} strokeWidth={2} dot={false} activeDot={{ r: 4, stroke: theme.surface, strokeWidth: 2 }}>
            {labels(series.key)}
          </Line>
        ))}
      </LineChart>
    );
  } else if (chartType === "area") {
    chart = (
      <AreaChart data={model.data} margin={margin}>
        {grid}
        {xAxis}
        {yAxis}
        {tooltip}
        {model.series.map((series) => (
          <Area key={series.key} type="monotone" dataKey={series.key} name={series.label} stackId={stacked ? "stack" : undefined} stroke={series.color} strokeWidth={2} fill={series.color} fillOpacity={0.16}>
            {labels(series.key)}
          </Area>
        ))}
      </AreaChart>
    );
  } else if (chartType === "scatter") {
    chart = (
      <ScatterChart margin={margin}>
        {grid}
        <XAxis dataKey="__x" type="category" allowDuplicatedCategory={false} tick={axisTick} tickFormatter={xTick} axisLine={{ stroke: theme.strong }} tickLine={false} tickMargin={6} minTickGap={24} />
        {yAxis}
        {tooltip}
        {model.series.map((series) => (
          <Scatter key={series.key} data={model.data} dataKey={series.key} name={series.label} fill={series.color} />
        ))}
      </ScatterChart>
    );
  } else {
    const horizontal = chartType === "bar";
    chart = (
      <BarChart
        data={model.data}
        layout={horizontal ? "vertical" : "horizontal"}
        barGap={2}
        barCategoryGap="22%"
        margin={margin}
      >
        <CartesianGrid stroke={theme.subtle} vertical={horizontal} horizontal={!horizontal} />
        {horizontal ? (
          <>
            <XAxis type="number" tick={axisTick} tickFormatter={(value) => shown(Number(value), 0)} axisLine={false} tickLine={false} {...valueTicks} />
            <YAxis type="category" dataKey="__x" tick={axisTick} tickFormatter={xTick} axisLine={{ stroke: theme.strong }} tickLine={false} width={96} />
          </>
        ) : (
          <>
            {xAxis}
            {yAxis}
          </>
        )}
        {tooltip}
        {model.series.map((series) => (
          <Bar
            key={series.key}
            dataKey={series.key}
            name={series.label}
            fill={series.color}
            stackId={stacked ? "stack" : undefined}
            // 14 px is the frame's grouped bar (two series side by side). A lone
            // series takes the stacked width so few categories do not read as needles.
            maxBarSize={stacked || model.series.length === 1 ? 30 : 14}
            radius={horizontal ? [0, 3, 3, 0] : [3, 3, 0, 0]}
          >
            {labels(series.key)}
          </Bar>
        ))}
      </BarChart>
    );
  }

  return (
    <div className="flex h-full min-h-0">
      {settingsOpen ? (
        <ScrollArea className="h-full w-[248px] shrink-0 border-r border-border">
          <div className="flex flex-col gap-3.5 p-3">
            <Group label="Chart type">
              <div role="radiogroup" aria-label="Chart type" className="flex h-7 gap-0.5 rounded-lg bg-muted p-0.5">
                {CHART_TYPES.map((option) => {
                  const on = option.value === chartType;
                  const Icon = option.icon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      aria-label={option.label}
                      title={option.label}
                      onClick={() => setChartType(option.value)}
                      className={cn(
                        "flex h-6 flex-1 items-center justify-center rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        on ? "border-border bg-surface text-lake" : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Icon className="size-3.5" />
                    </button>
                  );
                })}
              </div>
            </Group>
            <hr className="border-divider" />
            <Group label="X axis" right={grain ?? undefined}>
              <ColumnSelect label="X axis" value={xCol} columns={columns} kindOf={kindOf} onChange={setXCol} />
            </Group>
            <Group label="Y axis">
              {ySeries.map((series, index) => (
                <div key={index} className="flex items-center gap-1.5">
                  {series.aggregate === "count" ? (
                    <span className="flex h-7 min-w-0 flex-1 items-center rounded-md border border-input bg-surface px-2 type-body text-muted-foreground">
                      Rows
                    </span>
                  ) : (
                    <ColumnSelect
                      inRow
                      label={`Y axis ${index + 1}`}
                      value={series.column}
                      columns={numeric}
                      kindOf={kindOf}
                      onChange={(column) => setYSeries((current) => current.map((item, i) => (i === index ? { ...item, column } : item)))}
                    />
                  )}
                  <Select
                    value={series.aggregate}
                    onValueChange={(aggregate) =>
                      setYSeries((current) =>
                        current.map((item, i) => (i === index ? { column: item.column || numeric[0] || "", aggregate: aggregate as Aggregate } : item)),
                      )
                    }
                  >
                    <SelectTrigger aria-label={`Aggregate for Y axis ${index + 1}`} className="w-[72px] shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {AGGREGATES.map((option) => (
                        <SelectItem key={option.value} value={option.value} disabled={option.value !== "count" && numeric.length === 0}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {ySeries.length > 1 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${series.column || "series"}`}
                      onClick={() => setYSeries((current) => current.filter((_, i) => i !== index))}
                    >
                      <X />
                    </Button>
                  ) : null}
                </div>
              ))}
              {canAddSeries ? (
                <button
                  type="button"
                  className="flex h-5 w-fit items-center gap-1 rounded-xs type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    if (added) setYSeries((current) => [...current, added]);
                  }}
                >
                  <Plus className="size-3" />
                  Add series
                </button>
              ) : null}
            </Group>
            <Group
              label="Group by"
              right={groupBy ? `${Math.min(model.series.length, groupTotal)} of ${groupTotal} values` : undefined}
            >
              <Select value={groupBy || NONE} onValueChange={(value) => setGroupBy(value === NONE ? "" : value)}>
                <SelectTrigger aria-label="Group by" className="w-full pl-2">
                  <ColumnValue column={groupBy} kind={groupBy ? kindOf(groupBy) : null} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>None</SelectItem>
                  {groupChoices.map((column) => (
                    <SelectItem key={column} value={column}>
                      <span className="type-mono">{column}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Group>
            <Group label="Sort">
              <div className="flex gap-1.5">
                <Select value={sortBy} onValueChange={(value) => setSortBy(value as SortBy)}>
                  <SelectTrigger aria-label="Sort by" className="min-w-0 flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="x">X axis</SelectItem>
                    <SelectItem value="y">Y value</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={ascending ? "asc" : "desc"} onValueChange={(value) => setAscending(value === "asc")}>
                  <SelectTrigger aria-label="Sort direction" className="w-[100px] shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="asc">Ascending</SelectItem>
                    <SelectItem value="desc">Descending</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </Group>
            <hr className="border-divider" />
            <Toggle label="Stack bars" checked={stacked} onChange={setStacked} disabled={!["column", "bar", "area"].includes(chartType) || model.series.length < 2} />
            <Toggle label="Value labels" checked={valueLabels} onChange={setValueLabels} disabled={chartType === "pie" || chartType === "scatter"} />
          </div>
        </ScrollArea>
      ) : null}
      <div data-chart-export className="flex min-w-0 flex-1 flex-col gap-2.5 pt-3.5 pr-[18px] pb-3 pl-3.5">
        <div className="flex items-start gap-3">
          {collapsible ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={settingsOpen ? "Hide chart settings" : "Chart settings"}
              aria-pressed={settingsOpen}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <SlidersHorizontal />
            </Button>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="truncate type-body-medium text-foreground">{title}</p>
            <p className="truncate type-caption text-muted-foreground">{subtitle}</p>
          </div>
          {model.series.length > 1 || groupBy ? (
            <div className="flex max-w-[50%] shrink-0 flex-col items-start gap-1">
              {groupBy ? <p className="type-caption text-muted-foreground">{groupBy}</p> : null}
              <ul className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {model.series.map((series) => (
                  <li key={series.key} className="flex h-4 items-center gap-1.5 type-caption text-ink-secondary">
                    <span aria-hidden className="size-2 rounded-[2px]" style={{ background: series.color }} />
                    <span className="max-w-[140px] truncate">{series.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        <div className="min-h-0 flex-1" style={plotHeight ? { maxHeight: plotHeight } : undefined}>
          {hasData ? (
            <ResponsiveContainer width="100%" height="100%" onResize={(width) => setPlotWidth(width)}>
              {chart as ReactElement}
            </ResponsiveContainer>
          ) : (
            <p className="flex h-full items-center justify-center type-body text-muted-foreground">{model.reason}</p>
          )}
        </div>
        {hasData && chartType !== "pie" ? <p className="text-center type-caption text-ink-secondary">{xTitle}</p> : null}
      </div>
    </div>
  );
});

/** The rounded band behind the hovered column group. */
function HoverBand({ x = 0, y = 0, width = 0, height = 0, fill }: { x?: number; y?: number; width?: number; height?: number; fill: string }) {
  return <rect x={x + 3} y={y} width={Math.max(0, width - 6)} height={height} rx={4} fill={fill} />;
}

function Group({ label, right, children }: { label: string; right?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex h-4 items-center type-caption text-ink-secondary">
        <span className="flex-1">{label}</span>
        {right ? <span className="text-muted-foreground tabular-nums">{right}</span> : null}
      </p>
      {children}
    </div>
  );
}

function Toggle({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <label className={cn("flex h-[22px] items-center type-body text-foreground", disabled && "text-disabled")}>
      <span className="flex-1">{label}</span>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label} />
    </label>
  );
}

const KIND_GLYPH: Record<ColumnKind, string | ComponentType<{ className?: string }>> = {
  number: "#",
  text: "Aa",
  boolean: "Aa",
  date: CalendarDays,
};

/** A column name after its type glyph ("#", "Aa" or a calendar), as the result headers show it. */
function ColumnValue({ column, kind }: { column: string; kind: ColumnKind | null }) {
  if (!column || !kind) return <span className="flex-1 text-left type-body">None</span>;
  const Glyph = KIND_GLYPH[kind];
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span aria-hidden className="flex h-4 w-[18px] shrink-0 items-center justify-center rounded-xs bg-muted type-caption text-muted-foreground">
        {typeof Glyph === "string" ? Glyph : <Glyph className="size-[11px]" />}
      </span>
      <span className="truncate type-mono">{column}</span>
    </span>
  );
}

function ColumnSelect({
  label,
  value,
  columns,
  kindOf,
  onChange,
  inRow,
}: {
  /** Shares a row with another control, so it takes the width left over. */
  inRow?: boolean;
  label: string;
  value: string;
  columns: string[];
  kindOf: (column: string) => ColumnKind;
  onChange: (column: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className={cn("w-full min-w-0 pl-2", inRow && "flex-1")}>
        <ColumnValue column={value} kind={value ? kindOf(value) : null} />
      </SelectTrigger>
      <SelectContent>
        {columns.map((column) => (
          <SelectItem key={column} value={column}>
            <span className="type-mono">{column}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
