import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ChevronRight,
  Clock3,
  Database,
  FileCode,
  FileSearch,
  LayoutDashboard,
  Plus,
  Search,
  Table2,
  Upload,
  Users,
  WandSparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { starterTemplates } from "@/features/workspaces/starter-templates";
import { DocsMatches } from "./docs-matches";
import {
  RECENT_WORK_LIMIT,
  buildRecentWorkItems,
  greeting,
  type QueryHistoryResponse,
  type QueryRun,
  type RecentWorkItem,
  type WorkspaceTreeResponse,
} from "./home-data";
import { HomeMetrics } from "./home-metrics";
import { QueryVolumeCard } from "./query-volume";
import { QueryRunsTable, RecentWorkTable } from "./recent-work";

type RecentTab = "all" | "query" | "notebook";
type Tone = "lake" | "green" | "amber" | "teal" | "rose" | "slate";

const tileClass: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
  rose: "bg-tile-rose-bg text-tile-rose",
  slate: "bg-tile-slate-bg text-tile-slate",
};

const quickActions: { title: string; description: string; href: string; icon: LucideIcon; tone: Tone }[] = [
  { title: "New SQL query", description: "Open a worksheet and query your data", href: "/workspaces", icon: FileCode, tone: "lake" },
  { title: "Upload files to stage", description: "Load local data through a governed stage", href: "/workspaces", icon: Upload, tone: "teal" },
  { title: "Browse databases", description: "Schemas, tables, views and columns", href: "/database-explorer", icon: Database, tone: "green" },
  { title: "Manage users", description: "Identities, roles and privileges", href: "/users", icon: Users, tone: "amber" },
];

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
];

export function Dashboard() {
  const navigate = useNavigate();
  const username = useAuthStore((state) => state.auth.user?.username);
  // One clock per visit, so every figure on the page uses the same windows.
  const [now] = useState(() => new Date());
  const [searchQuery, setSearchQuery] = useState("");
  const [tab, setTab] = useState<RecentTab>("all");
  const recentRef = useRef<HTMLElement>(null);
  const normalizedQuery = searchQuery.trim().toLowerCase();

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

  const recentWork = useMemo(
    () => buildRecentWorkItems({ workspace: workspaceQuery.data, queryHistory: queryHistoryQuery.data }),
    [queryHistoryQuery.data, workspaceQuery.data],
  );

  const matches = (text: string) => !normalizedQuery || text.toLowerCase().includes(normalizedQuery);

  const filteredRecentWork = recentWork.filter((item) =>
    matches([item.title, item.type, item.location].join(" ")),
  );
  const filteredRuns = (runsQuery.data?.items ?? []).filter((run) =>
    matches([run.sql_text, run.database_name ?? ""].join(" ")),
  );
  const filteredTemplates = starterTemplates.filter((item) =>
    matches([item.title, item.category, item.topic].join(" ")),
  );

  const openRecentWork = (item: RecentWorkItem) => {
    void navigate({ to: "/workspaces", search: { file: item.fileId ?? undefined, q: item.sql ?? undefined } });
  };
  const openRun = (run: QueryRun) => {
    void navigate({ to: "/workspaces", search: { file: run.file_id ?? undefined, q: run.sql_text } });
  };
  const viewQueries = () => {
    setTab("query");
    recentRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const name = username ? username.charAt(0).toUpperCase() + username.slice(1) : "";

  return (
    <>
      <Header>
        <PageHeader
          className="flex-1"
          title={name ? `${greeting(now)}, ${name}` : greeting(now)}
          description="Here is what changed in your queries since yesterday."
          actions={<NewMenu />}
        />
      </Header>

      <Main fluid className="flex flex-col gap-4">
        <HomeMetrics now={now} onViewQueries={viewQueries} />

        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <QueryVolumeCard now={now} />
          <SideCard title="Quick actions">
            {quickActions.map((action) => (
              <SideItem
                key={action.title}
                to={action.href}
                icon={action.icon}
                tone={action.tone}
                title={action.title}
                description={action.description}
              />
            ))}
          </SideCard>
        </div>

        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <section
            ref={recentRef}
            aria-labelledby="recent-work-title"
            className="flex min-w-0 flex-1 scroll-mt-4 flex-col gap-2.5"
          >
            <div className="flex min-h-7 flex-wrap items-center gap-2">
              <h2 id="recent-work-title" className="me-auto type-title-section text-foreground">
                Recent work
              </h2>
              <div className="relative w-full sm:w-[220px]">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="Search your work and the docs"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  className="ps-8"
                  placeholder="Search work and docs"
                />
              </div>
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
              <QueryRunsTable
                runs={filteredRuns}
                loading={runsQuery.isLoading}
                hasError={runsQuery.isError}
                onSelect={openRun}
              />
            ) : (
              <RecentWorkTable
                items={filteredRecentWork.filter((item) => tab === "all" || item.type === tab)}
                loading={workspaceQuery.isLoading || queryHistoryQuery.isLoading}
                hasError={workspaceQuery.isError || queryHistoryQuery.isError}
                emptyText={
                  normalizedQuery
                    ? "Nothing matches your search."
                    : tab === "notebook"
                      ? "You have no notebooks yet."
                      : "Files you open and queries you save show here."
                }
                onSelect={openRecentWork}
              />
            )}
            <DocsMatches query={searchQuery} />
          </section>

          <SideCard id="starter-templates" title="Start with a template" description="Editable SQL with sample data">
            {filteredTemplates.length === 0 ? (
              <li className="px-1.5 py-1 type-caption text-muted-foreground">No template matches your search.</li>
            ) : (
              filteredTemplates.map((template) => {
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
              })
            )}
          </SideCard>
        </div>
      </Main>
    </>
  );
}

/** The primary "New query" button opens the Create menu (frame 01a). */
function NewMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>
          <Plus />
          New query
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[234px]">
        <DropdownMenuLabel>Create</DropdownMenuLabel>
        <DropdownMenuItem asChild>
          <Link to="/workspaces">
            <FileCode />
            SQL file
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/studio" search={{ view: "dashboards" }}>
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
