import { NewsSettings } from "./news-settings";
import { useAuthStore } from '@/stores/auth-store';
import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Boxes, ChevronLeft, Pencil, Database, FileText, Fingerprint, KeyRound, Layers, MessageSquare, Plus, ScanSearch, Search, Table2, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { useNevaSurface } from "@/features/assistant/neva-surface-hook";
import { defineNevaCapability } from "@/features/assistant/surface-registry";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { metadataApi } from "@/features/agents/metadata-api";
import { ColumnField, RelationField } from "./metadata-fields";
import { useRelationColumns } from "./use-relation-columns";
import { DefinitionDetail, SemanticViewDetailPanel } from "./semantic-view-detail";
import { SemanticViewLayout } from "./semantic-view-layout";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SemanticResultTable, SemanticViewGlance, ValidationSummary, versionStatusWord } from "./semantic-view-glance";
import { StateBadge } from "@/components/ui/status-badge";
import { type SemanticDefinition, type SemanticView, type SemanticVersion } from "./semantic-views-api";
import { LoadingOverlay } from "@/components/ui/loading-overlay";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/ui/status-badge";
import { ContextChip, IconTile, InlineStat, ListRow, ListRows, SectionHeading, SegmentedFilter, SkeletonListRows, toneFor, type TileTone } from "./lake-kit";

type Entity = {
  id: string;
  name: string;
  relation: string;
  key_columns: string[];
};
type SearchIndex = {
  name: string;
  source_relation: string;
  model_alias: string | null;
  active_version: number | null;
  status: string;
};
type FeatureView = {
  name: string;
  entity_id: string;
  active_version: number | null;
  status: string;
};
type FeatureGroup = {
  name: string;
  entity_id: string;
  active_version: number | null;
  status: string;
};
type SearchHit = { source_key: string; content: string; score: number };
type SearchResult = { hits: SearchHit[]; version: number; mode: string };
type Detail = { versions: { version: number; build_status: string }[] };

const splitColumns = (value: string) =>
  value.split(",").map((part) => part.trim()).filter(Boolean);

function editableSemanticDefinition(definition: SemanticDefinition): string {
  const expression = (value: string | object | undefined) =>
    typeof value === "string" ? { dialects: [{ dialect: "ANSI_SQL", expression: value }] } : value;
  return JSON.stringify({
    ...definition,
    datasets: definition.datasets?.map((dataset) => ({
      ...dataset,
      fields: dataset.fields?.map((field) => ({
        ...field, expression: expression(field.expression),
      })),
    })),
    metrics: definition.metrics?.map((metric) => ({
      ...metric, expression: expression(metric.expression),
    })),
  }, null, 2);
}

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
  const [semanticDatabase, setSemanticDatabase] = useState("");
  const [keys, setKeys] = useState("");
  const [content, setContent] = useState("");
  const [filters, setFilters] = useState("");
  const [modelAlias, setModelAlias] = useState("");
  const [selectedEntity, setSelectedEntity] = useState("");
  const [timestamp, setTimestamp] = useState("");
  const [definition, setDefinition] = useState("");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"LEXICAL" | "SEMANTIC" | "HYBRID">("HYBRID");
  const [selectedSearch, setSelectedSearch] = useState("");
  const [confirmSearchDrop, setConfirmSearchDrop] = useState("");
  const selectedSemantic = semanticViewId ?? "";
  const [semanticDraft, setSemanticDraft] = useState("");
  const [editDefinitionOpen, setEditDefinitionOpen] = useState(false);
  const [semanticVersion, setSemanticVersion] = useState("");
  const [semanticTab, setSemanticTab] = useState("metrics");
  const [semanticMetrics, setSemanticMetrics] = useState("");
  const [semanticDimensions, setSemanticDimensions] = useState("");
  const [semanticNamedFilters, setSemanticNamedFilters] = useState("");
  const [acknowledgeRegressions, setAcknowledgeRegressions] = useState(false);
  const [confirmSemanticDeprecate, setConfirmSemanticDeprecate] = useState(false);
  const [confirmSemanticDrop, setConfirmSemanticDrop] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState("");
  const [lookupValues, setLookupValues] = useState<Record<string, string>>({});
  const [selectedFeatureView, setSelectedFeatureView] = useState("");
  const [readyFeature, setReadyFeature] = useState<{ name: string; version: number } | null>(null);
  const [labelRelation, setLabelRelation] = useState("");
  const [labelTimestamp, setLabelTimestamp] = useState("");
  const [targetColumn, setTargetColumn] = useState("");
  const [modelName, setModelName] = useState("");
  const [modelType, setModelType] = useState<"classification" | "regression">("classification");
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null);
  const [featureResult, setFeatureResult] = useState<unknown>(null);
  const [semanticResult, setSemanticResult] = useState<unknown>(null);
  const [viewSearch, setViewSearch] = useState("");
  const [viewFilter, setViewFilter] = useState<"all" | "published" | "drafts">("all");

  const entities = useQuery({
    queryKey: ["intelligence", "entities", epoch],
    queryFn: () => api.get<Entity[]>("/entities"),
    enabled: tab === "entities" || tab === "features",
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
  const views = useQuery({
    queryKey: ["intelligence", "feature-views", epoch],
    queryFn: () => api.get<FeatureView[]>("/features/views"),
    enabled: tab === "features",
  });
  const groups = useQuery({
    queryKey: ["intelligence", "feature-groups", epoch],
    queryFn: () => api.get<FeatureGroup[]>("/features/groups"),
    enabled: tab === "features",
  });
  const searchDetail = useQuery({
    queryKey: ["intelligence", "search", selectedSearch, epoch],
    queryFn: () => api.get<Detail>(`/ai/search/${encodeURIComponent(selectedSearch)}`),
    enabled: tab === "search" && Boolean(selectedSearch),
  });
  const semanticDetail = useQuery({
    queryKey: ["intelligence", "semantic", selectedSemantic, epoch],
    queryFn: () => api.get<SemanticView & { versions: SemanticVersion[] }>(
      `/semantic-views/${encodeURIComponent(selectedSemantic)}`,
    ),
    enabled: tab === "semantic" && Boolean(selectedSemantic),
  });
  const databases = useQuery({
    queryKey: ["intelligence", "databases", epoch],
    queryFn: () => metadataApi.listDatabases(true),
    enabled: tab === "semantic",
  });
  const embeddingModels = useQuery({
    queryKey: ["intelligence", "embedding-models", epoch],
    enabled: tab === "search",
    queryFn: async () => {
      const providers = await api.get<{ providers: { id: string }[] }>("/ai/providers");
      const lists = await Promise.all(providers.providers.map((provider) =>
        api.get<{ models: { type: string; logical_alias: string | null; is_active: boolean }[] }>(
          `/ai/providers/${encodeURIComponent(provider.id)}/models`,
        ),
      ));
      return lists.flatMap((list) => list.models)
        .filter((model) => model.type === "embedding" && model.is_active && model.logical_alias)
        .map((model) => model.logical_alias as string).sort();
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

  const entity = (entities.data ?? []).find((item) => item.id === selectedEntity);
  const selectedSearchIndex = (indexes.data ?? []).find((item) => item.name === selectedSearch);
  const group = (groups.data ?? []).find((item) => item.name === selectedGroup);
  const groupEntity = (entities.data ?? []).find((item) => item.id === group?.entity_id);
  const sourceColumns = useRelationColumns(relation);
  const entityColumns = useRelationColumns(entity?.relation ?? "");
  const labelColumns = useRelationColumns(labelRelation);
  const sourceColumnNames = sourceColumns.data?.columns.map((column) => column.name) ?? [];
  const entityColumnNames = entityColumns.data?.columns.map((column) => column.name) ?? [];
  const labelColumnNames = labelColumns.data?.columns.map((column) => column.name) ?? [];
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
  const shownViews = useMemo(() => {
    const term = viewSearch.trim().toLowerCase();
    return (semantic.data ?? []).filter((item) => {
      if (viewFilter === "published" && (item.status === "DEPRECATED" || !item.active_version)) return false;
      if (viewFilter === "drafts" && (item.status === "DEPRECATED" || item.active_version)) return false;
      return !term || item.name.toLowerCase().includes(term) || (item.database_name ?? "").toLowerCase().includes(term);
    });
  }, [semantic.data, viewSearch, viewFilter]);
  // The create form belongs to one section; opening it on one page leaves the others collapsed.
  const [createFor, setCreateFor] = useState("");
  const createOpen = createFor === tab;
  const setCreateOpen = (open: boolean) => setCreateFor(open ? tab : "");
  const pageTitle = tab === "features" ? "Feature Store" : tab === "semantic"
    ? semanticViewId ? selectedSemanticView?.name ?? "Semantic View" : "Semantic Views"
    : tab === "search" ? "AI Search" : "Entities";
  const { askNeva, publishEvent } = useNevaSurface({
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
      defineNevaCapability({
        name: "tab.open", risk: "safe", mayChangeSurface: true,
        argsSchema: z.object({ tab: z.enum(["entities", "search", "semantic", "features"]) }),
        execute: ({ tab: next }) => navigate({ to: {
          entities: "/entities", search: "/ai-search",
          semantic: "/semantic-views", features: "/feature-store",
        }[next] }),
      }),
      defineNevaCapability({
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
      defineNevaCapability({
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
    entities: "The records features describe, and the keys that identify them.",
    search: "Search table records by their text or meaning. Results respect your role.",
    semantic: semanticViewId
      ? "Business definitions agents use to answer questions about this data"
      : "Business metrics and dimensions defined once and reused everywhere.",
    features: "Time-based table values saved as reusable inputs for lookups and models.",
  }[tab];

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
              actions={<>
                {semanticDetail.data && selectedSemanticView?.status !== "DEPRECATED"
                  ? <NewsSettings view={{ ...semanticDetail.data, id: selectedSemantic }}
                      onChanged={() => void semanticDetail.refetch()} /> : null}
                <Button variant="outline" onClick={() => void askNeva("Explain this Semantic View and suggest any missing relationships.")}>
                  <MessageSquare />Ask Astro
                </Button>
                {currentSemanticVersion ? <Button onClick={() => {
                  const legacy = currentSemanticVersion.validation?.migration?.raw_definition_preserved;
                  setSemanticDraft(legacy
                    ? JSON.stringify(currentSemanticVersion.validation?.migration?.raw_definition ?? currentSemanticVersion.definition, null, 2)
                    : editableSemanticDefinition(currentSemanticVersion.definition));
                  setEditDefinitionOpen(true);
                  setSemanticTab("definition");
                }}><Pencil />Edit</Button> : null}
              </>}
            />}
            versionSelect={semanticDetail.data ? <Select value={semanticVersion || "current"}
              onValueChange={(value) => {
                setSemanticVersion(value === "current" ? "" : value);
                setSemanticResult(null);
              }}>
              <SelectTrigger size="sm" aria-label="Semantic query version" className="w-auto shrink-0 gap-1.5">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="current">{semanticDetail.data.active_version ? "Live version" : "Latest version"}</SelectItem>
                {semanticDetail.data.versions.map((item) =>
                  <SelectItem key={item.version} value={String(item.version)}>v{item.version} · {versionStatusWord(item.status, semanticDetail.data?.status === "DEPRECATED")}</SelectItem>)}
              </SelectContent>
            </Select> : null}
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
                <p className="mt-1 type-caption text-muted-foreground">Deprecating or deleting a view stops agents from using it.</p>
                <div className="mt-4 flex flex-wrap gap-2">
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
            definitionPanel={semanticDetail.data && currentSemanticVersion ? <div className="flex flex-col gap-4">
              <details open={editDefinitionOpen}
                onToggle={(event) => setEditDefinitionOpen(event.currentTarget.open)}
                className="space-y-3 rounded-xl border border-border px-4 py-3.5">
                <summary className="cursor-pointer type-body-medium">Edit definition directly (advanced)</summary>
                <p className="text-sm text-muted-foreground">Use an existing version as a draft above, or paste an Ossie YAML or JSON definition. This creates a new version for validation.</p>
                <label className="block space-y-1 text-sm">New version definition (Ossie YAML or JSON)
                  <Textarea rows={9} value={semanticDraft}
                    onChange={(event) => setSemanticDraft(event.target.value)} />
                </label>
                <Button disabled={busy || !semanticDraft.trim()} onClick={() => void run(
                  () => api.post(`/semantic-views/${encodeURIComponent(selectedSemantic)}/versions`,
                    { definition: semanticDraft }), "Draft version created")}>Add version</Button>
              </details>
              <DefinitionDetail view={{ ...semanticDetail.data, id: selectedSemantic }} version={currentSemanticVersion} />
            </div> : null}
            versionsPanel={semanticDetail.data ? <>
<section id="semantic-versions" className="space-y-4" aria-label="Version history">
                <div><h2 className="type-title-section">Versions</h2>
                  <p className="mt-0.5 type-caption text-muted-foreground">Every change is saved as a new version. Check a draft, then make it live so agents use it.</p></div>
              {semanticDetail.data && semanticDetail.data.versions.length === 0 ? <p className="text-sm text-muted-foreground">No versions saved for this View.</p> : null}
              {(() => {
                const all = semanticDetail.data?.versions ?? [];
                const retired = semanticDetail.data?.status === "DEPRECATED";
                // Replaced versions are history; the live one and any newer drafts are what matter.
                const current = all.filter((version) => version.status !== "DEPRECATED" || version.version === semanticDetail.data?.active_version);
                const older = all.filter((version) => !current.includes(version));
                const when = (value: string | null | undefined) => value
                  ? new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
                const row = (version: (typeof all)[number]) => {
                  const legacy = version.validation?.migration?.raw_definition_preserved;
                  const live = version.version === semanticDetail.data?.active_version;
                  const meta = live
                    ? ["Used by agents", when(version.activated_at) && `since ${when(version.activated_at)}`].filter(Boolean).join(" ")
                    : when(version.created_at) ? `Saved ${when(version.created_at)}` : "";
                  return <li key={version.version} className="space-y-3 py-4 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <span className="w-8 font-mono text-sm tabular-nums">v{version.version}</span>
                    <StateBadge status={version.status === "ACTIVE" ? "active" : version.status === "VALIDATED" ? "verified" : version.status === "DRAFT" ? "draft" : "inactive"}>
                      {versionStatusWord(version.status, retired)}</StateBadge>
                    {meta ? <span className="text-sm text-muted-foreground">{meta}</span> : null}
                    <div className="ml-auto flex flex-wrap gap-2">
                   <Button variant="ghost" size="sm" onClick={() => {
                     setSemanticDraft(legacy
                       ? JSON.stringify(version.validation?.migration?.raw_definition ?? version.definition, null, 2)
                       : editableSemanticDefinition(version.definition));
                     setEditDefinitionOpen(true);
                     setSemanticTab("definition");
                   }}>
                     {legacy ? "Copy original to editor" : "Use as draft"}
                   </Button>
                   {version.status === "DRAFT" && !legacy && <Button variant="outline" size="sm" disabled={busy}
                     onClick={() => void run(() => api.post(
                       `/semantic-views/${encodeURIComponent(selectedSemantic)}/versions/${version.version}/validate`,
                     ), "Check complete")}>Check</Button>}
                   {version.status === "VALIDATED" && <Button size="sm" disabled={busy ||
                     Boolean(version.validation?.regression && version.validation.regression.changed > 0 && !acknowledgeRegressions)}
                     onClick={() => void run(() => api.post(
                       `/semantic-views/${encodeURIComponent(selectedSemantic)}/versions/${version.version}/publish`,
                       { acknowledge_regressions: acknowledgeRegressions },
                      ), "Version is live. Verify agent access again before running bound agents.")}>Make live</Button>}
                    </div>
                  </div>
                  {legacy ? <p className="rounded-md border border-warning bg-warning/10 px-3 py-2 text-sm sm:ms-11">Legacy format: add a supported Ossie 0.1.1 version. This imported version is for review only.</p> : null}
                  {version.validation && version.status !== "DEPRECATED" && !legacy ? <div className="rounded-md bg-muted/60 px-3 py-2.5 sm:ms-11">
                    <ValidationSummary validation={version.validation}
                      acknowledged={acknowledgeRegressions} onAcknowledge={setAcknowledgeRegressions} />
                  </div> : null}
                </li>;
                };
                return <>
                  <ul className="divide-y">{current.map(row)}</ul>
                  {older.length ? <details className="border-t pt-3 text-sm">
                    <summary className="cursor-pointer text-muted-foreground">Older versions ({older.length})</summary>
                    <ul className="mt-3 divide-y">{older.map(row)}</ul>
                  </details> : null}
                </>;
              })()}
              </section>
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
            <Button variant="outline" onClick={() => void askNeva(`Help me use ${pageTitle} in LakeSpace.`)}>
              <MessageSquare />Ask Astro
            </Button>
            {tab === "semantic" ? <Button asChild><Link to="/semantic-views/builder"><Plus />New view</Link></Button>
              : <Button aria-expanded={createOpen} onClick={() => setCreateOpen(true)}>
                <Plus />{{ entities: "New entity", search: "New index", features: "New feature view" }[tab]}
              </Button>}
          </>}
        />
        {tab === "entities" && (
          <section className="flex flex-col gap-4" aria-label="Entities">
            <ObjectList loading={entities.isPending} error={entities.isError} loadingLabel="Loading entities"
              errorLabel="Could not load entities."
              empty="No entities yet. Click New entity, then choose a source table and its unique key." retry={() => void entities.refetch()}>
              {(entities.data ?? []).map((item) => (
                <li key={item.id} className={ROW}>
                  <IconTile icon={Fingerprint} tone={toneFor(item.id)} />
                  <div className="flex min-w-0 flex-1 flex-col md:max-w-[280px]">
                    <span className="truncate type-body-medium">{item.name}</span>
                    <span className="truncate type-caption text-muted-foreground">{item.relation}</span>
                  </div>
                  <div className="hidden min-w-0 flex-1 lg:flex">
                    <ContextChip icon={KeyRound} label="Key" value={item.key_columns.join(", ")} />
                  </div>
                  <Button variant="ghost" size="sm" className="ms-auto" disabled={busy} onClick={() => void run(
                    () => api.delete(`/entities/${encodeURIComponent(item.id)}`),
                    "Entity deprecated")}>Deprecate</Button>
                </li>
              ))}
            </ObjectList>
            <CreatePanel open={createOpen} onOpenChange={setCreateOpen} title="New entity" className="top-[110px] sm:max-w-[500px]"
              icon={Fingerprint} tone="lake"
              description="An entity tells LakeSpace which column uniquely identifies a customer, order, or other record. Feature Store uses that key to find the right values."
              action={<Button disabled={busy || !name || !relation || !keys} onClick={() => void run(
                () => api.post("/entities", {
                  name, relation,
                  database: relation.split(".")[relation.split(".").length - 2],
                  key_columns: splitColumns(keys),
                }), "Entity created").then((ok) => { if (ok) setCreateOpen(false); })}>Create entity</Button>}>
              <div className="grid gap-3 md:grid-cols-2">
                <Field label="Entity name" value={name} onChange={setName} />
                <RelationField label="Source relation" value={relation}
                  onChange={(next) => { setRelation(next); setKeys("") }} />
                <ColumnField label="Unique key columns" value={keys} onChange={setKeys}
                  options={sourceColumnNames} multiple />
              </div>
            </CreatePanel>
          </section>
        )}

        {tab === "search" && (
          <section className="flex flex-col gap-4" aria-label="AI Search">
            {selectedSearch && <div className="flex flex-col gap-3" aria-label={`Search ${selectedSearch}`} role="group">
              <div className="flex min-h-11 flex-wrap items-center gap-2 rounded-xl border border-border bg-surface py-1.5 ps-3.5 pe-2">
                <Search aria-hidden className="size-4 text-muted-foreground" />
                <Input aria-label="Search query" placeholder="Enter words or a question" value={query}
                  className="h-7 min-w-40 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
                  onChange={(event) => setQuery(event.target.value)} />
                <span className="type-caption text-muted-foreground">{selectedSearch}</span>
                <select aria-label="Search mode" value={mode}
                  onChange={(event) => setMode(event.target.value as typeof mode)}
                  className="h-7 rounded-md border border-input bg-surface px-2 text-sm">
                  <option value="HYBRID" disabled={!selectedSearchIndex?.model_alias}>Hybrid (text + meaning)</option>
                  <option value="LEXICAL">Text match</option>
                  <option value="SEMANTIC" disabled={!selectedSearchIndex?.model_alias}>Meaning match</option>
                </select>
                <Button size="sm" disabled={busy || !query.trim() || !selectedSearchIndex?.active_version} onClick={() => void run(async () => {
                  const result = await api.post<SearchResult>(
                    `/ai/search/${encodeURIComponent(selectedSearch)}/query`,
                    { query, mode },
                  );
                  setSearchResult(result);
                }, "Search complete")}>Search</Button>
              </div>
              <p className="type-caption text-muted-foreground">Searches return records from the source table. Hybrid combines text and meaning when an embedding model is available.</p>
              {!selectedSearchIndex?.active_version && <p role="status" className="rounded-lg bg-subtle px-3 py-2 text-sm">This index has no active version yet. Wait for the build or activate a ready version below.</p>}
              {searchResult && (searchResult.hits.length ? <ul className="flex flex-col gap-1.5" aria-label="Search results">
                {searchResult.hits.map((hit) => <li key={hit.source_key} className="flex gap-2.5 rounded-xl border border-border bg-surface px-4 py-3">
                  <FileText aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <p className="text-sm">{hit.content}</p>
                    <p className="font-mono text-xs text-muted-foreground">{hit.source_key}</p>
                  </div>
                  <Badge variant="secondary" className="shrink-0 tabular-nums">Match {hit.score.toFixed(2)}</Badge>
                </li>)}
              </ul> : <p role="status" className="rounded-lg bg-subtle px-3 py-2 text-sm">No matching records. Try another term or search mode.</p>)}
              {(searchDetail.data?.versions ?? []).length ? <div className="flex flex-col divide-y divide-border rounded-xl border border-border">
                {(searchDetail.data?.versions ?? []).map((version) =>
                <div key={version.version} className="flex min-h-[34px] items-center justify-between gap-2 px-3 py-1 text-sm">
                  <span className="flex items-center gap-2">Version {version.version} <StateBadge status={version.build_status} /></span>
                  {version.build_status === "READY" && <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => void run(() => api.post(
                      `/ai/search/${encodeURIComponent(selectedSearch)}/versions/${version.version}/activate`,
                    ), "Search version activated")}>Activate</Button>}
                  {version.build_status === "FAILED" && <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => void run(() => api.post(
                      `/ai/search/${encodeURIComponent(selectedSearch)}/versions/${version.version}/retry`,
                    ), "Build retry queued")}>Retry</Button>}
                </div>)}
              </div> : null}
            </div>}
            <SectionHeading title="Indexes" count={indexes.data?.length}
              description={selectedSearch ? undefined : "Select an index to search it or check its build status."} />
            <ObjectList loading={indexes.isPending} error={indexes.isError} loadingLabel="Loading indexes"
              errorLabel="Could not load search indexes."
              empty="No search indexes yet. Click New index to create one from a table."
              retry={() => void indexes.refetch()}>
              {(indexes.data ?? []).map((item) => (
                <li key={item.name} className={ROW} data-selected={selectedSearch === item.name ? "true" : undefined}>
                  <IconTile icon={ScanSearch} tone={toneFor(item.name)} />
                  <button className="flex min-w-0 flex-1 flex-col rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    aria-current={selectedSearch === item.name ? "true" : undefined}
                    onClick={() => {
                      // An index built without an embedding model answers text matches only.
                      setSelectedSearch(item.name); setSearchResult(null);
                      setMode(item.model_alias ? "HYBRID" : "LEXICAL");
                    }}>
                    <span className="truncate type-body-medium">{item.name}</span>
                    <span className="truncate type-caption text-muted-foreground">{item.source_relation} · {item.active_version ? `version ${item.active_version}` : "no active version"}</span>
                  </button>
                  <div className="hidden w-[180px] lg:block">
                    <InlineStat label="Embedding model" value={item.model_alias ?? "Text match only"} />
                  </div>
                  <div className="ms-auto flex items-center gap-2">
                    <StateBadge status={item.status} />
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(
                      () => api.post(`/ai/search/${encodeURIComponent(item.name)}/rebuild`, {}),
                      "Rebuild queued")}>Rebuild</Button>
                    <Button size="sm" variant="ghost" className="text-destructive" disabled={busy}
                      onClick={() => setConfirmSearchDrop(item.name)}>Delete</Button>
                  </div>
                </li>
              ))}
            </ObjectList>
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
                  if (selectedSearch === indexName) { setSelectedSearch(""); setSearchResult(null); }
                }, "Search index deleted");
              }} />
            <CreatePanel open={createOpen} onOpenChange={setCreateOpen} title="New search index" className="top-[72px] sm:max-w-[580px]"
              icon={ScanSearch} tone="lake"
              description="Choose a table, its unique key, and the columns containing searchable text. Filter columns and an embedding model are optional."
              action={<Button disabled={busy || !name || !relation || !keys || !content}
                onClick={() => void run(() => api.post("/ai/search", {
                  name, source_relation: relation, key_columns: splitColumns(keys),
                  content_columns: splitColumns(content), filter_columns: splitColumns(filters),
                  model_alias: modelAlias || null,
                }), "Search index created; build queued").then((ok) => { if (ok) setCreateOpen(false); })}>Create search index</Button>}>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Index name" value={name} onChange={setName} />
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
               <div className="space-y-1 text-sm"><span>Embedding model</span>
                 <SearchableSelect label="Embedding model" options={embeddingModels.data ?? []}
                   value={modelAlias} onChange={setModelAlias} emptyLabel="Lexical only"
                   className="h-7 w-full justify-start" />
               </div>
            </div>
            </CreatePanel>
          </section>
        )}

        {tab === "semantic" && !semanticViewId && <section className="flex flex-col gap-4" aria-label="Semantic Views">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search aria-hidden="true" className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input aria-label="Search views" placeholder="Search views" className="h-[26px] w-[220px] ps-7"
                value={viewSearch} onChange={(event) => setViewSearch(event.target.value)} />
            </div>
            <SegmentedFilter label="Show views" value={viewFilter} onChange={setViewFilter} items={[
              { value: "all", label: "All", count: (semantic.data ?? []).length },
              { value: "published", label: "Published", count: (semantic.data ?? []).filter((item) => item.status !== "DEPRECATED" && item.active_version).length },
              { value: "drafts", label: "Drafts", count: (semantic.data ?? []).filter((item) => item.status !== "DEPRECATED" && !item.active_version).length },
            ]} />
          </div>
          {semantic.isPending ? <SkeletonListRows count={5} label="Loading Semantic Views" />
            : semantic.isError ? <div role="alert" className="flex items-center gap-2 rounded-lg bg-status-danger-bg px-3 py-2.5 type-body text-ink-secondary">
                Could not load Semantic Views.<Button variant="outline" size="sm" onClick={() => void semantic.refetch()}>Retry</Button>
              </div>
            : (semantic.data ?? []).length === 0 ? <EmptyState icon={Layers} title="No Semantic Views yet"
                description="Click New view to build one visually." />
            : shownViews.length === 0 ? <EmptyState icon={Search} title="No views match" description="Change the search or the filter to see more views." />
            : <ListRows role="list" aria-label="Your views">
              {shownViews.map((item) => {
                const deprecated = item.status === "DEPRECATED";
                return <ListRow key={item.id} role="listitem"
                  onClick={() => {
                    publishEvent({ source: "user", type: "entity_selected", payload: { entityId: item.id, entityType: "semantic_view" } });
                    void navigate({ to: "/semantic-views/$viewId", params: { viewId: item.id } });
                  }}
                  tile={<IconTile icon={Layers} tone={deprecated || !item.active_version ? "slate" : toneFor(item.id)} />}
                  name={<Link to="/semantic-views/$viewId" params={{ viewId: item.id }}
                    className="rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    onClick={(event) => {
                      event.stopPropagation();
                      publishEvent({ source: "user", type: "entity_selected", payload: { entityId: item.id, entityType: "semantic_view" } });
                    }}>{item.name}</Link>}
                  description={item.catalog_name && item.catalog_name !== "default_catalog" ? `${item.catalog_name}.${item.database_name}` : undefined}
                  chip={<ContextChip icon={Database} label="Database" value={item.database_name || "No database"} />}
                  stats={[
                    { label: "Version", value: item.active_version ? `v${item.active_version}` : "—" },
                    { label: "Owner", value: item.owner_name },
                    { label: "Updated", value: new Date(item.updated_at).toLocaleDateString(undefined, { month: "short", day: "2-digit" }) },
                  ]}
                  statWidth={80}
                  end={<StatusBadge tone={deprecated || !item.active_version ? "neutral" : "success"}>
                    {deprecated ? "Deprecated" : item.active_version ? "Published" : "Draft"}
                  </StatusBadge>}
                />;
              })}
            </ListRows>}
          <details className="rounded-xl border border-border px-4 py-3.5">
            <summary className="cursor-pointer type-title-section">Import a definition (advanced)</summary>
            <p className="mb-4 mt-2 type-caption text-muted-foreground">If you already have an Ossie YAML or JSON definition, paste it here. For a first view, use the visual builder above.</p>
            <div className="grid gap-3 md:grid-cols-2">
            <Field label="View name" value={name} onChange={setName} />
             <div className="space-y-1 text-sm"><span>Database</span>
               <SearchableSelect label="Semantic View database" options={databases.data ?? []}
                 value={semanticDatabase} onChange={setSemanticDatabase}
                 allowEmpty={false} emptyLabel="Choose database"
                 className="h-7 w-full justify-start" />
             </div>
             <label className="space-y-1 text-sm md:col-span-2">Ossie definition (YAML or JSON)
              <Textarea rows={9} value={definition}
                onChange={(event) => setDefinition(event.target.value)} />
            </label>
             <Button disabled={busy || !name || !semanticDatabase || !definition}
               onClick={() => void run(() => api.post("/semantic-views", {
                 name, database: semanticDatabase, definition,
              }), "Semantic View created")}>Create draft</Button>
            </div>
          </details>
        </section>}

        {tab === "features" && <section className="flex flex-col gap-4" aria-label="Feature Store">
          {entities.data?.length === 0 && <p role="status" className="rounded-lg bg-subtle px-3 py-2 text-sm">No entities found. <Link className="underline underline-offset-2" to="/entities">Create an entity</Link> before making a Feature View.</p>}
          <SectionHeading title="Feature views" count={views.data?.length}
            description="Values saved from a table at a point in time. Refresh a view, then activate the new version." />
          <ObjectList loading={views.isPending} error={views.isError} loadingLabel="Loading Feature Views"
            errorLabel="Could not load Feature Views."
            empty="No Feature Views yet. Click New feature view to save time-based values." retry={() => void views.refetch()}>
            {(views.data ?? []).map((item) => <li key={item.name} className={ROW}>
              <IconTile icon={Table2} tone={toneFor(item.name)} />
              <div className="flex min-w-0 flex-1 flex-col md:max-w-[280px]">
                <span className="truncate type-body-medium">{item.name}</span>
                <span className="truncate type-caption text-muted-foreground">{item.active_version ? `Version ${item.active_version}` : "No active version"}</span>
              </div>
              <div className="hidden min-w-0 flex-1 lg:flex">
                <ContextChip icon={Fingerprint} label="Entity"
                  value={(entities.data ?? []).find((candidate) => candidate.id === item.entity_id)?.name ?? item.entity_id} />
              </div>
              <div className="ms-auto flex flex-wrap items-center gap-2">
                <StateBadge status={item.status} />
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
                  const result = await api.post<{ version: number }>(
                    `/features/views/${encodeURIComponent(item.name)}/refresh`,
                  );
                  setReadyFeature({ name: item.name, version: result.version });
                }, "Feature version materialized")}>Refresh</Button>
                {readyFeature?.name === item.name && <Button size="sm" variant="outline" disabled={busy}
                  onClick={() => void run(async () => {
                    await api.post(
                      `/features/views/${encodeURIComponent(item.name)}/versions/${readyFeature.version}/activate`,
                    );
                    setReadyFeature(null);
                  }, "Feature version activated")}>Activate v{readyFeature.version}</Button>}
              </div>
            </li>)}
          </ObjectList>
          <CreatePanel open={createOpen} onOpenChange={setCreateOpen} title="New feature view" className="sm:max-w-[680px]"
            icon={Layers} tone="teal"
            description="Choose the entity first. LakeSpace will show columns from its source table. A Feature Group then combines active views so you can look up values or train a model."
            action={<Button disabled={busy || !name || !entity || !timestamp || !content}
              onClick={() => void run(() => api.post("/features/views", {
                name, entity_id: entity?.id, source_relation: entity?.relation,
                event_timestamp: timestamp, feature_columns: splitColumns(content),
              }), "Feature View materialized").then((ok) => { if (ok) setCreateOpen(false); })}>Create Feature View</Button>}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Feature View name" value={name} onChange={setName} />
            <label className="space-y-1 text-sm">Entity for new view
              <select aria-label="Entity for new view" value={selectedEntity}
                onChange={(event) => { setSelectedEntity(event.target.value); setSelectedFeatureView(""); }}
                className="flex h-7 w-full rounded-md border border-input bg-surface px-2 text-sm">
                <option value="">Choose an entity</option>
                {(entities.data ?? []).map((item) => <option value={item.id} key={item.id}>
                  {item.name}</option>)}
              </select>
            </label>
             <ColumnField label="Event timestamp column" value={timestamp}
               onChange={setTimestamp} options={entityColumnNames} />
             <ColumnField label="Feature columns" value={content} onChange={setContent}
               options={entityColumnNames.filter((column) =>
                 column !== timestamp && !entity?.key_columns.includes(column))} multiple />
          </div>
          </CreatePanel>
          <SectionHeading title="Feature groups" count={groups.data?.length}
            description="Active views combined for one entity. Select a group to look up values or train a model." />
          <ObjectList loading={groups.isPending} error={groups.isError} loadingLabel="Loading Feature Groups"
            errorLabel="Could not load Feature Groups."
            empty="No Feature Groups yet. Activate a Feature View, then create a group below." retry={() => void groups.refetch()}>
            {(groups.data ?? []).map((item) => <li key={item.name} className={ROW}
              data-selected={selectedGroup === item.name ? "true" : undefined}>
              <IconTile icon={Boxes} tone={toneFor(item.name)} />
              <button onClick={() => { setSelectedGroup(item.name); setLookupValues({}); }}
                aria-current={selectedGroup === item.name ? "true" : undefined}
                className="flex min-w-0 flex-1 flex-col rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <span className="truncate type-body-medium">{item.name}</span>
                <span className="truncate type-caption text-muted-foreground">{item.active_version ? `Version ${item.active_version}` : "No active version"}</span>
              </button>
              <StateBadge status={item.status} className="ms-auto" />
            </li>)}
          </ObjectList>
          <details className="rounded-xl border border-border bg-surface px-4 py-3">
            <summary className="cursor-pointer type-body-medium">Create a Feature Group</summary>
            <p className="mt-1 mb-3 type-caption text-muted-foreground">Choose an entity and one of its active Feature Views. Activate a refreshed view before adding it to a group.</p>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="space-y-1 text-sm">Entity for group
                <select aria-label="Entity for group" value={selectedEntity}
                  onChange={(event) => { setSelectedEntity(event.target.value); setSelectedFeatureView(""); }}
                  className="flex h-7 w-full rounded-md border border-input bg-surface px-2 text-sm">
                  <option value="">Choose an entity</option>
                  {(entities.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <Field label="Feature Group name" value={query} onChange={setQuery} placeholder="customer_features" />
              <label className="space-y-1 text-sm">Active Feature View
                <select aria-label="Active Feature View" value={selectedFeatureView}
                  onChange={(event) => setSelectedFeatureView(event.target.value)}
                  className="flex h-7 w-full rounded-md border border-input bg-surface px-2 text-sm">
                  <option value="">Choose a Feature View</option>
                  {(views.data ?? []).filter((item) => item.entity_id === entity?.id && item.active_version)
                    .map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
                </select>
              </label>
            </div>
            <Button className="mt-3" variant="outline" disabled={busy || !query.trim() || !entity || !selectedFeatureView ||
              !(views.data ?? []).some((item) => item.name === selectedFeatureView &&
                item.entity_id === entity.id && item.active_version)}
              onClick={() => void run(() => api.post("/features/groups", {
              name: query, entity_id: entity?.id,
              members: (views.data ?? []).filter((item) =>
                item.name === selectedFeatureView && item.active_version,
              ).map((item) => ({ view_name: item.name, version: item.active_version })),
            }), "Feature Group created")}>Create Feature Group</Button>
          </details>
          {selectedGroup && <div className="space-y-3 rounded-xl border border-border bg-surface p-4">
            <h2 className="type-title-section">Lookup {selectedGroup}</h2>
            <p className="type-caption text-muted-foreground">Enter every identifier for one record to see its stored feature values.</p>
             {groupEntity?.key_columns.map((column) =>
               <Field key={column} label={column} value={lookupValues[column] ?? ""}
                 onChange={(value) => setLookupValues((current) => ({ ...current, [column]: value }))} />)}
             {!groupEntity && <p className="text-sm text-destructive">The group entity is unavailable.</p>}
             <Button disabled={busy || !groupEntity || groupEntity.key_columns.some((column) =>
               !lookupValues[column]?.trim())} onClick={() => void run(async () => {
               const result = await api.post(
                 `/features/groups/${encodeURIComponent(selectedGroup)}/lookup`,
                 { entity_key: Object.fromEntries(groupEntity!.key_columns.map((column) =>
                   [column, lookupValues[column].trim()])) },
              );
              setFeatureResult(result);
            }, "Feature lookup complete")}>Lookup</Button>
            {featureResult !== null && <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
              {JSON.stringify(featureResult, null, 2)}</pre>}
            <div className="border-t pt-4">
              <h3 className="type-title-section">Train a model</h3>
              <p className="type-caption text-muted-foreground">Choose a table with known outcomes. The timestamp and target let LakeSpace match past feature values to each outcome.</p>
            </div>
            <div className="grid gap-3 border-t pt-4 md:grid-cols-2">
             <RelationField label="Label relation" value={labelRelation}
               onChange={(next) => {
                 setLabelRelation(next); setLabelTimestamp(""); setTargetColumn("");
               }} />
             <ColumnField label="Label timestamp column" value={labelTimestamp}
               onChange={setLabelTimestamp} options={labelColumnNames} />
             <ColumnField label="Target column" value={targetColumn}
               onChange={setTargetColumn} options={labelColumnNames.filter((column) =>
                 column !== labelTimestamp && !entity?.key_columns.includes(column))} />
              <Field label="Model name" value={modelName} onChange={setModelName} />
              <label className="space-y-1 text-sm">Model type
                <select aria-label="Model type" value={modelType}
                  onChange={(event) => setModelType(event.target.value as typeof modelType)}
                  className="flex h-7 w-full rounded-md border border-input bg-surface px-2 text-sm">
                  <option value="classification">Classification</option>
                  <option value="regression">Regression</option>
                </select>
              </label>
              <div className="flex items-end">
                <Button disabled={busy || !labelRelation || !labelTimestamp || !targetColumn ||
                  !modelName || !(groups.data ?? []).find((item) => item.name === selectedGroup)}
                  onClick={() => void run(async () => {
                    const group = (groups.data ?? []).find((item) => item.name === selectedGroup);
                    const keys = (entities.data ?? []).find((item) => item.id === group?.entity_id)?.key_columns;
                    if (!keys) throw new Error("The group entity is unavailable");
                    await api.post(`/features/groups/${encodeURIComponent(selectedGroup)}/train`, {
                      label_relation: labelRelation, entity_keys: keys,
                      event_timestamp: labelTimestamp, label_columns: [targetColumn],
                      model_name: modelName, model_type: modelType, target_column: targetColumn,
                    });
                  }, "Model trained from Feature Group")}>Train model</Button>
              </div>
            </div>
          </div>}
        </section>}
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
  return <label className="block space-y-1 text-sm">{label}
    <Input value={value} placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)} />
  </label>;
}

const ROW = "flex min-h-[52px] flex-wrap items-center gap-x-3.5 gap-y-2 rounded-xl border border-border bg-surface py-2 ps-3 pe-2.5 data-[selected=true]:border-lake data-[selected=true]:bg-selected";

/**
 * The create dialog the page header button opens (17b New index, 18a New
 * entity, 19c New feature view): a dialog with an icon tile, the form, and
 * Cancel plus the create action in the footer. `className` sets each frame's
 * width and top offset.
 */
function CreatePanel({ open, onOpenChange, title, description, icon, tone, action, className, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
  icon: LucideIcon; tone: TileTone; action: React.ReactNode; className?: string; children: React.ReactNode;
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
        <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
        {action}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function ObjectList({ loading, error, empty, loadingLabel = "Loading list", errorLabel = "Could not load this list.", retry, children }: {
  loading: boolean; error: boolean; empty: string; loadingLabel?: string; errorLabel?: string; retry: () => void;
  children: React.ReactNode;
}) {
  if (loading) return <SkeletonListRows count={3} label={loadingLabel} />;
  if (error) return <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-status-danger/30 bg-status-danger-bg px-4 py-2.5 text-sm">{errorLabel}
    <Button variant="outline" size="sm" onClick={retry}>Retry</Button></div>;
  if (!children || (Array.isArray(children) && children.length === 0)) {
    return <p className="rounded-xl border border-border px-4 py-6 text-center type-caption text-muted-foreground">{empty}</p>;
  }
  return <ul className="flex flex-col gap-1.5">{children}</ul>;
}
