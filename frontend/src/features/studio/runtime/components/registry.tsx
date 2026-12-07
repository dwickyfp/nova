/**
 * Studio component registry: renders the components an answer is composed of.
 *
 * The props of each component are checked against the same Zod schemas the
 * server validated them with (`schemas.ts`). A component this client does not
 * know, or props that fail its schema, show a short notice instead of a guess.
 */
import { lazy, Suspense, useMemo, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { NativeChart } from "@/features/native-dataviz/charts/native-chart";
import { chartSchema, type ChartDefinition } from "@/features/native-dataviz/contracts";
import { AddToDatavizButton } from "../../dataviz/add-to-dataviz";
import type { DatavizLocator } from "../../dataviz/api";
import { MapFieldContext, useLocalMapField } from "../../intelligent-ui/map-state";
import { UiRuntimeContext } from "../../intelligent-ui/runtime-context";
import type { ComponentBlock } from "./block";
import { FIGURE_GRID, FigureTile } from "./figure-tile";
import type { DatavizChartProps, GeoMapProps, KpiTilesProps } from "./schemas";

const GeoMapView = lazy(() => import("../../intelligent-ui/geo-map"));

export function ComponentView({
  block,
  ready,
  dataviz,
}: {
  block: ComponentBlock;
  /** The turn is stored: a draft chart's query can be read back from it. */
  ready: boolean;
  /** Where the component is stored, for Add to Dataviz. */
  dataviz?: DatavizLocator | null;
}) {
  switch (block.component) {
    case "DatavizChart":
      return <DatavizChart props={block.props} ready={ready} dataviz={dataviz ?? null} />;
    case "KpiTiles":
      return <KpiTiles props={block.props} />;
    case "GeoMap":
      return <GeoMap props={block.props} />;
  }
}

export function DatavizChart({
  props,
  ready,
  dataviz = null,
  action,
  inline = false,
}: {
  props: DatavizChartProps;
  ready: boolean;
  dataviz?: DatavizLocator | null;
  /** The header action in place of Add to Dataviz by locator (a program's node). */
  action?: ReactNode;
  /** Inside a chat answer's page (L5): no card of its own and a 128 px plot. */
  inline?: boolean;
}) {
  const chart = useMemo(() => {
    const parsed = chartSchema.safeParse(props.chart);
    return parsed.success ? (parsed.data as ChartDefinition) : null;
  }, [props.chart]);
  return (
    <section
      className={cn("lakespace-chat-item min-w-0", !inline && "rounded-xl border bg-card px-3.5 py-3")}
      aria-label={props.title}
      data-component="DatavizChart"
    >
      <div className="mb-2 flex min-h-6 items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate type-body-medium">{props.title}</h3>
        {action ?? <AddToDatavizButton locator={ready ? dataviz : null} />}
      </div>
      <div className={cn("flex min-w-0 flex-col", inline ? "h-32" : "h-60")}>
        {!chart ? (
          <p className="m-auto type-body text-muted-foreground">This chart cannot be shown.</p>
        ) : ready ? (
          <NativeChart chart={chart} draft draftRef={props.draft_ref} />
        ) : (
          // The chart's query is read from the stored turn; until then hold its box.
          <div
            role="status"
            aria-label={`Preparing ${props.title}`}
            className="min-h-0 flex-1 rounded-lg bg-muted motion-safe:animate-pulse"
          />
        )}
      </div>
    </section>
  );
}

export function KpiTiles({ props }: { props: KpiTilesProps }) {
  return (
    <section className="lakespace-chat-item min-w-0" aria-label={props.title || "Key figures"} data-component="KpiTiles">
      {props.title ? <h3 className="mb-2 type-body-medium">{props.title}</h3> : null}
      <dl className={FIGURE_GRID}>
        {props.items.map((item) => (
          <FigureTile key={`${item.evidence_id}:${item.column}`} figure={item} />
        ))}
      </dl>
    </section>
  );
}

const MAP_RUNTIME = { readOnly: false };

export function GeoMap({ props, compact = false }: { props: GeoMapProps; compact?: boolean }) {
  const p = useMemo(
    () => ({
      compact,
      title: props.title,
      data: props.rows,
      longitude: props.longitude,
      latitude: props.latitude,
      geometry: props.geometry,
      label: props.label,
      options: props.options,
    }),
    [props, compact],
  );
  return (
    <div className="lakespace-chat-item min-w-0" data-component="GeoMap">
      <UiRuntimeContext.Provider value={MAP_RUNTIME}>
        <MapFieldContext.Provider value={useLocalMapField}>
          <Suspense fallback={<p role="status" className="type-body text-muted-foreground">Loading map…</p>}>
            <GeoMapView p={p} />
          </Suspense>
        </MapFieldContext.Provider>
      </UiRuntimeContext.Provider>
    </div>
  );
}
