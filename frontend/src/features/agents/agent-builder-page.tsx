import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { BrainCircuit, Check, ChevronLeft, ExternalLink, MessageSquare, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { StateBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/ui/page-header";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { IconTile, storedTone } from "@/features/intelligence/lake-kit";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { agentAccessApi, agentsApi, observabilityApi, toolsApi, type Agent } from "./api";
import { AgentOverviewTab } from "./agent-detail/overview-tab";
import {
  AgentConfigurationTab,
  useAgentDraft,
  type ConfigSection,
} from "./agent-detail/configuration-tab";
import { AgentPreviewPanel, AgentTestDrawer, takeKeptTrial } from "./agent-detail/agent-test-panels";
import type { TrialInstructions } from "./agent-detail/agent-test-chat";
import { AgentAccessTab } from "./agent-detail/access-tab";
import { AgentObservabilityTab } from "./agent-detail/observability-tab";
import { AgentVersionHistory } from "./agent-detail/version-history";
import { AgentImproveTab } from "./agent-detail/improve-tab";

/** A tab's own scroll region below the fixed tab row. */
const SCROLL = "min-h-0 flex-1 overflow-y-auto px-6 py-5";
/** A tab that fits the frame itself, like a paged table that scrolls its rows. */
const FIT = "flex min-h-0 flex-1 flex-col px-6 py-5";

/**
 * Agent detail: Overview, Configuration, Access, Observability, and Improve. The header is shared; each tab owns its own data and layout.
 */
export function AgentBuilderPage() {
  const { agentId } = useParams({ from: "/_authenticated/agents/$agentId" });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const search = useSearch({ from: "/_authenticated/agents/$agentId" });
  const [tab, setTab] = useState(search.test ? "configuration" : "overview");
  const [section, setSection] = useState<ConfigSection>("instructions");
  const [previewOpen, setPreviewOpen] = useState(true);
  const [testOpen, setTestOpen] = useState(Boolean(search.test));
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const agentQuery = useQuery({
    queryKey: ["agents", "detail", agentId],
    queryFn: () => agentsApi.get(agentId),
  });
  // Frame O1 names the tab in the trail; the other agent frames end at the agent.
  usePageBreadcrumb(tab === "observability"
    ? ["AI", "Agents", agentQuery.data?.name ?? "Agent", "Observability"]
    : ["Agents", agentQuery.data?.name ?? "Agent"]);

  // Warm every tab's data as soon as the page opens, so switching tabs shows
  // content instead of a loading state. The tabs read the same query keys.
  useEffect(() => {
    void queryClient.prefetchQuery({ queryKey: ["tools"], queryFn: () => toolsApi.list() });
    void queryClient.prefetchQuery({ queryKey: ["semantic-views"], queryFn: semanticViewsApi.list });
    void queryClient.prefetchQuery({
      queryKey: ["agents", "access", agentId],
      queryFn: () => agentAccessApi.list(agentId),
    });
    void queryClient.prefetchQuery({
      queryKey: ["agents", "observability", "sessions", agentId],
      queryFn: () => observabilityApi.sessions(agentId, 200),
    });
  }, [agentId, queryClient]);

  const remove = useMutation({
    mutationFn: () => agentsApi.remove(agentId),
    onSuccess: () => {
      toast.success("Agent deleted");
      queryClient.invalidateQueries({ queryKey: ["agents", "list"] });
      navigate({ to: "/agents" });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openStudio = () => {
    window.open(
      `/studio?agent=${encodeURIComponent(agentId)}`,
      "_blank",
      "noopener",
    );
  };

  if (agentQuery.isError) {
    return (
      <>
        <Header fixed />
        <Main scroll>
          <PageHeader title="Agent" description="Could not load this agent." />
          <div className="mt-4">
            <Button variant="outline" onClick={() => agentQuery.refetch()}>Retry</Button>
          </div>
        </Main>
      </>
    );
  }
  if (agentQuery.isLoading || !agentQuery.data) {
    return (
      <>
        <Header fixed />
        <Main scroll>
          <Skeleton className="h-96 w-full" />
        </Main>
      </>
    );
  }

  return (
    <AgentDetail
      agent={agentQuery.data}
      tab={tab}
      setTab={setTab}
      section={section}
      setSection={setSection}
      previewOpen={previewOpen}
      setPreviewOpen={setPreviewOpen}
      testOpen={testOpen}
      setTestOpen={setTestOpen}
      draftVersion={draftVersion}
      setDraftVersion={setDraftVersion}
      hasUnsavedEdits={hasUnsavedEdits}
      setHasUnsavedEdits={setHasUnsavedEdits}
      confirmDelete={confirmDelete}
      setConfirmDelete={setConfirmDelete}
      removing={remove.isPending}
      onRemove={() => remove.mutate()}
      openStudio={openStudio}
    />
  );
}

function questionsLabel(n: number) {
  return `${n.toLocaleString()} question${n === 1 ? "" : "s"}`;
}

/** "edited 2 days ago", "edited today". */
function editedLabel(iso: string) {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "edited today";
  if (days === 1) return "edited yesterday";
  if (days < 30) return `edited ${days} days ago`;
  return `edited ${new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
}

function AgentDetail({
  agent,
  tab,
  setTab,
  section,
  setSection,
  previewOpen,
  setPreviewOpen,
  testOpen,
  setTestOpen,
  draftVersion,
  setDraftVersion,
  hasUnsavedEdits,
  setHasUnsavedEdits,
  confirmDelete,
  setConfirmDelete,
  removing,
  onRemove,
  openStudio,
}: {
  agent: Agent;
  tab: string;
  setTab: (tab: string) => void;
  section: ConfigSection;
  setSection: (section: ConfigSection) => void;
  previewOpen: boolean;
  setPreviewOpen: (open: boolean) => void;
  testOpen: boolean;
  setTestOpen: (open: boolean) => void;
  draftVersion: string | null;
  setDraftVersion: (id: string | null) => void;
  hasUnsavedEdits: boolean;
  setHasUnsavedEdits: (dirty: boolean) => void;
  confirmDelete: boolean;
  setConfirmDelete: (open: boolean) => void;
  removing: boolean;
  onRemove: () => void;
  openStudio: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const agentId = agent.agent_id;
  const onDraftSaved = useCallback((id: string) => {
    queryClient.invalidateQueries({ queryKey: ["agent-versions", agentId] });
    setDraftVersion(id);
  }, [agentId, queryClient, setDraftVersion]);
  const onSaved = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["agents", "detail", agentId] });
  }, [agentId, queryClient]);
  const editor = useAgentDraft(agent, { onSaved, onDraftSaved, onDirtyChange: setHasUnsavedEdits });
  // Instructions kept across a "Test as" role switch come back once.
  const [kept] = useState(() => takeKeptTrial(agentId));
  useEffect(() => {
    if (!kept) return;
    if (kept.instructions_response != null) editor.set("instructions_response", kept.instructions_response);
    if (kept.instructions_orchestration != null) editor.set("instructions_orchestration", kept.instructions_orchestration);
    if (kept.response_style != null) editor.set("response_style", kept.response_style);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [kept]);
  const { draft, isDirty } = editor;
  const trial = useMemo<TrialInstructions | null>(() => (isDirty ? {
    instructions_response: draft.instructions_response ?? null,
    instructions_orchestration: draft.instructions_orchestration ?? null,
    response_style: draft.response_style ?? null,
  } : null), [isDirty, draft.instructions_response, draft.instructions_orchestration, draft.response_style]);
  const questions = agent.usage?.questions ?? 0;
  const configuring = tab === "configuration";
  const observing = tab === "observability";

  return (
    <>
      <Header fixed />
      <Main fixed fluid className="flex-row p-0">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Kit `header` with tabs: back, icon tile, title and status, caption,
            actions on the right; padding 16 20 10 20, the tab strip below. */}
        <PageHeader
          className="shrink-0 px-5 pt-4 pb-2.5"
          back={<Button
            variant="outline"
            size="icon-sm"
            aria-label="Back to agents"
            onClick={() => navigate({ to: "/agents" })}
          >
            <ChevronLeft />
          </Button>}
          leading={<IconTile icon={observing ? BrainCircuit : MessageSquare} tone={storedTone(agent.color, agent.agent_id)} />}
          title={agent.name}
          badge={<StateBadge status={agent.lifecycle ?? (agent.paused ? "paused" : "active")} />}
          description={observing
            // Frame O1: who owns it, its model and whose role it answers as.
            ? <span>
              Owner {agent.owner_name}{agent.model_name ? ` · ${agent.model_name}` : ""} · answers as the role of the person asking
            </span>
            : <span className="tabular-nums">
              Owner {agent.owner_name} · {questionsLabel(questions)} · {editedLabel(agent.updated_at)}
            </span>}
          actions={<>
            {/* Configuration shows frame 11's two actions; version history
                stays mounted so a saved draft still opens it for review. */}
            <span className={configuring || observing ? "hidden" : "contents"}>
              <AgentVersionHistory agent={agent} requestedVersion={draftVersion} hasUnsavedEdits={hasUnsavedEdits} onClose={() => setDraftVersion(null)} />
            </span>
            {observing ? (
              // Frame O1's one action: test the agent in Configuration's drawer.
              <Button variant="outline" onClick={() => { setTab("configuration"); setTestOpen(true); }}>
                <Play />
                Test agent
              </Button>
            ) : configuring ? <>
              <Button variant="outline" onClick={() => setTestOpen(true)}>
                <Play />
                Test agent
              </Button>
              <Button
                disabled={editor.saving}
                onClick={() => (isDirty ? editor.save() : toast("No changes to save."))}
              >
                <Check />
                {editor.saving ? "Saving…" : "Save changes"}
              </Button>
            </> : <>
            <Button variant="outline" onClick={openStudio}>
              <ExternalLink />
              Open in Studio
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setConfirmDelete(true)}
              aria-label="Delete agent"
            >
              <Trash2 />
            </Button>
            </>}
            <ConfirmDialog
              open={confirmDelete}
              onOpenChange={setConfirmDelete}
              title={`Delete ${agent.name}?`}
              desc="The agent and its active memories are removed for everyone it is shared with. This cannot be undone."
              confirmText="Delete agent"
              destructive
              isLoading={removing}
              handleConfirm={() => {
                setConfirmDelete(false);
                onRemove();
              }}
            />
          </>}
        />

        {/* The page header and the tab row stay put; only the open tab's
            content scrolls. Configuration keeps its own sub-tab row fixed
            and scrolls below it. */}
        <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
          <TabsList className="h-8 w-full max-w-full shrink-0 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="configuration">Configuration</TabsTrigger>
            <TabsTrigger value="access">Access</TabsTrigger>
            <TabsTrigger value="observability">Observability</TabsTrigger>
            <TabsTrigger value="improve">Improve</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className={SCROLL}>
            <AgentOverviewTab agentId={agentId} />
          </TabsContent>
          <TabsContent
            value="configuration"
            forceMount
            className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
          >
            <AgentConfigurationTab
              agent={agent}
              editor={editor}
              section={section}
              onSection={setSection}
            />
          </TabsContent>
          <TabsContent value="access" className={SCROLL}>
            <AgentAccessTab agentId={agentId} agentName={agent.name}
              hasSemanticViews={(agent.semantic_view_ids ?? []).length > 0} />
          </TabsContent>
          <TabsContent value="observability" className="flex min-h-0 flex-1 flex-col px-5 py-4 has-[[data-slot=thread-trace]]:p-0">
            <AgentObservabilityTab agentId={agentId} agentName={agent.name} />
          </TabsContent>
          <TabsContent value="improve" className={FIT}>
            <AgentImproveTab
              agentId={agentId}
              onOpenConfiguration={() => setTab("configuration")}
            />
          </TabsContent>
        </Tabs>
        </div>
        {/* Frame 11: the Preview runs the full height beside Configuration ›
            Instructions; the Test agent drawer takes its place while open. */}
        {configuring && section === "instructions" && previewOpen && !testOpen ? (
          <AgentPreviewPanel agentId={agentId} trial={trial} onClose={() => setPreviewOpen(false)} />
        ) : null}
      </Main>
      {testOpen ? (
        <AgentTestDrawer
          agentId={agentId}
          trial={trial}
          dirty={isDirty}
          onClose={() => {
            setTestOpen(false);
            void navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, test: undefined }), replace: true });
          }}
        />
      ) : null}
    </>
  );
}
