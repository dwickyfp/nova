import { OwnershipTransfers, taskAdmins } from "./ownership-transfer";
import { useAuthStore } from "@/stores/auth-store";
import { TaskTemplates, type TaskDraft } from "./task-templates";
import { NewTask } from "./new-task";
import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { useAstroSurface } from "@/features/assistant/astro-surface-hook";
import { defineAstroCapability } from "@/features/assistant/surface-registry";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowDown,
  ArrowDownRight,
  ArrowUpRight,
  CircleCheck,
  Copy,
  Pencil,
  RotateCcw,
  Trash2,
  CirclePause,
  CirclePlay,
  CircleX,
  Ellipsis,
  LayoutGrid,
  UserCog,
  Plus,
  History,
  Play,
  CircleSlash,
  Search,
  SearchX,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBadge } from "@/components/ui/status-badge";
import { SimpleTableViewport } from "@/components/data-table/simple-table-controls";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  FilterPopover,
  TableFooterBar,
} from "@/features/monitoring/components/lake-kit";
import { useTimezoneStore } from "@/stores/timezone-store";
import {
  dropGraph,
  fetchGraph,
  fetchGraphs,
  fetchTaskSQL,
  runGraph,
  setGraphLifecycle,
  type GraphSummary,
} from "./api";
import { RunErrorDialog } from "./run-error-dialog";
import {
  describeSchedule,
  formatAverageTime,
  formatNextRun,
  formatSchedule,
  formatTimestamp,
  graphRunTone,
  isAccessError,
} from "./presentation";

const PAGE_SIZES = [12, 25, 50];

function taskLabel(graph: GraphSummary): string {
  return graph.root_task ?? graph.graph_id;
}

function databaseLabel(graph: GraphSummary): string {
  if (!graph.database_name) return "—";
  return graph.schema_name
    ? `${graph.database_name}.${graph.schema_name}`
    : graph.database_name;
}

/**
 * The single Tasks page: every task graph the caller may see, with its run
 * tallies. A row click navigates to the detail page rather than expanding in
 * place — the graph and its run history need the whole viewport.
 */
export default function TaskList() {
  const [creating, setCreating] = useState(false);
  const [transferGraphs, setTransferGraphs] = useState<GraphSummary[]>([]);
  const canTransfer = useAuthStore((s) =>
    taskAdmins.includes(s.auth.user?.activeRole ?? ""),
  );
  const [templates, setTemplates] = useState(false);
  const [draft, setDraft] = useState<TaskDraft>();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [owners, setOwners] = useState<string[]>([]);
  const [schedules, setSchedules] = useState<string[]>([]);
  const [lastRuns, setLastRuns] = useState<string[]>([]);
  // null keeps the API order; the Task header sorts A to Z, then Z to A.
  const [sort, setSort] = useState<"asc" | "desc" | null>(null);
  const [dropping, setDropping] = useState<GraphSummary[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const graphsQuery = useQuery({
    queryKey: ["task-orchestration", "graphs"],
    queryFn: ({ signal }) => fetchGraphs(signal),
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.graphs.some((graph) =>
        ["pending", "running"].includes(graph.last_run?.state ?? ""),
      )
        ? 2000
        : false,
  });

  const graphs = graphsQuery.data?.graphs ?? [];

  const filtered = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    const byStatus = graphs
      .filter(
        (graph) =>
          matchesStatus(graph, status) &&
          (owners.length === 0 || owners.includes(graph.owner_role ?? "")) &&
          (schedules.length === 0 ||
            schedules.includes(scheduleGroup(graph))) &&
          (lastRuns.length === 0 || lastRuns.includes(lastRunGroup(graph))),
      )
      .sort((a, b) =>
        sort === null
          ? 0
          : taskLabel(a).localeCompare(taskLabel(b)) *
            (sort === "desc" ? -1 : 1),
      );
    if (!normalized) return byStatus;
    return byStatus.filter((graph) =>
      [
        graph.graph_id,
        graph.root_task ?? "",
        graph.database_name ?? "",
        graph.schema_name ?? "",
        graph.owner_role ?? "",
        formatSchedule(graph.schedule_kind, graph.schedule_expr),
        describeSchedule(graph.schedule_kind, graph.schedule_expr),
      ].some((value) => value.toLowerCase().includes(normalized)),
    );
  }, [graphs, search, status, owners, schedules, lastRuns, sort]);

  useAstroSurface({
    id: "tasks.list",
    route: "/tasks",
    title: "Tasks",
    context: () => ({
      view: {
        filters: { search },
        summary: {
          shown: filtered.length,
          failingTasks: graphs.filter(
            (graph) => graph.last_run?.state === "failed",
          ).length,
        },
      },
    }),
    capabilities: [
      defineAstroCapability({
        name: "surface.refresh",
        risk: "safe",
        argsSchema: z.object({}),
        execute: () => graphsQuery.refetch({ throwOnError: true }),
      }),
      defineAstroCapability({
        name: "surface.set_filter",
        risk: "safe",
        argsSchema: z.object({
          filter: z.enum(["search"]),
          value: z.string().max(120),
        }),
        execute: ({ value }) => {
          setSearch(value);
          setPage(1);
        },
      }),
      defineAstroCapability({
        name: "surface.select",
        risk: "safe",
        mayChangeSurface: true,
        argsSchema: z.object({ id: z.string().min(1).max(200) }),
        execute: ({ id }) => {
          if (!graphs.some((graph) => graph.graph_id === id))
            throw new Error("Task is not in the current list");
          return navigate({ to: "/tasks/$graphId", params: { graphId: id } });
        },
      }),
    ],
    suggestedActions: [
      {
        label: "Why did a task fail",
        prompt: "Which tasks failed recently, and why?",
      },
      {
        label: "Schedule a task",
        prompt: "How do I schedule a SQL task to run every night?",
      },
    ],
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const counts = statusCounts(graphs);
  const ownerCounts = useMemo(() => {
    const tally = new Map<string, number>();
    for (const graph of graphs) {
      if (!graph.owner_role) continue;
      tally.set(graph.owner_role, (tally.get(graph.owner_role) ?? 0) + 1);
    }
    return [...tally.entries()].sort((a, b) => b[1] - a[1]);
  }, [graphs]);
  // Only tasks still listed stay selected (a refetch can remove one).
  const selectedGraphs = graphs.filter((graph) => selected.has(graph.graph_id));
  const pageIds = paged.map((graph) => graph.graph_id);
  const pageChecked =
    pageIds.length > 0 && pageIds.every((id) => selected.has(id))
      ? true
      : pageIds.some((id) => selected.has(id))
        ? ("indeterminate" as const)
        : false;
  const toggle = (id: string, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const figures = taskFigures(graphs);

  return (
    <>
      <Header>
        <PageHeader
          className="flex-1"
          title="Tasks"
          actions={
            <>
              <Button variant="outline" onClick={() => setTemplates(true)}>
                <LayoutGrid />
                <span className="max-sm:sr-only">Templates</span>
              </Button>
              <Button
                onClick={() => {
                  setDraft(undefined);
                  setCreating(true);
                }}
              >
                <Plus />
                <span className="max-sm:sr-only">New task</span>
              </Button>
            </>
          }
          description="Scheduled pipelines. Each task runs as its owner role."
        />
      </Header>
      {templates && (
        <TaskTemplates
          close={() => setTemplates(false)}
          choose={(value) => {
            setDraft(value);
            setTemplates(false);
            setCreating(true);
          }}
        />
      )}
      {creating && <NewTask seed={draft} close={() => setCreating(false)} />}
      <Main scroll fluid className="relative gap-3">
        <OwnershipTransfers
          graphs={transferGraphs}
          close={() => setTransferGraphs([])}
        />
        {graphs.length > 0 ? (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <TaskFigure
              icon={Workflow}
              tone="lake"
              label="Active tasks"
              value={counts.active.toLocaleString()}
              footer={`${counts.paused.toLocaleString()} paused`}
              show={() => {
                setStatus("active");
                setPage(1);
              }}
              showLabel="Show active tasks"
            />
            <TaskFigure
              icon={Play}
              tone="green"
              label="Runs today"
              value={figures.runsDay.toLocaleString()}
              trend={percentChange(figures.runsDay, figures.runsPrevDay)}
              footer="Last 24 hours"
              refresh={() => void graphsQuery.refetch()}
            />
            <TaskFigure
              icon={CircleCheck}
              tone="teal"
              label="Success rate"
              value={
                figures.rate === null ? "—" : `${figures.rate.toFixed(1)}%`
              }
              trend={pointChange(figures.rate, figures.prevRate)}
              footer="Last 30 days"
              refresh={() => void graphsQuery.refetch()}
            />
            <TaskFigure
              icon={CircleX}
              tone="rose"
              label="Failed"
              value={figures.failedDay.toLocaleString()}
              trend={countChange(
                figures.failedDay,
                figures.failedPrevDay,
                true,
              )}
              footer="Last 24 hours"
              show={() => {
                setStatus("failed");
                setPage(1);
              }}
              showLabel="Show tasks whose last run failed"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-[220px]">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder="Search tasks"
              aria-label="Search tasks"
              className="h-[26px] ps-[27px]"
            />
          </div>
          <Tabs
            value={status}
            onValueChange={(value) => {
              setStatus(value as StatusFilter);
              setPage(1);
            }}
          >
            <TabsList
              indicatorVariant="pill"
              aria-label="Filter tasks by status"
            >
              {STATUS_FILTERS.map((filter) => (
                <TabsTrigger key={filter.value} value={filter.value}>
                  {filter.label}{" "}
                  <span className="text-muted-foreground tabular-nums">
                    {counts[filter.value]}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <OwnerFilter
            owners={ownerCounts}
            value={owners}
            onChange={(next) => {
              setOwners(next);
              setPage(1);
            }}
          />
          <FilterPopover
            label="Schedule"
            options={SCHEDULE_GROUPS.map((value) => ({
              value,
              count: graphs.filter((graph) => scheduleGroup(graph) === value)
                .length,
            }))}
            value={schedules}
            onChange={(next) => {
              setSchedules(next);
              setPage(1);
            }}
          />
          <FilterPopover
            label="Last run"
            options={LAST_RUN_GROUPS.map((value) => ({
              value,
              count: graphs.filter((graph) => lastRunGroup(graph) === value)
                .length,
            }))}
            value={lastRuns}
            onChange={(next) => {
              setLastRuns(next);
              setPage(1);
            }}
          />
          <span className="ms-auto type-caption text-muted-foreground tabular-nums">
            {filtered.length} {filtered.length === 1 ? "task" : "tasks"}
          </span>
        </div>

        <div className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-surface">
          <SimpleTableViewport className="max-h-none min-h-0 flex-1 rounded-none border-0">
            <table className="w-full">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className="h-[30px] w-9 ps-3 align-middle">
                    <Checkbox
                      className="flex"
                      aria-label="Select the tasks on this page"
                      checked={pageChecked}
                      disabled={pageIds.length === 0}
                      onCheckedChange={(value) =>
                        setSelected((current) => {
                          const next = new Set(current);
                          for (const id of pageIds) {
                            if (value === true) next.add(id);
                            else next.delete(id);
                          }
                          return next;
                        })
                      }
                    />
                  </th>
                  <Th className="text-left">
                    <button
                      type="button"
                      onClick={() => setSort(sort === "asc" ? "desc" : "asc")}
                      aria-label={
                        sort === null
                          ? "Sort by task"
                          : `Sorted by task, ${sort === "asc" ? "A to Z" : "Z to A"}`
                      }
                      className="flex w-full items-center justify-between gap-1 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Task
                      <ArrowDown
                        aria-hidden="true"
                        className={cn(
                          "size-3 text-ink-secondary",
                          sort === "desc" && "rotate-180",
                        )}
                      />
                    </button>
                  </Th>
                  <Th className="w-[112px] text-left">Schedule</Th>
                  <Th className="w-[120px] text-left">Owner</Th>
                  <Th className="w-[104px] text-left whitespace-nowrap">
                    Last run
                  </Th>
                  <Th className="w-[72px] text-right">Success</Th>
                  <Th className="w-[76px] text-right whitespace-nowrap">
                    Avg time
                  </Th>
                  <Th className="w-[124px] text-left whitespace-nowrap">
                    Next run
                  </Th>
                  <Th className="hidden text-left min-[1600px]:table-cell">
                    Database
                  </Th>
                  <Th className="hidden text-left min-[1600px]:table-cell">
                    Created
                  </Th>
                  <Th className="w-[52px] text-left">On</Th>
                  <Th className="w-11 text-right">
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {graphsQuery.isLoading ? (
                  <tr>
                    <td colSpan={12} className="px-4 py-6">
                      <LoadingLines rows={5} />
                    </td>
                  </tr>
                ) : graphsQuery.isError ? (
                  <tr>
                    <td colSpan={12} className="px-4 py-6">
                      {isAccessError(graphsQuery.error) ? (
                        <EmptyState
                          icon={CircleSlash}
                          title="No access to tasks"
                          description="Your account cannot read these tasks. Ask an administrator for access."
                        />
                      ) : (
                        <EmptyState
                          variant="error"
                          icon={AlertCircle}
                          title="Could not load tasks"
                          description="The task API did not respond. Check the connection and retry."
                          action={
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void graphsQuery.refetch()}
                            >
                              Retry
                            </Button>
                          }
                        />
                      )}
                    </td>
                  </tr>
                ) : filtered.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="px-4 py-6">
                      <EmptyState
                        icon={search || status !== "all" ? SearchX : Workflow}
                        title={
                          search || status !== "all"
                            ? "No tasks match this search"
                            : "No tasks yet"
                        }
                        description={
                          search || status !== "all"
                            ? "Clear the search and filter to see every task."
                            : "A task appears here once it is created with CREATE TASK."
                        }
                        action={
                          search || status !== "all" ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setSearch("");
                                setStatus("all");
                              }}
                            >
                              Clear search
                            </Button>
                          ) : undefined
                        }
                      />
                    </td>
                  </tr>
                ) : (
                  paged.map((graph) => (
                    <TaskRow
                      key={graph.graph_id}
                      graph={graph}
                      onTransfer={
                        canTransfer
                          ? () => setTransferGraphs([graph])
                          : undefined
                      }
                      onDelete={() => setDropping([graph])}
                      onDuplicate={(seed) => {
                        setDraft(seed);
                        setCreating(true);
                      }}
                      selected={selected.has(graph.graph_id)}
                      onSelect={(on) => toggle(graph.graph_id, on)}
                      onOpen={() =>
                        void navigate({
                          to: "/tasks/$graphId",
                          params: { graphId: graph.graph_id },
                        })
                      }
                    />
                  ))
                )}
              </tbody>
            </table>
          </SimpleTableViewport>
          <TableFooterBar
            page={safePage}
            pageSize={pageSize}
            total={filtered.length}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
            pageSizes={PAGE_SIZES}
          />
        </div>
        {selectedGraphs.length > 0 ? (
          <BulkBar
            onTransfer={
              canTransfer ? () => setTransferGraphs(selectedGraphs) : undefined
            }
            selected={selectedGraphs}
            total={filtered.length}
            onSelectAll={() =>
              setSelected(new Set(filtered.map((graph) => graph.graph_id)))
            }
            onClear={() => setSelected(new Set())}
            onDelete={() => setDropping(selectedGraphs)}
          />
        ) : null}
        <DeleteTasksDialog
          graphs={dropping}
          close={() => setDropping([])}
          deleted={(ids) =>
            setSelected((current) => {
              const next = new Set(current);
              for (const id of ids) next.delete(id);
              return next;
            })
          }
        />
      </Main>
    </>
  );
}

type StatusFilter = "all" | "active" | "paused" | "failed";

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "failed", label: "Failed" },
];

function isPaused(graph: GraphSummary) {
  const triggered =
    graph.schedule_kind != null && graph.schedule_kind !== "manual";
  return triggered && graph.lifecycle_state === "SUSPENDED";
}

function matchesStatus(graph: GraphSummary, status: StatusFilter) {
  if (status === "all") return true;
  if (status === "paused") return isPaused(graph);
  if (status === "active") return !isPaused(graph);
  return graph.last_run?.state === "failed";
}

function statusCounts(graphs: GraphSummary[]): Record<StatusFilter, number> {
  return {
    all: graphs.length,
    active: graphs.filter((graph) => matchesStatus(graph, "active")).length,
    paused: graphs.filter((graph) => matchesStatus(graph, "paused")).length,
    failed: graphs.filter((graph) => matchesStatus(graph, "failed")).length,
  };
}

const RUN_LABELS: Record<string, string> = {
  success: "Succeeded",
  running: "Running",
  pending: "Pending",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

/** A run state in sentence case: `success` reads "Succeeded". */
function runStateLabel(state: string): string {
  return RUN_LABELS[state] ?? state.charAt(0).toUpperCase() + state.slice(1);
}

const tileClass = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  teal: "bg-tile-teal-bg text-tile-teal",
  rose: "bg-tile-rose-bg text-tile-rose",
} as const;

/** Share of finished runs that succeeded; cancelled runs count in neither. */
function successRate(counts: GraphSummary["run_counts"]): string {
  const finished = counts.success + counts.failed;
  if (finished === 0) return "—";
  const rate = (counts.success / finished) * 100;
  return rate === 100 ? "100%" : `${rate.toFixed(1)}%`;
}

const SCHEDULE_GROUPS = ["On a schedule", "On new data", "Not scheduled"];
const LAST_RUN_GROUPS = ["Succeeded", "Running", "Failed", "Never run"];

function scheduleGroup(graph: GraphSummary): string {
  if (graph.schedule_kind === "stream") return "On new data";
  if (graph.schedule_kind === "cron" || graph.schedule_kind === "interval")
    return "On a schedule";
  return "Not scheduled";
}

function lastRunGroup(graph: GraphSummary): string {
  const state = graph.last_run?.state;
  if (!state) return "Never run";
  if (state === "success") return "Succeeded";
  if (state === "failed") return "Failed";
  if (state === "running" || state === "pending") return "Running";
  return runStateLabel(state);
}

/** The Tasks figures, summed over the listed graphs' run windows. */
function taskFigures(graphs: GraphSummary[]) {
  const sum = (key: keyof GraphSummary["run_counts"]) =>
    graphs.reduce(
      (total, graph) => total + Number(graph.run_counts[key] ?? 0),
      0,
    );
  const rate = (success: number, finished: number) =>
    finished > 0 ? (success / finished) * 100 : null;
  return {
    runsDay: sum("runs_day"),
    runsPrevDay: sum("runs_prev_day"),
    failedDay: sum("failed_day"),
    failedPrevDay: sum("failed_prev_day"),
    rate: rate(sum("success_30d"), sum("finished_30d")),
    prevRate: rate(sum("success_prev_30d"), sum("finished_prev_30d")),
  };
}

type Trend = { label: string; up: boolean; bad: boolean; words: string };

function percentChange(now: number, before: number): Trend | undefined {
  if (before <= 0 || now === before) return undefined;
  const change = ((now - before) / before) * 100;
  return {
    label: `${change > 0 ? "+" : ""}${change.toFixed(1)}%`,
    up: change > 0,
    bad: false,
    words: "vs the 24 hours before",
  };
}

function pointChange(
  now: number | null,
  before: number | null,
): Trend | undefined {
  if (now === null || before === null) return undefined;
  const change = now - before;
  if (Math.abs(change) < 0.05) return undefined;
  return {
    label: `${change > 0 ? "+" : ""}${change.toFixed(1)}%`,
    up: change > 0,
    bad: change < 0,
    words: "points vs the 30 days before",
  };
}

function countChange(
  now: number,
  before: number,
  upIsBad: boolean,
): Trend | undefined {
  if (now === before) return undefined;
  const change = now - before;
  return {
    label: `${change > 0 ? "+" : ""}${change}`,
    up: change > 0,
    bad: upIsBad ? change > 0 : change < 0,
    words: "vs the 24 hours before",
  };
}

/** SPEC "Metric card" with a trend pill and a menu, as frame 08 draws it. */
function TaskFigure({
  icon: Icon,
  tone,
  label,
  value,
  footer,
  trend,
  show,
  showLabel,
  refresh,
}: {
  icon: LucideIcon;
  tone: keyof typeof tileClass;
  label: string;
  value: number | string;
  footer: string;
  trend?: Trend;
  show?: () => void;
  showLabel?: string;
  refresh?: () => void;
}) {
  const TrendIcon = trend?.up ? ArrowUpRight : ArrowDownRight;
  return (
    <section
      aria-label={label}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 pt-3 pb-2.5"
    >
      <div className="flex min-h-[22px] items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-[22px] items-center justify-center rounded-md [&>svg]:size-3.5",
            tileClass[tone],
          )}
        >
          <Icon />
        </span>
        <p className="min-w-0 flex-1 truncate type-body-medium text-foreground">
          {label}
        </p>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`${label} options`}
              className="text-muted-foreground"
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {show ? (
              <DropdownMenuItem onClick={show}>
                <Search />
                {showLabel}
              </DropdownMenuItem>
            ) : null}
            {refresh ? (
              <DropdownMenuItem onClick={refresh}>
                <RotateCcw />
                Refresh
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate type-figure-large text-foreground tabular-nums">
          {value}
        </p>
        {trend ? (
          <span
            className={cn(
              "inline-flex h-5 items-center gap-0.5 rounded-sm px-1.5 type-caption font-medium tabular-nums",
              trend.bad
                ? "bg-status-danger-bg text-status-danger"
                : "bg-status-success-bg text-status-success",
            )}
          >
            <TrendIcon aria-hidden="true" className="size-3" />
            {trend.label}
            <span className="sr-only"> {trend.words}</span>
          </span>
        ) : null}
      </div>
      <p className="mt-auto type-caption text-muted-foreground">{footer}</p>
    </section>
  );
}

function Th({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <th
      scope="col"
      className={cn(
        "h-[30px] px-3 type-caption font-normal text-muted-foreground",
        className,
      )}
    >
      {children}
    </th>
  );
}

function TaskRow({
  onTransfer,
  onDelete,
  onDuplicate,
  graph,
  selected,
  onSelect,
  onOpen,
}: {
  graph: GraphSummary;
  onTransfer?: () => void;
  onDelete: () => void;
  onDuplicate: (seed: TaskDraft) => void;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onOpen: () => void;
}) {
  const [errorOpen, setErrorOpen] = useState(false);
  const counts = graph.run_counts;
  const timezone = useTimezoneStore((state) => state.timezone);
  const queryClient = useQueryClient();
  const duplicate = useMutation({
    // Duplicate opens New task with each step's SQL, read through the same
    // owner-checked endpoint the task page uses. Nothing is created until Create.
    mutationFn: async () => {
      const detail = await fetchGraph(graph.graph_id);
      const steps = await Promise.all(
        detail.nodes
          .filter((node) => !node.is_finalizer)
          .map((node) => fetchTaskSQL(graph.graph_id, node.task_id)),
      );
      return {
        name: `${taskLabel(graph)}_copy`,
        sql: steps.map((step) => step.sql ?? "").filter(Boolean),
      };
    },
    onSuccess: (seed) => onDuplicate(seed),
    onError: (error: Error) =>
      toast.error(error.message || "Could not read the task to copy"),
  });
  const runMutation = useMutation({
    mutationFn: () => runGraph(graph.graph_id),
    onSuccess: () => {
      toast.success(`Run queued for ${taskLabel(graph)}`);
      void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
    },
    onError: (error: Error) =>
      toast.error(error.message || "Could not run task"),
  });
  // Scheduled and stream-triggered graphs fire on their own only while
  // started; a manual graph runs when someone runs it, whatever its state.
  const triggered =
    graph.schedule_kind != null && graph.schedule_kind !== "manual";
  const suspended = graph.lifecycle_state === "SUSPENDED";
  const lifecycleMutation = useMutation({
    mutationFn: () =>
      setGraphLifecycle(graph.graph_id, suspended ? "STARTED" : "SUSPENDED"),
    onSuccess: () => {
      toast.success(
        `${taskLabel(graph)} ${suspended ? "resumed" : "suspended"}`,
      );
      void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
    },
    onError: (error: Error) =>
      toast.error(error.message || "Could not change the task"),
  });
  return (
    <tr
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      role="link"
      tabIndex={0}
      aria-selected={selected}
      className={cn(
        "h-[34px] cursor-pointer border-b border-divider transition-colors last:border-0 focus-visible:bg-subtle focus-visible:outline-none",
        selected ? "bg-selected" : "hover:bg-subtle",
      )}
    >
      <td
        className="w-9 ps-3 align-middle"
        onClick={(event) => event.stopPropagation()}
      >
        <Checkbox
          className="flex"
          aria-label={`Select ${taskLabel(graph)}`}
          checked={selected}
          onCheckedChange={(value) => onSelect(value === true)}
        />
      </td>
      <td className="px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Workflow
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate type-body text-foreground">
            {taskLabel(graph)}
          </span>
          {triggered && suspended ? (
            <StatusBadge tone="warning">Paused</StatusBadge>
          ) : null}
        </div>
      </td>
      <td
        className="px-3 py-1.5 type-body text-foreground whitespace-nowrap"
        title={formatSchedule(graph.schedule_kind, graph.schedule_expr)}
      >
        {describeSchedule(graph.schedule_kind, graph.schedule_expr)}
      </td>
      <td className="px-3 py-1.5 type-mono text-ink-secondary">
        {graph.owner_role ?? (
          <span className="type-caption text-status-warning">
            Owner role required
          </span>
        )}
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        {graph.last_run?.state === "failed" ? (
          // The failed badge opens the run's error, as View error did.
          <button
            type="button"
            aria-label={`View error for ${taskLabel(graph)}`}
            title={formatTimestamp(graph.last_run.started_at)}
            onClick={(event) => {
              event.stopPropagation();
              setErrorOpen(true);
            }}
            className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <StatusBadge tone="danger" dot>
              Failed
            </StatusBadge>
          </button>
        ) : graph.last_run ? (
          <StatusBadge
            tone={graphRunTone(graph.last_run.state)}
            dot
            title={formatTimestamp(graph.last_run.started_at)}
          >
            {runStateLabel(graph.last_run.state)}
          </StatusBadge>
        ) : (
          <StatusBadge tone="neutral">Never run</StatusBadge>
        )}
      </td>
      <td className="px-3 py-1.5 text-right type-body text-foreground tabular-nums">
        {successRate(counts)}
      </td>
      <td className="px-3 py-1.5 text-right type-body text-foreground tabular-nums whitespace-nowrap">
        {formatAverageTime(counts.avg_duration_ms)}
      </td>
      <td className="px-3 py-1.5 type-body text-foreground tabular-nums whitespace-nowrap">
        {formatNextRun(graph.next_run_at, timezone)}
      </td>
      <td className="hidden px-3 py-1.5 type-body text-ink-secondary whitespace-nowrap min-[1600px]:table-cell">
        {databaseLabel(graph)}
      </td>
      <td className="hidden px-3 py-1.5 type-caption text-muted-foreground whitespace-nowrap tabular-nums min-[1600px]:table-cell">
        {formatTimestamp(graph.created_at)}
      </td>
      <td className="px-3 py-0" onClick={(event) => event.stopPropagation()}>
        {triggered ? (
          <Switch
            aria-label={`${suspended ? "Resume" : "Suspend"} ${taskLabel(graph)}`}
            checked={!suspended}
            disabled={lifecycleMutation.isPending || !graph.can_run}
            title={
              suspended
                ? "Start running on its schedule or stream data"
                : "Stop starting new runs; a running run finishes"
            }
            onCheckedChange={() => lifecycleMutation.mutate()}
          />
        ) : (
          <span className="type-caption text-muted-foreground">Manual</span>
        )}
      </td>
      <td
        className="w-10 pe-3 py-0 text-right"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Actions for ${taskLabel(graph)}`}
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[220px]">
            {graph.last_run?.state === "failed" ? (
              <DropdownMenuItem
                disabled={runMutation.isPending || !graph.can_run}
                title={
                  graph.can_run
                    ? undefined
                    : graph.owner_role
                      ? `Activate ${graph.owner_role} to run`
                      : "Assign one owner role to all nodes before running"
                }
                onClick={() => runMutation.mutate()}
              >
                <RotateCcw />
                Retry failed run
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              aria-label={`Run ${taskLabel(graph)}`}
              disabled={runMutation.isPending || !graph.can_run}
              title={
                graph.can_run
                  ? undefined
                  : graph.owner_role
                    ? `Activate ${graph.owner_role} to run`
                    : "Assign one owner role to all nodes before running"
              }
              onClick={() => runMutation.mutate()}
            >
              <Play />
              {runMutation.isPending ? "Starting..." : "Run now"}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onOpen}>
              <History />
              View runs
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onOpen}>
              <Pencil />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={duplicate.isPending}
              onClick={() => duplicate.mutate()}
            >
              <Copy />
              Duplicate
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!onTransfer} onClick={onTransfer}>
              <UserCog />
              Change owner…
            </DropdownMenuItem>
            {triggered ? (
              <DropdownMenuItem
                disabled={lifecycleMutation.isPending || !graph.can_run}
                onClick={() => lifecycleMutation.mutate()}
              >
                {suspended ? <CirclePlay /> : <CirclePause />}
                {suspended ? "Resume" : "Pause"}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={onDelete}>
              <Trash2 />
              Delete task…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {graph.last_run?.state === "failed" ? (
          <RunErrorDialog
            runId={graph.last_run.id}
            taskName={taskLabel(graph)}
            open={errorOpen}
            onOpenChange={setErrorOpen}
          />
        ) : null}
      </td>
    </tr>
  );
}

/**
 * 08e: filter by owner role. The roles and counts come from the listed
 * tasks; the choice applies only on Apply.
 */
function OwnerFilter({
  owners,
  value,
  onChange,
}: {
  owners: Array<[string, number]>;
  value: string[];
  onChange: (owners: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(value);
  const [query, setQuery] = useState("");
  const shown = owners.filter(([role]) =>
    role.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const label =
    value.length === 0
      ? "Any role"
      : value.length === 1
        ? value[0]
        : `${value.length} roles`;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDraft(value);
          setQuery("");
        }
      }}
    >
      <div className="inline-flex h-[22px] items-center rounded-sm border border-border type-caption">
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Owner: ${label}`}
            className={cn(
              "inline-flex h-full items-center gap-1 rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <span className="text-muted-foreground">Owner</span>
            <span className="text-foreground">{label}</span>
          </button>
        </PopoverTrigger>
        {value.length > 0 ? (
          <button
            type="button"
            aria-label="Clear owner filter"
            onClick={() => onChange([])}
            className="inline-flex h-full items-center pe-1.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        ) : null}
      </div>
      <PopoverContent align="start" className="w-[260px] rounded-xl p-0">
        <div className="flex h-[30px] items-center gap-1.5 border-b border-border px-2">
          <Search
            aria-hidden="true"
            className="size-[13px] text-muted-foreground"
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search roles"
            aria-label="Search roles"
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          role="group"
          aria-label="Owner roles"
          className="flex max-h-64 flex-col gap-px overflow-y-auto p-1"
        >
          {shown.length === 0 ? (
            <p className="px-2 py-1.5 type-caption text-muted-foreground">
              {owners.length === 0
                ? "No task has an owner role"
                : "No role matches"}
            </p>
          ) : (
            shown.map(([role, count]) => (
              <label
                key={role}
                className="flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-muted"
              >
                <Checkbox
                  checked={draft.includes(role)}
                  onCheckedChange={(on) =>
                    setDraft((current) =>
                      on === true
                        ? [...current, role]
                        : current.filter((item) => item !== role),
                    )
                  }
                />
                <span className="min-w-0 flex-1 truncate type-mono text-foreground">
                  {role}
                </span>
                <span className="type-caption text-muted-foreground tabular-nums">
                  {count}
                </span>
              </label>
            ))
          )}
        </div>
        <div className="flex h-10 items-center gap-2 border-t border-border ps-3 pe-2">
          <span className="flex-1 type-caption text-muted-foreground">
            {draft.length} selected
          </span>
          <Button variant="ghost" size="sm" onClick={() => setDraft([])}>
            Clear
          </Button>
          <Button
            size="sm"
            onClick={() => {
              onChange(draft);
              setOpen(false);
            }}
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * 08d: actions for the selected tasks. Each runs through the same per-task
 * endpoint as the row menu, so ownership checks apply task by task.
 */
function BulkBar({
  onTransfer,
  onDelete,
  selected,
  total,
  onSelectAll,
  onClear,
}: {
  selected: GraphSummary[];
  onTransfer?: () => void;
  onDelete: () => void;
  total: number;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const runnable = selected.filter((graph) => graph.can_run);
  const triggered = runnable.filter(
    (graph) => graph.schedule_kind != null && graph.schedule_kind !== "manual",
  );
  const toPause = triggered.filter(
    (graph) => graph.lifecycle_state !== "SUSPENDED",
  );
  const toResume = triggered.filter(
    (graph) => graph.lifecycle_state === "SUSPENDED",
  );

  const apply = async (
    graphs: GraphSummary[],
    action: (graph: GraphSummary) => Promise<unknown>,
    done: string,
  ) => {
    setBusy(true);
    const results = await Promise.allSettled(graphs.map(action));
    setBusy(false);
    const failed = results.filter((result) => result.status === "rejected");
    const ok = results.length - failed.length;
    if (ok > 0) toast.success(`${done} ${ok} ${ok === 1 ? "task" : "tasks"}`);
    if (failed.length > 0)
      toast.error(
        `${failed.length} ${failed.length === 1 ? "task" : "tasks"} could not change`,
      );
    void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
  };

  return (
    // A zero-height sticky rail keeps the bar floating over the table foot
    // at the foot of the page without taking layout space (08d).
    <div className="pointer-events-none sticky bottom-0 z-10 mt-auto flex h-0 justify-center">
      <div
        role="toolbar"
        aria-label="Selected tasks"
        className="pointer-events-auto flex h-10 w-fit max-w-full -translate-y-[calc(100%-4px)] items-center gap-1.5 rounded-lg border border-border bg-surface ps-3 pe-1.5 shadow-md"
      >
        <Checkbox
          aria-label="Deselect all tasks"
          checked={selected.length === total ? true : "indeterminate"}
          onCheckedChange={onClear}
        />
        <span className="ms-1 type-body-medium text-foreground tabular-nums whitespace-nowrap">
          {selected.length} of {total} selected
        </span>
        {selected.length < total ? (
          <button
            type="button"
            onClick={onSelectAll}
            className="rounded-xs px-1 type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring whitespace-nowrap"
          >
            Select all {total}
          </button>
        ) : null}
        <span aria-hidden="true" className="mx-1 h-[18px] w-px bg-border" />
        <Button
          variant="ghost"
          size="sm"
          disabled={busy || runnable.length === 0}
          onClick={() =>
            void apply(
              runnable,
              (graph) => runGraph(graph.graph_id),
              "Queued runs for",
            )
          }
        >
          <Play />
          Run now
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy || toPause.length === 0}
          onClick={() =>
            void apply(
              toPause,
              (graph) => setGraphLifecycle(graph.graph_id, "SUSPENDED"),
              "Paused",
            )
          }
        >
          <CirclePause />
          Pause
        </Button>
        {toResume.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() =>
              void apply(
                toResume,
                (graph) => setGraphLifecycle(graph.graph_id, "STARTED"),
                "Resumed",
              )
            }
          >
            <CirclePlay />
            Resume
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy || !onTransfer}
          onClick={onTransfer}
        >
          <UserCog />
          Change owner
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onDelete}>
          <Trash2 />
          Delete
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear selection"
          onClick={onClear}
        >
          <X />
        </Button>
      </div>
    </div>
  );
}

/**
 * Delete task (08c, 08d): drops each graph's tasks, children first, as the
 * active role. The engine and the owner rule decide; a refusal names what
 * was already dropped.
 */
function DeleteTasksDialog({
  graphs,
  close,
  deleted,
}: {
  graphs: GraphSummary[];
  close: () => void;
  deleted: (graphIds: string[]) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const one = graphs.length === 1 ? graphs[0] : null;
  const steps = graphs.reduce((total, graph) => total + graph.node_count, 0);
  const remove = async () => {
    setBusy(true);
    const results = await Promise.allSettled(
      graphs.map((graph) => dropGraph(graph.graph_id)),
    );
    setBusy(false);
    const done = graphs
      .filter((_, index) => results[index].status === "fulfilled")
      .map((graph) => graph.graph_id);
    const refused = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as Error] : [],
    );
    if (done.length > 0)
      toast.success(
        `Deleted ${done.length} ${done.length === 1 ? "task" : "tasks"}`,
      );
    for (const error of refused)
      toast.error(error.message || "Could not delete the task");
    deleted(done);
    void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
    close();
  };
  return (
    <ConfirmDialog
      open={graphs.length > 0}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      title={
        one ? `Delete ${taskLabel(one)}?` : `Delete ${graphs.length} tasks?`
      }
      desc={`This drops ${steps === 1 ? "its step" : `all ${steps} steps`} and the schedule. It cannot be undone.`}
      confirmText={one ? "Delete task" : `Delete ${graphs.length} tasks`}
      destructive
      isLoading={busy}
      handleConfirm={() => void remove()}
    />
  );
}
