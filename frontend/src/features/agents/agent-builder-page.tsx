import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { ChevronLeft, ExternalLink, MessageSquare, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { StateBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/ui/page-header";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { IconTile, toneFor } from "@/features/intelligence/lake-kit";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { agentAccessApi, agentsApi, observabilityApi, toolsApi } from "./api";
import { AgentOverviewTab } from "./agent-detail/overview-tab";
import { AgentConfigurationTab } from "./agent-detail/configuration-tab";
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
  const [tab, setTab] = useState("overview");
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const agentQuery = useQuery({
    queryKey: ["agents", "detail", agentId],
    queryFn: () => agentsApi.get(agentId),
  });
  usePageBreadcrumb(["Agents", agentQuery.data?.name ?? "Agent"]);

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

  const agent = agentQuery.data;
  const views = (agent.semantic_view_ids ?? []).length;

  return (
    <>
      <Header fixed />
      <Main fixed fluid className="p-0">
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
          leading={<IconTile icon={MessageSquare} tone={toneFor(agent.agent_id)} />}
          title={agent.name}
          badge={<StateBadge status="active" />}
          description={<span className="tabular-nums">
            Owner {agent.owner_name} ·{" "}
            {views > 0 ? `${views} semantic view${views === 1 ? "" : "s"}` : "No semantic view"}{" "}
            · edited{" "}
            {new Date(agent.updated_at).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </span>}
          actions={<>
            <AgentVersionHistory agent={agent} requestedVersion={draftVersion} hasUnsavedEdits={hasUnsavedEdits} onClose={() => setDraftVersion(null)} />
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
            <ConfirmDialog
              open={confirmDelete}
              onOpenChange={setConfirmDelete}
              title={`Delete ${agent.name}?`}
              desc="The agent and its active memories are removed for everyone it is shared with. This cannot be undone."
              confirmText="Delete agent"
              destructive
              isLoading={remove.isPending}
              handleConfirm={() => {
                setConfirmDelete(false);
                remove.mutate();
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
            className="flex min-h-0 flex-1 flex-col px-6 pt-4 data-[state=inactive]:hidden"
          >
            <AgentConfigurationTab
              agent={agent}
              onDirtyChange={setHasUnsavedEdits}
              onDraftSaved={(id) => { queryClient.invalidateQueries({ queryKey: ["agent-versions", agentId] }); setDraftVersion(id); }}
              onSaved={() =>
                queryClient.invalidateQueries({
                  queryKey: ["agents", "detail", agentId],
                })
              }
            />
          </TabsContent>
          <TabsContent value="access" className={SCROLL}>
            <AgentAccessTab agentId={agentId} agentName={agent.name}
              hasSemanticViews={(agent.semantic_view_ids ?? []).length > 0} />
          </TabsContent>
          <TabsContent value="observability" className="flex min-h-0 flex-1 flex-col px-5 py-4 has-[[data-slot=thread-trace]]:p-0">
            <AgentObservabilityTab agentId={agentId} />
          </TabsContent>
          <TabsContent value="improve" className={FIT}>
            <AgentImproveTab
              agentId={agentId}
              onOpenConfiguration={() => setTab("configuration")}
            />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  );
}
