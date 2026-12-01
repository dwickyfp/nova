import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { useNevaSurface } from "@/features/assistant/neva-surface-hook";
import { defineNevaCapability } from "@/features/assistant/surface-registry";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  AlertCircle,
  CircleCheck,
  CirclePause,
  CirclePlay,
  CircleX,
  Ellipsis,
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
import {
  SimpleTablePagination,
  SimpleTableViewport,
} from "@/components/data-table/simple-table-controls";
import {
  fetchGraphs,
  runGraph,
  setGraphLifecycle,
  type GraphSummary,
} from "./api";
import { RunErrorDialog } from "./run-error-dialog";
import {
  formatSchedule,
  formatTimestamp,
  graphRunTone,
  isAccessError,
} from "./presentation";

const PAGE_SIZE = 10;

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
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [owners, setOwners] = useState<string[]>([]);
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
    const byStatus = graphs.filter(
      (graph) =>
        matchesStatus(graph, status) &&
        (owners.length === 0 || owners.includes(graph.owner_role ?? "")),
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
      ].some((value) => value.toLowerCase().includes(normalized)),
    );
  }, [graphs, search, status, owners]);

  useNevaSurface({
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
      defineNevaCapability({
        name: "surface.refresh",
        risk: "safe",
        argsSchema: z.object({}),
        execute: () => graphsQuery.refetch({ throwOnError: true }),
      }),
      defineNevaCapability({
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
      defineNevaCapability({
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

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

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
  const totals = graphs.reduce(
    (sum, graph) => ({
      total: sum.total + graph.run_counts.total,
      success: sum.success + graph.run_counts.success,
    }),
    { total: 0, success: 0 },
  );

  return (
    <>
      <Header>
        <PageHeader
          className="flex-1"
          title="Tasks"
          description="Scheduled pipelines. Each task runs as its owner role. Open a task to inspect its flow and history."
        />
      </Header>
      <Main scroll fluid className="gap-3">
        {graphs.length > 0 ? (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <TaskFigure
              icon={Workflow}
              tone="lake"
              label="Active tasks"
              value={counts.active}
              footer={`${counts.paused} paused`}
            />
            <TaskFigure
              icon={Play}
              tone="green"
              label="Runs"
              value={totals.total}
              footer="All recorded runs"
            />
            <TaskFigure
              icon={CircleCheck}
              tone="teal"
              label="Success rate"
              value={
                totals.total > 0
                  ? `${((totals.success / totals.total) * 100).toFixed(1)}%`
                  : "—"
              }
              footer="All recorded runs"
            />
            <TaskFigure
              icon={CircleX}
              tone="rose"
              label="Failed"
              value={counts.failed}
              footer="Tasks whose last run failed"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-[220px]">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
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
              className="ps-8"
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
          <span className="ms-auto type-caption text-muted-foreground tabular-nums">
            {filtered.length} {filtered.length === 1 ? "task" : "tasks"}
          </span>
        </div>

        <div className="min-h-[200px] min-w-0 flex-1">
          <SimpleTableViewport className="max-h-full h-full rounded-xl bg-surface [&>table>tbody]:bg-surface [&>table>thead]:bg-surface">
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
                  <Th className="text-left">Task</Th>
                  <Th className="text-left">Schedule</Th>
                  <Th className="text-left">Owner</Th>
                  <Th className="text-left whitespace-nowrap">Last run</Th>
                  <Th className="text-right">Runs</Th>
                  <Th className="text-right">Succeeded</Th>
                  <Th className="text-right">Failed</Th>
                  <Th className="hidden text-left min-[1600px]:table-cell">
                    Database
                  </Th>
                  <Th className="hidden text-left min-[1600px]:table-cell">
                    Created
                  </Th>
                  <Th className="text-left">On</Th>
                  <Th className="text-right">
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
        </div>

        <SimpleTablePagination
          page={safePage}
          pageSize={PAGE_SIZE}
          total={filtered.length}
          onPageChange={setPage}
          onPageSizeChange={() => {}}
        />
        {selectedGraphs.length > 0 ? (
          <BulkBar
            selected={selectedGraphs}
            total={filtered.length}
            onSelectAll={() =>
              setSelected(new Set(filtered.map((graph) => graph.graph_id)))
            }
            onClear={() => setSelected(new Set())}
          />
        ) : null}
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

/** A summary figure counted from the listed tasks (SPEC "Metric card", no trend). */
function TaskFigure({
  icon: Icon,
  tone,
  label,
  value,
  footer,
}: {
  icon: LucideIcon;
  tone: keyof typeof tileClass;
  label: string;
  value: number | string;
  footer: string;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-[7px] rounded-xl border border-border bg-surface pt-3 pr-3.5 pb-2 pl-3.5">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-[22px] items-center justify-center rounded-md [&>svg]:size-3.5",
            tileClass[tone],
          )}
        >
          <Icon />
        </span>
        <p className="type-body-medium text-foreground">{label}</p>
      </div>
      <p className="type-figure-large text-foreground tabular-nums">{value}</p>
      <p className="border-t border-divider pt-1.5 type-caption text-muted-foreground">
        {footer}
      </p>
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
  graph,
  selected,
  onSelect,
  onOpen,
}: {
  graph: GraphSummary;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onOpen: () => void;
}) {
  const [errorOpen, setErrorOpen] = useState(false);
  const counts = graph.run_counts;
  const queryClient = useQueryClient();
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
      <td className="px-3 py-1.5 type-body text-foreground whitespace-nowrap">
        {formatSchedule(graph.schedule_kind, graph.schedule_expr)}
      </td>
      <td className="px-3 py-1.5 type-mono text-ink-secondary">
        {graph.owner_role ?? (
          <span className="type-caption text-status-warning">
            Owner role required
          </span>
        )}
      </td>
      <td className="px-3 py-1.5 whitespace-nowrap">
        <div className="flex items-center gap-2">
          {graph.last_run ? (
            <StatusBadge tone={graphRunTone(graph.last_run.state)} dot>
              {runStateLabel(graph.last_run.state)}
            </StatusBadge>
          ) : (
            <StatusBadge tone="neutral">Never run</StatusBadge>
          )}
          {graph.last_run ? (
            <span className="type-caption text-muted-foreground tabular-nums">
              {formatTimestamp(graph.last_run.started_at)}
            </span>
          ) : null}
        </div>
      </td>
      <td className="px-3 py-1.5 text-right type-body tabular-nums">
        {counts.total}
      </td>
      <td className="px-3 py-1.5 text-right type-body tabular-nums">
        {counts.success}
      </td>
      <td
        className={cn(
          "px-3 py-1.5 text-right type-body tabular-nums",
          counts.failed > 0 ? "text-status-danger" : "text-muted-foreground",
        )}
      >
        {counts.failed}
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
            {graph.last_run?.state === "failed" ? (
              <DropdownMenuItem onClick={() => setErrorOpen(true)}>
                <AlertCircle />
                View error
              </DropdownMenuItem>
            ) : null}
            {triggered ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={lifecycleMutation.isPending || !graph.can_run}
                  onClick={() => lifecycleMutation.mutate()}
                >
                  {suspended ? <CirclePlay /> : <CirclePause />}
                  {suspended ? "Resume" : "Pause"}
                </DropdownMenuItem>
              </>
            ) : null}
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
  selected,
  total,
  onSelectAll,
  onClear,
}: {
  selected: GraphSummary[];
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
    // without taking layout space (08d).
    <div className="pointer-events-none sticky bottom-0 z-10 flex h-0 justify-center">
      <div
        role="toolbar"
        aria-label="Selected tasks"
        className="pointer-events-auto flex h-10 w-fit max-w-full -translate-y-[calc(100%+12px)] items-center gap-1.5 rounded-lg border border-border bg-surface ps-3 pe-1.5 shadow-md"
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
        <Button
          variant="ghost"
          size="sm"
          disabled={busy || toResume.length === 0}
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
