import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ChevronRight,
  Clock3,
  FileCode,
  FileSearch,
  LayoutDashboard,
  NotebookPen,
  Plus,
  Sparkles,
  Table2,
  Upload,
  WandSparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/components/ui/page-header";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { useAssistant } from "@/features/assistant/assistant-provider";
import { useDashboards } from "@/features/native-dataviz/dashboard/hooks";
import { starterTemplates } from "@/features/workspaces/starter-templates";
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
import { usePinnables } from "./home-pinnables";
import { QueryVolumeCard } from "./query-volume";
import { QueryRunsTable, RecentWorkTable } from "./recent-work";

type RecentTab = "all" | "query" | "notebook" | "dashboard";
type Tone = "lake" | "green" | "amber" | "teal" | "rose" | "slate";

const tileClass: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
  rose: "bg-tile-rose-bg text-tile-rose",
  slate: "bg-tile-slate-bg text-tile-slate",
};

const templateMeta: Record<(typeof starterTemplates)[number]["id"], { icon: LucideIcon; tone: Tone }> = {
  "query-stage": { icon: FileSearch, tone: "teal" },
  "demo-sales": { icon: Table2, tone: "lake" },
  "profile-sales": { icon: Clock3, tone: "green" },
  "demo-order-anomalies": { icon: WandSparkles, tone: "rose" },
  "classify-products": { icon: Bot, tone: "amber" },
  "daily-sales-task": { icon: Workflow, tone: "slate" },
};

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
        return <TemplatesCard key={id} />;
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
          <div key={`${left ?? ""}:${right ?? ""}:${index}`} className="flex flex-col gap-4 lg:flex-row lg:items-start">
            {left ? render(left) : <div className="hidden min-w-0 flex-1 lg:block" />}
            {render(right)}
          </div>
        ))}
      </Main>
    </>
  );
}

function TemplatesCard() {
  return (
    <SideCard id="starter-templates" title="Start with a template" description="Editable SQL with sample data">
      {starterTemplates.map((template) => {
        const meta = templateMeta[template.id];
        return (
          <SideItem
            key={template.id}
            to="/workspaces"
            search={{ template: template.id }}
            icon={meta.icon}
            tone={meta.tone}
            title={template.title}
            description={`${template.category} · ${template.topic}`}
          />
        );
      })}
    </SideCard>
  );
}

/** The primary "New query" button opens the Create menu (frame 01a). */
function NewMenu() {
  const { toggle, open } = useAssistant();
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
          <Sparkles />
          Ask Astro
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A 360 px side card in the frame's Pinned and Activity column. */
function SideCard({
  id,
  title,
  description,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      aria-label={title}
      className="flex w-full shrink-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 lg:w-[360px]"
    >
      <div className="flex min-h-6 flex-col justify-center gap-0.5">
        <h2 className="type-title-section text-foreground">{title}</h2>
        {description ? <p className="type-caption text-muted-foreground">{description}</p> : null}
      </div>
      <ul className="-mx-1.5 flex flex-col gap-1">{children}</ul>
    </section>
  );
}

function SideItem({
  to,
  search,
  icon: Icon,
  tone,
  title,
  description,
}: {
  to: string;
  search?: Record<string, string>;
  icon: LucideIcon;
  tone: Tone;
  title: string;
  description: string;
}) {
  return (
    <li>
      <Link
        to={to}
        search={search}
        className="group flex min-h-10 items-center gap-2.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden="true"
          className={cn("flex size-7 shrink-0 items-center justify-center rounded-md", tileClass[tone])}
        >
          <Icon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">{title}</span>
          <span className="truncate type-caption text-muted-foreground">{description}</span>
        </span>
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}
