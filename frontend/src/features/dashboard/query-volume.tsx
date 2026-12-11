import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { LoadErrorCard } from "@/components/ui/load-error-card";
import {
  CHART_RUN_LIMIT,
  hourlyCounts,
  todayWindow,
  windowParams,
  type QueryHistoryResponse,
  type Window,
} from "./home-data";

const CHART_H = 170;
const LABELS = ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00"];

function useRuns(window: Window) {
  return useQuery<QueryHistoryResponse>({
    queryKey: ["dashboard", "query-runs", window.from.getTime(), window.to.getTime()],
    queryFn: () => {
      const params = windowParams(window);
      params.set("limit", String(CHART_RUN_LIMIT));
      return api.get<QueryHistoryResponse>(`/query/history?${params}`);
    },
    staleTime: 60_000,
  });
}

/**
 * "Query volume": the signed-in user's runs per hour today, against the same
 * day last week, counted from `/query/history`.
 */
export function QueryVolumeCard({ now }: { now: Date }) {
  const today = useRuns(todayWindow(now));
  const lastWeek = useRuns(todayWindow(now, 7));
  const hour = now.getHours();

  const series = useMemo(() => {
    if (!today.data || !lastWeek.data) return null;
    // Today is drawn up to the current hour; last week's day is complete.
    return {
      today: hourlyCounts(today.data.items).slice(0, hour + 1),
      lastWeek: hourlyCounts(lastWeek.data.items).slice(0, hour + 1),
    };
  }, [today.data, lastWeek.data, hour]);

  const truncated =
    (today.data?.total ?? 0) > CHART_RUN_LIMIT || (lastWeek.data?.total ?? 0) > CHART_RUN_LIMIT;
  const empty = series && series.today.every((v) => v === 0) && series.lastWeek.every((v) => v === 0);

  return (
    <section className="flex min-w-0 flex-1 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5">
      {/* P1 and T1: below desktop width the legend sits under the title. */}
      <div className="flex items-center gap-2 max-lg:flex-col max-lg:items-start max-lg:gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="type-title-section text-foreground max-sm:type-body-medium">Query volume</h2>
          <p className="type-caption text-muted-foreground">
            {truncated
              ? `Queries per hour, today vs last week (latest ${CHART_RUN_LIMIT} of each day)`
              : "Queries per hour, today vs last week"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <LegendItem className="bg-chart-1" label="Today" />
          <LegendItem className="bg-chart-7" label="Last week" />
        </div>
      </div>
      {today.isError || lastWeek.isError ? (
        <LoadErrorCard
          title="Query volume could not load"
          onRetry={() => {
            void today.refetch();
            void lastWeek.refetch();
          }}
          healthLink={false}
          className="w-full max-w-[640px]"
        >
          Your query history is safe. Try again in a moment.
        </LoadErrorCard>
      ) : !series ? (
        <div className="h-[190px] w-full max-w-[640px] animate-pulse rounded-md bg-subtle" aria-label="Loading" />
      ) : empty ? (
        <ChartMessage text="No queries yet today or on this day last week." />
      ) : (
        <LineChart today={series.today} lastWeek={series.lastWeek} hours={hour + 1} />
      )}
    </section>
  );
}

function LegendItem({ className, label }: { className: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5 type-caption text-ink-secondary">
      <span aria-hidden="true" className={`size-2 rounded-[2px] ${className}`} />
      {label}
    </span>
  );
}

function ChartMessage({ text }: { text: string }) {
  return (
    <div className="flex h-[190px] w-full max-w-[640px] items-center justify-center type-caption text-muted-foreground">
      {text}
    </div>
  );
}

/** Two lines over a 24-hour axis, drawn as in the design kit's lineChart. */
function LineChart({ today, lastWeek, hours }: { today: number[]; lastWeek: number[]; hours: number }) {
  const max = Math.max(1, ...today, ...lastWeek) * 1.15;
  const span = Math.max(1, hours - 1);
  const width = 640;
  const point = (v: number, i: number) => `${((i / span) * width).toFixed(1)} ${(CHART_H - (v / max) * CHART_H).toFixed(1)}`;
  const path = (data: number[]) => data.map((v, i) => `${i ? "L" : "M"}${point(v, i)}`).join("");
  const labels = LABELS.filter((_, i) => i * 4 <= hours - 1 || i === 0);
  const total = today.reduce((a, b) => a + b, 0);
  const totalLastWeek = lastWeek.reduce((a, b) => a + b, 0);

  return (
    <figure
      className="relative w-full max-w-[640px]"
      role="img"
      aria-label={`${total} queries today and ${totalLastWeek} on the same day last week, by hour`}
    >
      <svg
        viewBox={`0 0 ${width} ${CHART_H}`}
        preserveAspectRatio="none"
        className="block h-[170px] w-full overflow-visible max-lg:h-[136px] max-sm:h-[104px]"
      >
        {[0, 1, 2, 3].map((i) => (
          <line
            key={i}
            x1={0}
            x2={width}
            y1={Math.round(CHART_H - (CHART_H * i) / 3) - (i === 0 ? 0.5 : -0.5)}
            y2={Math.round(CHART_H - (CHART_H * i) / 3) - (i === 0 ? 0.5 : -0.5)}
            className={i === 0 ? "stroke-border" : "stroke-divider"}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        <path d={path(lastWeek)} fill="none" className="stroke-chart-7" strokeWidth={1.75} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        <path d={path(today)} fill="none" className="stroke-chart-1" strokeWidth={1.75} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
      <div className="relative mt-1 h-4">
        {labels.map((label, i) => {
          const hour = i * 4;
          const left = (hour / span) * 100;
          // The design kit sets a label at the chart's right edge 34 px in.
          const last = i === labels.length - 1 && left > 90;
          return (
            <span
              key={label}
              className="absolute top-0 type-caption text-muted-foreground tabular-nums"
              style={{ left: last ? `calc(${Math.min(left, 100)}% - 34px)` : `${left}%` }}
            >
              {label}
            </span>
          );
        })}
      </div>
    </figure>
  );
}
