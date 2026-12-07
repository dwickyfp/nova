import { lazy, memo, Suspense, useMemo } from "react";
import { Globe } from "lucide-react";
import type { ChartBlock, CitationBlock } from "@/features/assistant/types";
import { VizView } from "@/features/viz/viz-view";
import { AddToDatavizButton } from "./dataviz/add-to-dataviz";
import type { DatavizLocator } from "./dataviz/api";
import { ResultTable } from "./result-table";
import { cellOf, specChart } from "./runtime/components/spec-chart";
import { BarList, isBarList } from "./runtime/components/bar-list";

const SpecChartView = lazy(() => import("./runtime/components/spec-chart-view"));

export const ResultChart = memo(function ResultChart({
  block,
  dataviz,
}: {
  block: ChartBlock;
  /** Where the chart is stored; it offers Add to Dataviz when the server allows. */
  dataviz?: DatavizLocator;
}) {
  // A viz-core chart renders its presentation model directly; the stored
  // Vega-Lite spec remains the template for charts the core did not build.
  if (block.presmodel) {
    return (
      <div className="lakespace-chat-item min-w-0">
        <div className="min-w-0 rounded-xl border bg-card px-3.5 py-3">
          <div className="mb-2 flex min-h-6 items-center gap-2">
            <p className="min-w-0 flex-1 truncate type-body-medium">
              {block.presmodel.title || "Chart"}
            </p>
            <AddToDatavizButton locator={dataviz ?? null} />
          </div>
          <VizView presmodel={block.presmodel} />
        </div>
      </div>
    );
  }
  return <StoredChart spec={block.chart_spec} dataviz={dataviz} />;
});

/** An http(s) link a web citation may open; anything else renders as text. */
export function webCitationHref(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * The sources an answer cited, so it can be checked: numbered chips in the
 * order the answer cites them. Web pages open in a new tab.
 */
export const CitationList = memo(function CitationList({
  citations,
}: {
  citations: CitationBlock[];
}) {
  if (!citations.length) return null;
  return (
    <ol className="lakespace-chat-item flex flex-wrap items-center gap-1.5" aria-label="Sources">
      {citations.map((citation, i) => {
        const href = webCitationHref(citation.url);
        const label = citation.title ?? citation.url ?? citation.source;
        return (
          <li
            key={`${citation.source ?? citation.title ?? "source"}-${i}`}
            className="flex min-h-5 max-w-full min-w-0 items-center gap-1.5 rounded-sm bg-muted py-0.5 pr-1.75 pl-0.75 type-caption text-ink-secondary"
          >
            <span
              aria-hidden="true"
              className="flex size-3.5 shrink-0 items-center justify-center rounded-xs bg-surface tabular-nums"
            >
              {i + 1}
            </span>
            {citation.source === "web" ? (
              <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                <Globe aria-hidden className="size-3" />
                Web source
              </span>
            ) : null}
            <span className="min-w-0 truncate">
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  {label}
                </a>
              ) : (
                label
              )}
            </span>
            {citation.snippet ? (
              <span className="min-w-0 max-w-48 truncate text-muted-foreground">· {citation.snippet}</span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
});

/** A stored Vega-Lite chart, drawn as a simple chart of its rows or shown as them. */
function StoredChart({ spec, dataviz }: { spec: string; dataviz?: DatavizLocator }) {
  const plan = useMemo(() => specChart(spec), [spec]);
  const action = <AddToDatavizButton locator={dataviz ?? null} />;
  if (!plan)
    return <p className="type-body text-muted-foreground">This chart could not be displayed.</p>;
  if (!plan.rows.length)
    return (
      <div className="lakespace-chat-item min-w-0 rounded-xl border bg-card px-3.5 py-3">
        <div className="flex min-h-6 items-center gap-2">
          <p className="min-w-0 flex-1 truncate type-body-medium">{plan.title || "Chart"}</p>
          {action}
        </div>
        <p className="mt-1 type-body text-muted-foreground">This chart has no rows.</p>
      </div>
    );
  return (
    <div className="lakespace-chat-item min-w-0">
      {plan.kind === "chart" && isBarList(plan) ? (
        <BarList plan={plan} action={action} />
      ) : plan.kind === "chart" ? (
        <Suspense fallback={<div role="status" aria-label="Loading chart" className="h-60 rounded-xl bg-muted" />}>
          <SpecChartView plan={plan} action={action} />
        </Suspense>
      ) : (
        <ResultTable
          block={{
            title: plan.title || "Chart data",
            columns: plan.columns,
            rows: plan.rows.map((row) => plan.columns.map((column) => cellOf(row[column]))),
          }}
          action={action}
          note={null}
          emptyText="This chart has no rows."
        />
      )}
    </div>
  );
}
