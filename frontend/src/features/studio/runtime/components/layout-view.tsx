/**
 * A page-like answer: the layout program (catalog `lakespace-layout-1`) drawn with
 * LakeSpace's own components as it streams.
 *
 * The server checks every statement before it is sent, so the program holds
 * only verified figures, native `DatavizChart`s and `ResultTable` rows. The
 * OpenUI streaming parser places each statement as soon as it arrives; a
 * statement that fails here is left out and the rest of the page still shows.
 * Controls are local: they recompute values already on the page, start from
 * the program's defaults on every load and never send anything.
 */
import { createContext, lazy, Suspense, useCallback, useContext, useId, useMemo, useState, type ReactNode } from "react";
import {
  createLibrary,
  defineComponent,
  Renderer,
  useIsStreaming,
  useStateField,
} from "@openuidev/react-lang";
import type { ParseResult } from "@openuidev/react-lang";
import { CircleCheck, ImageOff, LayoutGrid } from "lucide-react";
import { Markdown } from "@/features/assistant/markdown";
import { cn } from "@/lib/utils";
import type { DatavizLocator } from "../../dataviz/api";
import { ResultTable } from "../../result-table";
import { LAYOUT_COMPONENTS, LAYOUT_ROOT, type LayoutComponentName } from "./layout";
import { DatavizChart, GeoMap as RegistryGeoMap } from "./registry";
import type { GeoMapProps } from "./schemas";
import type { PlaceMapProps } from "../../intelligent-ui/place-map";
import { cellOf } from "./spec-chart";
import type { LayoutBlock } from "./block";
import { chartPosition } from "./chart-position";
import { FIGURE_GRID, FigureTile, type Figure } from "./figure-tile";

type PageContext = {
  /** The turn is stored, so draft charts can read their governed rows. */
  ready: boolean;
  /** Where the page is stored, for Add to Dataviz. */
  dataviz: Omit<DatavizLocator, "node"> | null;
};

const PageRuntime = createContext<PageContext>({ ready: false, dataviz: null });

type Props = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;


/** A Header with a title only: the page names itself in the card's head (O2). */
function headTitle(node: unknown): string | null {
  const element = node as { type?: unknown; typeName?: unknown; props?: Props } | null;
  if (element?.type !== "element" || element.typeName !== "Header") return null;
  return text(element.props?.title) && !text(element.props?.subtitle) ? text(element.props?.title) : null;
}

function Page({ props, renderNode }: { props: Props; renderNode: (value: unknown) => ReactNode }) {
  const streaming = useIsStreaming();
  const { ready } = useContext(PageRuntime);
  const children = list(props.children);
  const title = headTitle(children[0]);
  return (
    <article
      className="lakespace-layout flex min-w-0 flex-col gap-3 rounded-xl border bg-card px-3.5 py-3"
      data-component="Page"
      aria-busy={streaming}
      aria-label={title ?? undefined}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <LayoutGrid aria-hidden="true" className="size-3.25 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate type-caption-medium text-ink-secondary">{title ?? "Interactive answer"}</h2>
        {ready && !streaming ? (
          // The page is part of the stored turn, so a reload draws it again.
          <span className="flex shrink-0 items-center gap-1 type-caption text-muted-foreground">
            <CircleCheck aria-hidden="true" className="size-3 text-status-success" />
            Saved
          </span>
        ) : null}
      </div>
      {renderNode(title ? children.slice(1) : props.children)}
      {streaming ? (
        <div
          role="status"
          aria-label="Composing the page"
          className="h-20 rounded-lg bg-muted motion-safe:animate-pulse"
        />
      ) : null}
    </article>
  );
}

function Header({ props }: { props: Props }) {
  return (
    <header className="flex min-w-0 flex-col gap-0.5" data-component="Header">
      <h2 className="type-title-page text-balance">
        {text(props.title)}
      </h2>
      {text(props.subtitle) ? (
        <p className="type-caption text-muted-foreground text-pretty">{text(props.subtitle)}</p>
      ) : null}
    </header>
  );
}

function Section({ props, renderNode }: { props: Props; renderNode: (value: unknown) => ReactNode }) {
  const id = useId();
  const title = text(props.title);
  return (
    <section
      className="flex min-w-0 flex-col gap-2"
      aria-labelledby={title ? id : undefined}
      data-component="Section"
    >
      {title ? (
        <h3 id={id} className="type-body-medium">
          {title}
        </h3>
      ) : null}
      <div className="flex min-w-0 flex-col gap-3">{renderNode(props.children)}</div>
      {text(props.note) ? <p className="type-caption text-muted-foreground">{text(props.note)}</p> : null}
    </section>
  );
}

/** Blocks side by side: a map there is compact (L5). */
const InRow = createContext(false);

function Row({ props, renderNode }: { props: Props; renderNode: (value: unknown) => ReactNode }) {
  const count = list(props.children).filter(Boolean).length;
  return (
    <div
      className={cn(
        "grid min-w-0 grid-cols-1 gap-2.5",
        count >= 3 ? "lg:grid-cols-3" : count === 2 ? "lg:grid-cols-2" : "",
      )}
      data-component="Row"
    >
      <InRow.Provider value>{renderNode(props.children)}</InRow.Provider>
    </div>
  );
}

function KpiTiles({ props, renderNode }: { props: Props; renderNode: (value: unknown) => ReactNode }) {
  const title = text(props.title);
  // Tiles the parser left out (an invalid Metric) leave no empty row behind.
  if (!list(props.items).some(Boolean)) return null;
  return (
    <section className="min-w-0" aria-label={title || "Key figures"} data-component="KpiTiles">
      {title ? <h3 className="mb-2 type-body-medium">{title}</h3> : null}
      <dl className={FIGURE_GRID}>
        {renderNode(props.items)}
      </dl>
    </section>
  );
}

function Metric({ props }: { props: Props }) {
  const format = text(props.format);
  const figure: Figure = {
    label: text(props.label),
    value: number(props.value),
    format: format === "currency" || format === "percent" ? format : "number",
    delta: number(props.delta),
    badge: text(props.badge) || undefined,
    currency: text(props.currency) || undefined,
    decimals: number(props.decimals) ?? undefined,
    deltaUnit: text(props.delta_unit) === "points" ? "points" : undefined,
    better: text(props.better) === "down" ? "down" : undefined,
  };
  return <FigureTile figure={figure} />;
}

function Chart({ props }: { props: Props }) {
  const { ready, dataviz } = useContext(PageRuntime);
  const position = chartPosition(props.draft_ref);
  const locator =
    dataviz && position !== null
      ? { ...dataviz, node: { component: "DatavizChart" as const, position } }
      : null;
  return (
    <DatavizChart
      props={{
        title: text(props.title),
        chart: (props.chart ?? {}) as Record<string, unknown>,
        draft_ref: text(props.draft_ref),
      }}
      ready={ready}
      dataviz={locator}
      inline
    />
  );
}

function Table({ props }: { props: Props }) {
  const columns = list(props.columns).map(String);
  return (
    <div className="min-w-0" data-component="ResultTable">
      <ResultTable
        block={{
          title: text(props.title) || "Result",
          columns,
          rows: list(props.rows).map((row) => list(row).map(cellOf)),
        }}
        note={null}
        // A short table reads at a glance; filtering starts to help past ten rows (L5).
        filterable={list(props.rows).length > 10}
        badges
        titleBar={false}
      />
    </div>
  );
}

const PlaceMapView = lazy(() => import("../../intelligent-ui/place-map"));

/** A map of verified rows: the shared GeoMap, its rows read by the server. */
function GeoMap({ props }: { props: Props }) {
  const map = props.map as GeoMapProps | undefined;
  // Inside a Row (beside a table, L5) the map is compact.
  const inRow = useContext(InRow);
  return map ? <RegistryGeoMap props={map} compact={inRow} /> : null;
}

/** Public places and road routes, fetched and checked when the page was written. */
function PlaceMap({ props }: { props: Props }) {
  return (
    <div className="lakespace-chat-item min-w-0">
      <Suspense fallback={<p role="status" className="type-body text-muted-foreground">Loading map…</p>}>
        <PlaceMapView {...(props as unknown as PlaceMapProps)} />
      </Suspense>
    </div>
  );
}

/** A public image from Wikimedia Commons, credited to its page there. */
function Picture({ props }: { props: Props }) {
  const [failed, setFailed] = useState(false);
  const url = text(props.url);
  const source = text(props.source);
  const alt = text(props.alt);
  const link = source.startsWith("https://commons.wikimedia.org/") ? source : "https://commons.wikimedia.org/";
  // No image when Commons found none, refused or did not answer, or the file did not load.
  const shown = url.startsWith("https://upload.wikimedia.org/") && !failed;
  return (
    <figure className="flex min-w-0 flex-col gap-1.5" data-component="Picture">
      {shown ? (
        <img
          src={url}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="max-h-96 w-full rounded-lg border border-divider bg-muted object-cover"
        />
      ) : (
        <div className="flex flex-col items-center gap-1 rounded-lg border border-dashed px-3 py-8 text-center type-body text-muted-foreground">
          <ImageOff aria-hidden="true" className="size-5" />
          <p>Image unavailable</p>
        </div>
      )}
      <figcaption className="type-caption text-muted-foreground">
        {alt} ·{" "}
        <a href={link} target="_blank" rel="noopener noreferrer nofollow" className="underline-offset-2 hover:underline">
          {shown ? "Wikimedia Commons" : "Search Wikimedia Commons"}
        </a>
      </figcaption>
    </figure>
  );
}

function Text({ props }: { props: Props }) {
  return (
    <div className="min-w-0 type-body-prose" data-component="Text">
      <Markdown offline>{text(props.markdown)}</Markdown>
    </div>
  );
}

function Controls({ props, renderNode }: { props: Props; renderNode: (value: unknown) => ReactNode }) {
  const id = useId();
  return (
    // L5: on a wide answer the title and its controls sit in one row; narrower, they stack.
    <section
      className="@container/controls min-w-0 rounded-lg bg-subtle px-3 py-2.5"
      aria-labelledby={id}
      data-component="Controls"
    >
      <div className="flex min-w-0 flex-col gap-2.5 @xl/controls:flex-row @xl/controls:items-center @xl/controls:gap-3">
        <h3 id={id} className="shrink-0 type-body-medium">
          {text(props.title)}
        </h3>
        <div
          className={cn(
            "grid min-w-0 grid-cols-1 gap-x-6 gap-y-3 @xl/controls:flex @xl/controls:flex-1 @xl/controls:flex-wrap @xl/controls:items-center @xl/controls:justify-between @xl/controls:gap-x-4 @xl/controls:gap-y-2",
            list(props.children).filter(Boolean).length > 1 && "sm:grid-cols-2",
          )}
        >
          {renderNode(props.children)}
        </div>
      </div>
      {text(props.note) ? (
        <p className="mt-2.5 type-caption text-muted-foreground">{text(props.note)}</p>
      ) : null}
    </section>
  );
}

function sliderText(value: number, format: string): string {
  const formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  return format === "percent" ? `${value > 0 ? "+" : ""}${formatted}%` : formatted;
}

function Slider({ props }: { props: Props }) {
  const id = useId();
  const field = useStateField<number>("value", props.value as number);
  const streaming = useIsStreaming();
  const min = number(props.min) ?? 0;
  const max = number(props.max) ?? 100;
  const step = number(props.step) ?? 1;
  const value = number(field.value) ?? min;
  const format = text(props.format);
  return (
    <div className="min-w-0 @xl/controls:flex @xl/controls:items-center @xl/controls:gap-2" data-component="Slider">
      <div className="flex items-baseline justify-between gap-3 @xl/controls:contents">
        <label htmlFor={id} className="type-caption text-ink-secondary">
          {text(props.label)}
        </label>
        <output htmlFor={id} className="type-caption-medium tabular-nums @xl/controls:order-3">
          {sliderText(value, format)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={streaming}
        aria-valuetext={sliderText(value, format)}
        onChange={(event) => field.setValue(Number(event.target.value))}
        className="mt-1 h-4 w-full cursor-pointer accent-primary disabled:cursor-default pointer-coarse:h-11 @xl/controls:order-2 @xl/controls:mt-0 @xl/controls:w-[120px]"
      />
      <div className="flex justify-between type-caption text-muted-foreground tabular-nums @xl/controls:hidden" aria-hidden="true">
        <span>{sliderText(min, format)}</span>
        <span>{sliderText(max, format)}</span>
      </div>
    </div>
  );
}

type Option = { label: string; value: string | number };

function options(value: unknown): Option[] {
  return list(value).flatMap((item): Option[] => {
    if (typeof item === "string") return [{ label: item, value: item }];
    if (item && typeof item === "object") {
      const { label, value: v } = item as { label?: unknown; value?: unknown };
      if (typeof label === "string" && (typeof v === "string" || typeof v === "number"))
        return [{ label, value: v }];
    }
    return [];
  });
}

function Segmented({ props }: { props: Props }) {
  const id = useId();
  const field = useStateField("value", props.value);
  const streaming = useIsStreaming();
  const choices = options(props.options);
  return (
    <div className="min-w-0" data-component="Segmented">
      <p id={id} className="type-caption text-ink-secondary @xl/controls:sr-only">
        {text(props.label)}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={id}
        className="mt-1.5 @xl/controls:mt-0 inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-(--radius-nav) bg-muted p-0.5"
      >
        {choices.map((choice) => {
          const selected = field.value === choice.value;
          return (
            <button
              key={String(choice.value)}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={streaming}
              onClick={() => field.setValue(choice.value)}
              className={cn(
                "inline-flex h-5.5 items-center rounded-sm px-2 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-11",
                selected
                  ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(24,24,27,0.08)]"
                  : "type-caption text-ink-secondary hover:text-foreground",
              )}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Toggle({ props }: { props: Props }) {
  const id = useId();
  const field = useStateField<boolean>("value", props.value as boolean);
  const streaming = useIsStreaming();
  const on = field.value === true;
  return (
    <div className="flex min-h-7 min-w-0 items-center justify-between gap-3 pointer-coarse:min-h-11" data-component="Toggle">
      <label htmlFor={id} className="type-body">
        {text(props.label)}
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={on}
        disabled={streaming}
        onClick={() => field.setValue(!on)}
        className={cn(
          "relative h-6 w-11 shrink-0 rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-ring",
          on ? "bg-brand" : "bg-muted",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "absolute top-0.5 size-4.5 rounded-full bg-background shadow transition-transform",
            on ? "translate-x-5.5" : "translate-x-0.5",
          )}
        />
      </button>
    </div>
  );
}

type Renderer = (args: { props: Props; renderNode: (value: unknown) => ReactNode }) => ReactNode;

/** Browser adapters; components only the model writes are rewritten by the server. */
const VIEWS: Partial<Record<LayoutComponentName, Renderer>> = {
  Page,
  Header,
  Section,
  Row,
  KpiTiles,
  Metric,
  DatavizChart: Chart,
  ResultTable: Table,
  Text,
  GeoMap,
  PlaceMap,
  Picture,
  Controls,
  Slider,
  Segmented,
  Toggle,
};

const library = createLibrary({
  root: LAYOUT_ROOT,
  components: Object.entries(VIEWS).map(([name, View]) =>
    defineComponent({
      name,
      description: LAYOUT_COMPONENTS[name as LayoutComponentName].description,
      props: LAYOUT_COMPONENTS[name as LayoutComponentName].props,
      component: ({ props, renderNode }) => (
        <View props={props as Props} renderNode={renderNode as (value: unknown) => ReactNode} />
      ),
    }),
  ),
});

export function LayoutView({
  block,
  program,
  streaming,
  ready,
  dataviz = null,
}: {
  block: LayoutBlock;
  program: string;
  /** The program is still arriving. */
  streaming: boolean;
  ready: boolean;
  dataviz?: Omit<DatavizLocator, "node"> | null;
}) {
  const [empty, setEmpty] = useState(false);
  const onParseResult = useCallback((result: ParseResult | null) => {
    setEmpty(!result?.root);
  }, []);
  const runtime = useMemo(() => ({ ready, dataviz }), [ready, dataviz]);
  if (!streaming && (!program.trim() || empty) && block.fallback) {
    return (
      <div className="type-body-prose" data-component="LayoutFallback">
        <Markdown offline>{block.fallback}</Markdown>
      </div>
    );
  }
  return (
    <PageRuntime.Provider value={runtime}>
      <div className="lakespace-chat-item min-w-0" data-catalog={block.catalog_version}>
        <Renderer
          response={program}
          library={library}
          isStreaming={streaming}
          initialState={block.state_defaults}
          onParseResult={onParseResult}
          toolProvider={null}
          publishObservability={false}
        />
        {block.provenance?.legacy ? (
          <p className="mt-3 type-caption text-muted-foreground">
            An earlier interactive answer, shown read-only.
          </p>
        ) : null}
      </div>
    </PageRuntime.Provider>
  );
}
