import { NewsSettings } from "./news-settings";
import { useAuthStore } from '@/stores/auth-store';
import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, FileUp, MoreHorizontal, Pencil, Terminal, Layers, MessageSquare, Plus, ScanSearch, type LucideIcon } from "lucide-react";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { useAstroSurface } from "@/features/assistant/astro-surface-hook";
import { defineAstroCapability } from "@/features/assistant/surface-registry";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { StageIndexFields, StageSourceCard, type SourceForm } from "./stage-index-fields";
import { EntitiesList } from "./entities-list";
import { FeatureStorePage } from "./feature-store-page";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { ColumnField, RelationField } from "./metadata-fields";
import { useRelationColumns } from "./use-relation-columns";
import { SemanticViewDetailPanel } from "./semantic-view-detail";
import { SemanticViewLayout } from "./semantic-view-layout";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { SemanticResultTable, SemanticViewGlance } from "./semantic-view-glance";
import { type SemanticView, type SemanticVersion } from "./semantic-views-api";
import { LoadingOverlay } from "@/components/ui/loading-overlay";
import { PageHeader } from "@/components/ui/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { AiSearchSection, type SearchIndex } from "./ai-search-section";
import { SemanticViewsList } from "./semantic-views-list";
import { NewSemanticViewDialog } from "./new-semantic-view-dialog";
import { ImportOssieDialog } from "./import-ossie-dialog";
import { ExportOssieButton } from "./export-ossie-button";
import { NewEntityDialog } from "./new-entity-dialog";
import { IconTile, type TileTone } from "./lake-kit";

const initialStageSource: SourceForm = {
  stage_id: "", prefix: "", execution_role: "", file_types: ["pdf", "md", "docx"], refresh: "manual",
};

type Entity = {
  id: string;
  name: string;
  description?: string;
  relation: string | null;
  key_columns: string[];
};

const splitColumns = (value: string) =>
  value.split(",").map((part) => part.trim()).filter(Boolean);

type IntelligencePageProps = {
  section: "entities" | "search" | "semantic" | "features";
  semanticViewId?: string;
};

export function IntelligencePage(props: IntelligencePageProps) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  return <IntelligenceWorkspace key={epoch} {...props} epoch={epoch} />;
}

function IntelligenceWorkspace({ section, semanticViewId, epoch }: IntelligencePageProps & { epoch: number }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tab = section;
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [relation, setRelation] = useState("");
  const [searchSource, setSearchSource] = useState<"stage" | "table">("stage");
  const [stageForm, setStageForm] = useState(initialStageSource);
  const [keys, setKeys] = useState("");
  const [content, setContent] = useState("");
  const [filters, setFilters] = useState("");
  const [modelAlias, setModelAlias] = useState("");
  const [confirmSearchDrop, setConfirmSearchDrop] = useState("");
  const selectedSemantic = semanticViewId ?? "";
  const [semanticVersion, setSemanticVersion] = useState("");
  const [semanticTab, setSemanticTab] = useState("metrics");
  const [semanticInspectorTab, setSemanticInspectorTab] = useState("details");
  const [semanticEditing, setSemanticEditing] = useState(false);
  const [semanticMetrics, setSemanticMetrics] = useState("");
  const [semanticDimensions, setSemanticDimensions] = useState("");
  const [semanticNamedFilters, setSemanticNamedFilters] = useState("");
  const [confirmSemanticDeprecate, setConfirmSemanticDeprecate] = useState(false);
  const [confirmSemanticDrop, setConfirmSemanticDrop] = useState(false);
  const [semanticResult, setSemanticResult] = useState<unknown>(null);

  const entities = useQuery({
    queryKey: ["intelligence", "entities", epoch],
    queryFn: () => api.get<Entity[]>("/entities"),
    enabled: tab === "entities",
  });
  const indexes = useQuery({
    queryKey: ["intelligence", "search", epoch],
    queryFn: () => api.get<SearchIndex[]>("/ai/search"),
    enabled: tab === "search",
  });
  const semantic = useQuery({
    queryKey: ["intelligence", "semantic", epoch],
    queryFn: () => api.get<SemanticView[]>("/semantic-views"),
    enabled: tab === "semantic" && !semanticViewId,
  });
  const semanticDetail = useQuery({
    queryKey: ["intelligence", "semantic", selectedSemantic, epoch],
    queryFn: () => api.get<SemanticView & { versions: SemanticVersion[] }>(
      `/semantic-views/${encodeURIComponent(selectedSemantic)}`,
    ),
    enabled: tab === "semantic" && Boolean(selectedSemantic),
  });
  const embeddingModels = useQuery({
    queryKey: ["intelligence", "embedding-models", epoch],
    enabled: tab === "search",
    queryFn: async () => {
      const providers = await api.get<{ providers: { id: string; name: string }[] }>("/ai/providers");
      const lists = await Promise.all(providers.providers.map((provider) =>
        api.get<{ models: { type: string; logical_alias: string | null; is_active: boolean }[] }>(
          `/ai/providers/${encodeURIComponent(provider.id)}/models`,
        ),
      ));
      return Object.fromEntries(lists.flatMap((list, index) => list.models
        .filter((model) => model.type === "embedding" && model.is_active && model.logical_alias)
        .map((model) => [model.logical_alias!, `${model.logical_alias} · ${providers.providers[index].name}`])));
    },
  });

  /** Runs a change, refreshes the lists and reports it; true when it succeeded. */
  const run = async (action: () => Promise<unknown>, success: string): Promise<boolean> => {
    setBusy(true);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: ["intelligence"] });
      toast.success(success);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The request failed");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const sourceColumns = useRelationColumns(relation);
  const sourceColumnNames = sourceColumns.data?.columns.map((column) => column.name) ?? [];
  const currentSemanticVersion = (semanticDetail.data?.versions ?? []).find((item) =>
    item.version === Number(semanticVersion || semanticDetail.data?.active_version))
    ?? semanticDetail.data?.versions[0];
  const semanticMetricNames = Array.isArray(currentSemanticVersion?.definition.metrics)
    ? currentSemanticVersion.definition.metrics.map((item) => item.name) : [];
  const semanticNamedFilterNames = Array.isArray(currentSemanticVersion?.definition.named_filters)
    ? currentSemanticVersion.definition.named_filters.map((item) => item.name) : [];
  const semanticDimensionNames = Array.isArray(currentSemanticVersion?.definition.datasets)
    ? currentSemanticVersion.definition.datasets.flatMap((dataset) =>
    (Array.isArray(dataset.fields) ? dataset.fields : []).filter((field) => field.kind === "dimension" ||
      field.dimension || ["Date", "Time", "DateTime", "DateTimeTz"].includes(field.datatype ?? ""))
      .map((field) => `${dataset.name}.${field.name}`)) : [];
  const selectedSemanticView = semanticDetail.data ??
    (semantic.data ?? []).find((item) => item.id === selectedSemantic);
  usePageBreadcrumb(semanticViewId ? ["Semantic Views", selectedSemanticView?.name ?? "Semantic View"] : null);
  // The create form belongs to one section; opening it on one page leaves the others collapsed.
  const [createFor, setCreateFor] = useState("");
  const createOpen = createFor === tab;
  const setCreateOpen = (open: boolean) => setCreateFor(open ? tab : "");
  const [importOpen, setImportOpen] = useState(false);
  const estimate = useQuery({
    queryKey: ["intelligence", "stage-estimate", epoch, stageForm.stage_id, stageForm.prefix, stageForm.execution_role, stageForm.file_types, modelAlias],
    enabled: createOpen && tab === "search" && searchSource === "stage" && Boolean(stageForm.stage_id && stageForm.execution_role && stageForm.file_types.length),
    retry: false,
    queryFn: () => api.post<{files?: number; too_many_files?: boolean; previous_build_seconds?: number}>("/ai/search/stage-estimate", {
      stage_source: {stage_id: stageForm.stage_id, prefix: stageForm.prefix, file_types: stageForm.file_types, execution_role: stageForm.execution_role},
      model_alias: modelAlias || null,
    }),
  });
  const hint = estimate.data?.too_many_files ? "Folder exceeds 10,000 files. Choose a smaller folder."
    : estimate.data?.files != null ? `About ${estimate.data.files.toLocaleString()} files${estimate.data.previous_build_seconds
      ? ` · first build takes about ${Math.max(1, Math.round(estimate.data.previous_build_seconds / 60))} min` : ""}` : undefined;
  const pageTitle = tab === "features" ? "Feature Store" : tab === "semantic"
    ? semanticViewId ? selectedSemanticView?.name ?? "Semantic View" : "Semantic Views"
    : tab === "search" ? "AI Search" : "Entities";
  const { askAstro, publishEvent } = useAstroSurface({
    id: `intelligence.${tab}`,
    route: typeof window === "undefined" ? "/semantic-views" : window.location.pathname,
    title: pageTitle,
    context: () => ({
      entity: tab === "semantic" && selectedSemanticView ? {
        type: "semantic_view",
        id: selectedSemanticView.id,
        name: selectedSemanticView.name,
        metadata: {
          status: selectedSemanticView.status,
          activeVersion: selectedSemanticView.active_version,
          metricCount: semanticMetricNames.length,
          dimensionCount: semanticDimensionNames.length,
        },
      } : undefined,
      view: { activeTab: tab, filters: { version: semanticVersion || null } },
      domain: { database: selectedSemanticView?.database_name ?? null },
    }),
    capabilities: [
      defineAstroCapability({
        name: "tab.open", risk: "safe", mayChangeSurface: true,
        argsSchema: z.object({ tab: z.enum(["entities", "search", "semantic", "features"]) }),
        execute: ({ tab: next }) => navigate({ to: {
          entities: "/entities", search: "/ai-search",
          semantic: "/semantic-views", features: "/feature-store",
        }[next] }),
      }),
      defineAstroCapability({
        name: "surface.refresh", risk: "safe", argsSchema: z.object({}),
        execute: () => tab === "semantic" && semanticViewId
          ? semanticDetail.refetch({ throwOnError: true })
          : tab === "semantic"
          ? semantic.refetch({ throwOnError: true })
          : queryClient.invalidateQueries(
              { queryKey: ["intelligence"] },
              { throwOnError: true },
            ),
      }),
      defineAstroCapability({
        name: "surface.select", risk: "safe", argsSchema: z.object({ id: z.string().min(1).max(160) }),
        execute: ({ id }) => {
          if (tab !== "semantic" || !id.trim()) {
            throw new Error("Choose a Semantic View first.");
          }
          return navigate({ to: "/semantic-views/$viewId", params: { viewId: id } });
        },
      }),
    ],
    suggestedActions: tab === "semantic" ? [
      { label: "Explain this view", prompt: "Explain the selected Semantic View and its metrics." },
      { label: "Review model", prompt: "Review this Semantic View for missing relationships or metrics." },
      { label: "Help validate", prompt: "Help me validate this Semantic View before publishing." },
    ] : [
      { label: `Explore ${pageTitle}`, prompt: `Help me use ${pageTitle} in LakeSpace.` },
    ],
  });

  const pageDescription = {
    entities: "The things features describe, and the keys that identify them.",
    search: "Search documents and tables by meaning. Results respect your role.",
    semantic: semanticViewId
      ? "Business definitions agents use to answer questions about this data"
      : "Business metrics and dimensions defined once and reused everywhere.",
    features: "Time-based table values saved as reusable inputs for lookups and models.",
  }[tab];

  if (tab === "features") {
    return <>
      <FeatureStorePage epoch={epoch} askAstro={(prompt) => void askAstro(prompt)} />
    </>;
  }

  if (tab === "semantic" && semanticViewId) {
    const detail = semanticDetail.data && !semanticDetail.isError ? { ...semanticDetail.data, id: selectedSemantic } : undefined;
    return (
      <>
        <Header fixed />
        <Main fixed fluid className="p-0">
          <SemanticViewLayout
            tab={semanticTab}
            onTabChange={setSemanticTab}
            view={detail}
            version={currentSemanticVersion}
            header={<SemanticDetailHeader
              view={selectedSemanticView ? { ...selectedSemanticView, id: selectedSemantic } : null}
              tables={currentSemanticVersion?.definition.datasets?.length ?? null}
              actions={currentSemanticVersion ? <>
                {/* Frame 15: Query opens the metric preview; Edit opens the YAML editor. */}
                <ExportOssieButton viewId={selectedSemantic} />
                <Button variant="outline" onClick={() => { setSemanticTab("metrics"); setSemanticInspectorTab("preview"); }}>
                  <Terminal />Query
                </Button>
                <Button onClick={() => { setSemanticEditing(true); setSemanticTab("yaml"); }}><Pencil />Edit</Button>
              </> : null}
            />}
            inspectorTab={semanticInspectorTab}
            onInspectorTabChange={setSemanticInspectorTab}
            editing={semanticEditing}
            onEditingChange={setSemanticEditing}
            onSelectVersion={(version) => {
              setSemanticVersion(version === semanticDetail.data?.active_version ? "" : String(version));
              setSemanticResult(null);
            }}
            status={<>
            {semanticDetail.isPending ? <LoadingOverlay label="Loading Semantic View details" /> : null}
            {semanticDetail.isError ? <div role="alert" className="space-y-2 rounded-xl border border-destructive p-4 text-sm">
              <p>Could not load this Semantic View.</p><Button variant="outline" onClick={() => void semanticDetail.refetch()}>Retry</Button>
            </div> : null}
            </>}
            overview={<div className="flex flex-col gap-4">
              {semanticDetail.data && currentSemanticVersion ? <SemanticViewGlance
                view={{ ...semanticDetail.data, id: selectedSemantic }}
                version={(semanticDetail.data.versions ?? []).find((item) => item.version === semanticDetail.data?.active_version) ?? currentSemanticVersion}
                onNext={() => setSemanticTab("versions")} /> : null}
              <section className="space-y-4 rounded-xl border border-border bg-surface px-4 py-3.5" aria-label="Run a published version">
              <div><h2 className="type-title-section">Explore the numbers</h2>
                <p className="mt-0.5 type-caption text-muted-foreground">Pick a number and how to break it down to see real results from a live version, under your access.</p></div>
              <div className="grid gap-3 md:grid-cols-2">
               <ColumnField label="Numbers" value={semanticMetrics} onChange={setSemanticMetrics}
                 options={semanticMetricNames} multiple />
               <ColumnField label="Break down by" value={semanticDimensions} onChange={setSemanticDimensions}
                 options={semanticDimensionNames} multiple />
               <ColumnField label="Filters" value={semanticNamedFilters}
                 onChange={setSemanticNamedFilters} options={semanticNamedFilterNames} multiple />
              </div>
              <Button disabled={busy || !semanticMetrics && !semanticDimensions ||
                !currentSemanticVersion || !["ACTIVE", "DEPRECATED"].includes(currentSemanticVersion.status)}
               onClick={() => void run(async () => {
               const result = await api.post(`/semantic-views/${encodeURIComponent(selectedSemantic)}/query`,
                 { metrics: splitColumns(semanticMetrics), dimensions: splitColumns(semanticDimensions),
                   named_filters: splitColumns(semanticNamedFilters),
                   version: semanticVersion ? Number(semanticVersion) : null });
               setSemanticResult(result);
             }, "Results ready")}>Show results</Button>
             {currentSemanticVersion && !["ACTIVE", "DEPRECATED"].includes(currentSemanticVersion.status)
               ? <p className="text-sm text-muted-foreground">Results come from a live version. Make this version live, or pick the live version above.</p> : null}
             {semanticResult !== null && <SemanticResultTable result={semanticResult} />}
              </section>
              <details className="rounded-xl border border-border bg-surface px-4 py-3.5">
                <summary className="cursor-pointer type-body-medium">Manage this view</summary>
                <p className="mt-1 type-caption text-muted-foreground">News writes stories from this view&apos;s numbers. Deprecating or deleting a view stops agents from using it.</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  {semanticDetail.data && selectedSemanticView?.status !== "DEPRECATED"
                    ? <NewsSettings view={{ ...semanticDetail.data, id: selectedSemantic }}
                        onChanged={() => void semanticDetail.refetch()} /> : null}
                  {selectedSemanticView?.status !== "DEPRECATED" ? <Button variant="outline" disabled={busy} onClick={() => setConfirmSemanticDeprecate(true)}>Deprecate</Button> : null}
                  <Button variant="destructive" disabled={busy} onClick={() => setConfirmSemanticDrop(true)}>Delete</Button>
                </div>
              </details>
              <ConfirmDialog open={confirmSemanticDeprecate} onOpenChange={setConfirmSemanticDeprecate}
                title="Deprecate Semantic View"
                desc="Agents using this View will stop using it."
                confirmText="Deprecate" destructive isLoading={busy}
                handleConfirm={() => {
                  setConfirmSemanticDeprecate(false);
                  void run(async () => {
                    await api.post(`/semantic-views/${encodeURIComponent(selectedSemantic)}/deprecate`, {});
                    await navigate({ to: "/semantic-views" });
                  }, "Semantic View deprecated");
                }} />
              <ConfirmDialog open={confirmSemanticDrop} onOpenChange={setConfirmSemanticDrop}
                title="Delete Semantic View"
                desc="This removes every version. Agents using this View will stop using it."
                confirmText="Delete" destructive isLoading={busy}
                handleConfirm={() => {
                  setConfirmSemanticDrop(false);
                  void run(async () => {
                    await api.delete(`/semantic-views/${encodeURIComponent(selectedSemantic)}`);
                    await navigate({ to: "/semantic-views" });
                  }, "Semantic View deleted");
                }} />
            </div>}
            tryPanel={semanticDetail.data && currentSemanticVersion ? <>
                <SemanticViewDetailPanel
                  key={`${selectedSemantic}-${currentSemanticVersion.version}`}
                  view={{ ...semanticDetail.data, id: selectedSemantic }}
                  version={currentSemanticVersion}
                  onVersionCreated={(version) => setSemanticVersion(String(version))}
                />
            </> : null}
          />
        </Main>
      </>
    );
  }

  return (
    <>
      <Header fixed />
      <Main scroll>
      <div className="flex w-full flex-col gap-4">
        <PageHeader
          title={pageTitle}
          description={pageDescription}
          actions={<>
            {/* Frames 17-19 have no Ask Astro here; the top bar opens Astro. */}
            {tab === "semantic" && <Button variant="outline" onClick={() => void askAstro(`Help me use ${pageTitle} in LakeSpace.`)}>
              <MessageSquare />Ask Astro
            </Button>}
            {/* Frame 14 draws Ask Astro and New view; importing is a menu action. */}
            {tab === "semantic" && !semanticViewId && <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" aria-label="More actions" aria-expanded={importOpen || undefined}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setImportOpen(true)}><FileUp />Import Ossie YAML…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>}
            {tab === "semantic" ? <Button aria-expanded={createOpen} onClick={() => setCreateOpen(true)}><Plus />New view</Button>
              : <Button aria-expanded={createOpen} onClick={() => setCreateOpen(true)}>
                <Plus />{{ entities: "New entity", search: "New index", features: "New feature view" }[tab]}
              </Button>}
          </>}
        />
        {tab === "entities" && (
          <section className="flex flex-col gap-4" aria-label="Entities">
            <EntitiesList entities={entities.data} loading={entities.isPending} error={entities.isError}
              retry={() => void entities.refetch()} busy={busy}
              onDeprecate={(item) => run(() => api.delete(`/entities/${encodeURIComponent(item.id)}`), "Entity deprecated")} />
            <NewEntityDialog open={createOpen} onOpenChange={setCreateOpen} />
          </section>
        )}

        {tab === "search" && (
          <>
            <AiSearchSection indexes={indexes.data ?? []} loading={indexes.isPending} error={indexes.isError}
              retry={() => void indexes.refetch()} busy={busy} run={run} onCreate={() => setCreateOpen(true)} onDelete={setConfirmSearchDrop} />
            <ConfirmDialog open={Boolean(confirmSearchDrop)} onOpenChange={(open) => {
              if (!open) setConfirmSearchDrop("");
            }} title="Delete search index"
              desc={`Delete ${confirmSearchDrop}? Its indexed records and versions will no longer be searchable.`}
              confirmText="Delete" destructive isLoading={busy}
              handleConfirm={() => {
                const indexName = confirmSearchDrop;
                setConfirmSearchDrop("");
                void run(async () => {
                  await api.delete(`/ai/search/${encodeURIComponent(indexName)}`);
                }, "Search index deleted");
              }} />
            <CreatePanel open={createOpen} onOpenChange={setCreateOpen} title="New search index" className="top-[72px] sm:max-w-[580px]"
              icon={ScanSearch} tone="lake" footerHint={searchSource === "stage" ? hint : undefined}
              description="Splits documents or rows into chunks and makes them searchable by meaning."
              action={<Button disabled={busy || !name.trim() || (searchSource === "table" ? !relation || !keys || !content
                : !stageForm.stage_id || !stageForm.execution_role || !stageForm.file_types.length)}
                onClick={() => void run(() => api.post("/ai/search", searchSource === "stage" ? {
                  name, model_alias: modelAlias || null, stage_source: {
                    stage_id: stageForm.stage_id, prefix: stageForm.prefix.trim(),
                    execution_role: stageForm.execution_role, file_types: stageForm.file_types,
                    schedule: stageForm.refresh === "daily" ? { daily_at: "06:00" }
                      : stageForm.refresh === "hourly" ? { every_minutes: 60 } : null,
                  },
                } : {
                  name, source_relation: relation, key_columns: splitColumns(keys),
                  content_columns: splitColumns(content), filter_columns: splitColumns(filters),
                  model_alias: modelAlias || null,
                }), "Search index created; build queued").then((ok) => { if (ok) setCreateOpen(false); })}>Create index</Button>}>
            <div className="grid gap-3">
              <Field label="Name" value={name} onChange={setName} />
              <fieldset className="flex flex-col gap-1.5"><legend className="mb-1.5 type-caption text-ink-secondary">Source</legend>
                <div className="grid grid-cols-2 gap-2">
                  <StageSourceCard value={stageForm} onChange={setStageForm} selected={searchSource === "stage"} onSelect={() => setSearchSource("stage")} />
                  <button type="button" aria-pressed={searchSource === "table"} onClick={() => setSearchSource("table")}
                    className={cn("rounded-lg border px-3 py-2 text-start", searchSource === "table" && "border-lake bg-selected")}>
                    <span className="block type-body-medium">A table column</span>
                    <span className="type-caption text-muted-foreground">Text column in a table</span>
                  </button>
                </div>
              </fieldset>
              {searchSource === "stage" ? <StageIndexFields value={stageForm} onChange={setStageForm} /> : <div className="grid gap-3 sm:grid-cols-2">
               <RelationField label="Source relation" value={relation}
                 onChange={(next) => {
                   setRelation(next); setKeys(""); setContent(""); setFilters("");
                 }} />
               <ColumnField label="Key columns" value={keys} onChange={setKeys}
                 options={sourceColumnNames} multiple />
               <ColumnField label="Search text columns" value={content} onChange={setContent}
                 options={sourceColumnNames.filter((column) => !splitColumns(keys).includes(column))} multiple />
               <ColumnField label="Filter columns" value={filters} onChange={setFilters}
                 options={sourceColumnNames.filter((column) =>
                   !splitColumns(keys).includes(column) && !splitColumns(content).includes(column))} multiple />
               </div>}
               <div className="flex flex-col gap-1.5"><span className="type-caption text-ink-secondary">Embedding model</span>
                 <SearchableSelect label="Embedding model" options={Object.keys(embeddingModels.data ?? {}).sort()} optionLabels={embeddingModels.data}
                   value={modelAlias} onChange={setModelAlias} emptyLabel="Lexical only"
                   className="h-7 w-full justify-start" />
               </div>
              {searchSource === "stage" && <p className="rounded-lg border border-border bg-subtle px-3 py-2 type-caption">Results follow each file’s access. People only find text from files their role can read.</p>}
            </div>
            </CreatePanel>
          </>
        )}

        {tab === "semantic" && !semanticViewId && <NewSemanticViewDialog open={createOpen} onOpenChange={setCreateOpen} />}
        {tab === "semantic" && !semanticViewId && <ImportOssieDialog open={importOpen} onOpenChange={setImportOpen} />}
        {tab === "semantic" && !semanticViewId && <SemanticViewsList views={semantic.data}
          loading={semantic.isPending} error={semantic.isError} retry={() => void semantic.refetch()}
          onSelected={(view) => publishEvent({ source: "user", type: "entity_selected", payload: { entityId: view.id, entityType: "semantic_view" } })} />}

      </div>
      </Main>
    </>
  );
}

/** Frame 15 header: back, icon tile, name with its status, owner line, actions. */
function SemanticDetailHeader({ view, tables, actions }: {
  view: SemanticView | null; tables: number | null; actions: React.ReactNode;
}) {
  const deprecated = view?.status === "DEPRECATED";
  const meta = view ? [
    `Owner ${view.owner_name}`,
    tables !== null ? `${tables} table${tables === 1 ? "" : "s"}` : null,
    view.active_version ? `version ${view.active_version}` : "not published",
  ].filter(Boolean).join(" · ") : "";
  return <div className="flex flex-wrap items-center gap-2.5">
    <Button variant="outline" size="icon-sm" asChild>
      <Link to="/semantic-views" aria-label="All Semantic Views"><ChevronLeft /></Link>
    </Button>
    <IconTile icon={Layers} tone={view && !deprecated && view.active_version ? "lake" : "slate"} />
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="truncate type-title-page text-foreground">{view?.name ?? "Semantic View"}</h1>
        {view ? <StatusBadge tone={deprecated || !view.active_version ? "neutral" : "success"}>
          {deprecated ? "Deprecated" : view.active_version ? "Published" : "Draft"}
        </StatusBadge> : null}
      </div>
      {meta ? <p className="truncate type-caption text-muted-foreground">{meta}</p> : null}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
  </div>;
}

function Field({ label, value, onChange, placeholder }: {
  label: string; value: string; onChange: (value: string) => void; placeholder?: string;
}) {
  return <label className="flex flex-col gap-1.5">
    <span className="type-caption text-ink-secondary">{label}</span>
    <Input value={value} placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)} />
  </label>;
}


/**
 * The create dialog the page header button opens (17b New index, 18a New
 * entity, 19c New feature view): a dialog with an icon tile, the form, and
 * Cancel plus the create action in the footer. `className` sets each frame's
 * width and top offset.
 */
function CreatePanel({ open, onOpenChange, title, description, icon, tone, action, className, footerHint, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
  icon: LucideIcon; tone: TileTone; action: React.ReactNode; className?: string; footerHint?: string; children: React.ReactNode;
}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent placement="top" className={cn("flex max-h-[calc(100vh-144px)] flex-col sm:max-w-[560px]", className)}>
      <DialogHeader className="shrink-0 flex-row items-center gap-2.5">
        <IconTile icon={icon} tone={tone} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </div>
      </DialogHeader>
      <div className="-mx-5 min-h-0 flex-1 overflow-y-auto px-5 py-1">{children}</div>
      <DialogFooter className="shrink-0">
        {footerHint && <span className="me-auto self-center type-caption text-muted-foreground">{footerHint}</span>}
        <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
        {action}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
