import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  FileCode,
  LayoutDashboard,
  MessageSquare,
  NotebookPen,
  Plus,
  Upload,
  Workflow,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/components/ui/page-header";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { useAssistant } from "@/features/assistant/assistant-provider";
import { useDashboards } from "@/features/native-dataviz/dashboard/hooks";
import {
  RECENT_WORK_LIMIT,
  buildRecentWorkItems,
  greeting,
  type QueryHistoryResponse,
  type QueryRun,
  type RecentWorkItem,
  type WorkspaceTreeResponse,
} from "./home-data";
import { DEFAULT_LAYOUT, useHomeLayout, useSaveLayout, type Compare, type MetricId, type SectionId } from "./home-api";
import { ActivityCard } from "./home-activity";
import { CustomizeHome } from "./home-customize";
import { HomeMetrics } from "./home-metrics";
import { PinnedCard } from "./home-pins";
import { AstroSuggestionsCard } from "./home-suggestions";
import { usePinnables } from "./home-pinnables";
import { QueryVolumeCard } from "./query-volume";
import { QueryRunsTable, RecentWorkTable } from "./recent-work";

type RecentTab = "all" | "query" | "notebook" | "dashboard";
const recentTabs: { value: RecentTab; label: string }[] = [
  { value: "all", label: "All" },
  { value: "query", label: "Queries" },
  { value: "notebook", label: "Notebooks" },
  { value: "dashboard", label: "Dashboards" },
];

const emptyText: Record<RecentTab, string> = {
  all: "Files you open, queries you save and dashboards show here.",
  query: "You have not run a query yet.",
  notebook: "You have no notebooks yet.",
  dashboard: "No dashboards for your role yet.",
};

/** Sections in the wide left column; the rest sit in the 360 px right column. */
const MAIN_SECTIONS: SectionId[] = ["query_volume", "recent_work"];

export function Dashboard() {
  const navigate = useNavigate();
  const username = useAuthStore((state) => state.auth.user?.username);
  // One clock per visit, so every figure on the page uses the same windows.
  const [now] = useState(() => new Date());
  const [tab, setTab] = useState<RecentTab>("all");
  const [compare, setCompare] = useState<Compare>("previous");
  const recentRef = useRef<HTMLElement>(null);
  const layoutQuery = useHomeLayout();
  const layout = layoutQuery.data ?? DEFAULT_LAYOUT;
  const saveLayout = useSaveLayout();

  const workspaceQuery = useQuery<WorkspaceTreeResponse>({
    queryKey: ["dashboard", "workspace-tree"],
    queryFn: () => api.get<WorkspaceTreeResponse>("/workspaces/tree"),
  });

  const queryHistoryQuery = useQuery<QueryHistoryResponse>({
    queryKey: ["dashboard", "query-history"],
    queryFn: () => api.get<QueryHistoryResponse>(`/query/history?limit=${RECENT_WORK_LIMIT}&files_only=true`),
  });

  const runsQuery = useQuery<QueryHistoryResponse>({
    queryKey: ["dashboard", "recent-runs"],
    queryFn: () => api.get<QueryHistoryResponse>(`/query/history?limit=${RECENT_WORK_LIMIT}`),
    enabled: tab === "query",
  });

  const dashboards = useDashboards();
  const pinnables = usePinnables(workspaceQuery.data);

  const recentWork = useMemo(
    () =>
      buildRecentWorkItems({
        workspace: workspaceQuery.data,
        queryHistory: queryHistoryQuery.data,
        dashboards: dashboards.entries.map((entry) => ({
          id: entry.resource_id,
          title: entry.title,
          updatedAt: entry.updated_at,
          space: { id: entry.space.id, name: entry.space.name },
        })),
      }),
    [dashboards.entries, queryHistoryQuery.data, workspaceQuery.data],
  );

  const openRecentWork = (item: RecentWorkItem) => {
    if (item.dashboard) {
      void navigate({
        to: "/studio",
        search: { tab: "dataviz", dashboard: item.dashboard.id, space: item.dashboard.space },
      });
      return;
    }
    void navigate({ to: "/workspaces", search: { file: item.fileId ?? undefined, q: item.sql ?? undefined } });
  };
  const openRun = (run: QueryRun) => {
    void navigate({ to: "/workspaces", search: { file: run.file_id ?? undefined, q: run.sql_text } });
  };
  const viewQueries = () => {
    setTab("query");
    recentRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };
  const hideMetric = (id: MetricId) =>
    saveLayout.mutate(
      { ...layout, hidden_metrics: [...new Set([...layout.hidden_metrics, id])] },
      { onError: () => toast.error("Your Home layout could not be saved. Try again later.") },
    );

  const shown = (id: SectionId) => !layout.hidden.includes(id);
  const main = layout.order.filter((id) => MAIN_SECTIONS.includes(id) && shown(id));
  const side = layout.order.filter((id) => id !== "metrics" && !MAIN_SECTIONS.includes(id) && shown(id));
  const rows = Array.from({ length: Math.max(main.length, side.length) }, (_, index) => [main[index], side[index]]);

  const recentWorkSection = (
    <section
      ref={recentRef}
      aria-labelledby="recent-work-title"
      className="flex min-w-0 flex-1 scroll-mt-4 flex-col gap-2.5"
    >
      <div className="flex min-h-7 flex-wrap items-center gap-2">
        <h2 id="recent-work-title" className="me-auto type-title-section text-foreground">
          Recent work
        </h2>
        <Tabs value={tab} onValueChange={(value) => setTab(value as RecentTab)}>
          <TabsList indicatorVariant="pill" aria-label="Recent work type">
            {recentTabs.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {tab === "query" ? (
        <QueryRunsTable runs={runsQuery.data?.items ?? []} loading={runsQuery.isLoading} hasError={runsQuery.isError} onSelect={openRun} />
      ) : (
        <RecentWorkTable
          items={recentWork.filter((item) => tab === "all" || item.type === tab)}
          loading={workspaceQuery.isLoading || queryHistoryQuery.isLoading || (tab === "dashboard" && dashboards.pending)}
          hasError={workspaceQuery.isError || queryHistoryQuery.isError || (tab === "dashboard" && dashboards.error)}
          emptyText={emptyText[tab]}
          onSelect={openRecentWork}
        />
      )}
    </section>
  );

  const render = (id: SectionId | undefined) => {
    switch (id) {
      case "query_volume":
        return <QueryVolumeCard key={id} now={now} />;
      case "recent_work":
        return <div key={id} className="flex min-w-0 flex-1">{recentWorkSection}</div>;
      case "pinned":
        return <PinnedCard key={id} pinnables={pinnables.items} loading={pinnables.loading} />;
      case "activity":
        return <ActivityCard key={id} />;
      case "suggestions":
        return <AstroSuggestionsCard key={id} />;
      default:
        return null;
    }
  };

  const name = username ? username.charAt(0).toUpperCase() + username.slice(1) : "";

  return (
    <>
      <Header>
        <PageHeader
          className="flex-1"
          title={name ? `${greeting(now)}, ${name}` : greeting(now)}
          description="Here is what changed in your data since yesterday."
          actions={
            // P1: the phone layout has no page actions; the tab bar covers them.
            <div className="hidden items-center gap-2 sm:flex">
              <CustomizeHome layout={layout} />
              <NewMenu />
            </div>
          }
        />
      </Header>

      <Main fluid className="flex flex-col gap-4">
        {shown("metrics") ? (
          <HomeMetrics
            period={layout.period}
            compare={compare}
            hidden={layout.hidden_metrics}
            onCompare={setCompare}
            onHide={hideMetric}
            onViewQueries={viewQueries}
          />
        ) : null}

        {rows.map(([left, right], index) => (
          <div key={`${left ?? ""}:${right ?? ""}:${index}`} className="flex flex-col gap-4 md:flex-row md:items-start md:gap-3 lg:gap-4">
            {left ? render(left) : <div className="hidden min-w-0 flex-1 md:block" />}
            {render(right)}
          </div>
        ))}
      </Main>
    </>
  );
}

/**
 * The primary "New query" button opens the Create menu (frame 01a). On Home,
 * ⌥N starts a SQL file and ⌘J (Ctrl+J) opens Astro, as the menu shows.
 */
function NewMenu() {
  const { toggle, open } = useAssistant();
  const navigate = useNavigate();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return;
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyN") {
        event.preventDefault();
        void navigate({ to: "/workspaces" });
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.code === "KeyJ") {
        event.preventDefault();
        if (!open) toggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, open, toggle]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>
          <Plus />
          New query
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[236px]">
        <DropdownMenuLabel>Create</DropdownMenuLabel>
        <DropdownMenuItem asChild>
          <Link to="/workspaces">
            <FileCode />
            SQL file
            <DropdownMenuShortcut>⌥N</DropdownMenuShortcut>
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/workspaces">
            <NotebookPen />
            Notebook
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/studio" search={{ tab: "dataviz" }}>
            <LayoutDashboard />
            Dashboard
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/tasks">
            <Workflow />
            Task
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/stages">
            <Upload />
            Upload to a stage
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => (open ? undefined : toggle())}>
          <MessageSquare />
          Ask Astro
          <DropdownMenuShortcut>⌘J</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
