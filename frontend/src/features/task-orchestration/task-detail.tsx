import { useCallback, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircle,
  ChevronLeft,
  CircleSlash,
  Play,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  fetchGraph,
  fetchGraphs,
  runGraph,
  setGraphLifecycle,
  type GraphNode,
  type GraphSummary,
} from "./api";
import {
  describeSchedule,
  formatSchedule,
  isAccessError,
} from "./presentation";
import { RunHistoryDrawer } from "./run-history-drawer";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { TaskFlow } from "./task-flow";
import { TaskStepInspector } from "./task-step-inspector";
import { getTimezone } from "@/stores/timezone-store";

/** The status line under the task name: a dot and a plain sentence. */
function taskStatus(
  summary: GraphSummary | undefined,
  anchor: GraphNode | undefined,
  nodeCount: number,
): { tone: string; text: string } {
  const steps = `${nodeCount} ${nodeCount === 1 ? "step" : "steps"}`;
  if (!summary) {
    return {
      tone: "bg-status-neutral",
      text: `${steps} · ${formatSchedule(anchor?.schedule_kind, anchor?.schedule_expr)}`,
    };
  }
  const runs = `${summary.run_counts.total} ${summary.run_counts.total === 1 ? "run" : "runs"}`;
  if (summary.last_run?.state === "failed") {
    const at = summary.last_run.finished_at ?? summary.last_run.started_at;
    const time = at
      ? new Intl.DateTimeFormat("en-GB", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: getTimezone(),
        }).format(new Date(at))
      : null;
    return {
      tone: "bg-status-danger",
      text: `Last run failed${time ? ` at ${time}` : ""} · ${runs}`,
    };
  }
  if (summary.last_run?.state === "running") {
    return { tone: "bg-status-info", text: `Running · ${runs}` };
  }
  const triggered =
    summary.schedule_kind != null && summary.schedule_kind !== "manual";
  if (!triggered) {
    return { tone: "bg-status-neutral", text: `Runs on demand · ${runs}` };
  }
  return summary.lifecycle_state === "SUSPENDED"
    ? { tone: "bg-status-warning", text: `Paused · ${runs}` }
    : { tone: "bg-status-success", text: `Active · ${runs}` };
}

/**
 * One task as a full page (frame 09): a header with the task's state and
 * actions, the run graph on the canvas with its run history in a drawer, and
 * the selected step in an inspector on the right.
 */
export default function TaskDetail({ graphId }: { graphId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const bodyRef = useRef<HTMLDivElement>(null);
  // The height the drawer currently occupies, so the flow can centre itself in
  // the space that stays visible rather than behind the drawer.
  const [drawerInset, setDrawerInset] = useState(0);
  // undefined: nothing chosen yet, so the page opens on a step (frame 09);
  // null: the reader closed the inspector.
  const [selected, setSelected] = useState<string | null | undefined>();
  const [historyOpen, setHistoryOpen] = useState(false);

  const detailQuery = useQuery({
    queryKey: ["task-orchestration", "graph", graphId],
    queryFn: ({ signal }) => fetchGraph(graphId, signal),
  });
  // The list carries the task's lifecycle, owner and run counts.
  const listQuery = useQuery({
    queryKey: ["task-orchestration", "graphs"],
    queryFn: ({ signal }) => fetchGraphs(signal),
  });
  const summary = listQuery.data?.graphs?.find(
    (graph) => graph.graph_id === graphId,
  );

  const runMutation = useMutation({
    mutationFn: () => runGraph(graphId),
    onSuccess: () => {
      toast.success(`Run queued for ${graphId}`);
      void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
    },
    onError: (error: Error) =>
      toast.error(error.message || "Could not run task"),
  });
  const suspended = summary?.lifecycle_state === "SUSPENDED";
  const lifecycleMutation = useMutation({
    mutationFn: () =>
      setGraphLifecycle(graphId, suspended ? "STARTED" : "SUSPENDED"),
    onSuccess: () => {
      toast.success(`${graphId} ${suspended ? "resumed" : "paused"}`);
      void queryClient.invalidateQueries({ queryKey: ["task-orchestration"] });
    },
    onError: (error: Error) =>
      toast.error(error.message || "Could not change the task"),
  });

  const handleInsetChange = useCallback((inset: number) => {
    setDrawerInset(inset);
  }, []);

  const detail = detailQuery.data;
  const anchor = detail?.nodes.find((node) => !node.is_finalizer);
  const failedNode = detail?.nodes.find((node) => node.last_state === "failed");
  const shown =
    selected === undefined ? (failedNode ?? anchor)?.name : selected;
  const selectedNode = detail?.nodes.find((node) => node.name === shown);
  const trigger = useMemo(
    () =>
      anchor?.schedule_kind && anchor.schedule_kind !== "manual"
        ? {
            title: describeSchedule(anchor.schedule_kind, anchor.schedule_expr),
            caption: `${anchor.schedule_kind === "stream" ? "Stream" : "Schedule"}${
              anchor.timezone ? ` · ${anchor.timezone}` : ""
            }`,
          }
        : undefined,
    [anchor],
  );
  const back = () => void navigate({ to: "/tasks" });
  usePageBreadcrumb(["Tasks", graphId]);

  if (detailQuery.isError) {
    const access = isAccessError(detailQuery.error);
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-5">
        <EmptyState
          variant={access ? undefined : "error"}
          icon={access ? CircleSlash : AlertCircle}
          title={
            access ? "Task not found or no access" : "Could not load this task"
          }
          description={
            access
              ? "This task does not exist, or your account cannot read it."
              : "The task API did not respond. Retry to load the task."
          }
          action={
            access ? (
              <Button variant="outline" size="sm" onClick={back}>
                Back to tasks
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void detailQuery.refetch()}
              >
                Retry
              </Button>
            )
          }
        />
      </div>
    );
  }

  const status = taskStatus(summary, anchor, detail?.node_count ?? 0);
  const triggered =
    summary?.schedule_kind != null && summary.schedule_kind !== "manual";
  const canRun = summary?.can_run !== false;
  const schedule = anchor
    ? `${formatSchedule(anchor.schedule_kind, anchor.schedule_expr)}${
        anchor.timezone ? ` · ${anchor.timezone}` : ""
      }`
    : undefined;
  const lastFailed = summary?.last_run?.state === "failed" && failedNode;
  const skipped = detail?.nodes.some((node) => node.last_state === "skipped");
  const note = lastFailed
    ? `The last run stopped at ${failedNode.name}.${skipped ? " Later steps were skipped." : ""}`
    : summary?.owner_role
      ? `Runs as ${summary.owner_role}${trigger ? "" : schedule ? ` · ${schedule}` : ""}`
      : trigger
        ? undefined
        : schedule;

  return (
    <div data-layout="fixed" className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Header className="h-[60px] gap-2.5 border-b border-border px-4 py-0">
          <Button
            variant="outline"
            size="icon-sm"
            className="shrink-0"
            onClick={back}
            aria-label="Back to tasks"
          >
            <ChevronLeft />
          </Button>
          <div className="flex min-w-0 flex-1 flex-col">
            <h1 className="truncate type-body-medium text-foreground">
              {detail?.graph_id ?? graphId}
            </h1>
            {detail ? (
              <p className="flex min-w-0 items-center gap-1.5 type-caption text-ink-secondary">
                <span
                  aria-hidden="true"
                  className={cn("size-1.5 shrink-0 rounded-full", status.tone)}
                />
                <span className="truncate">{status.text}</span>
              </p>
            ) : null}
          </div>
          {triggered && canRun ? (
            <label className="flex shrink-0 items-center gap-2 type-body text-foreground">
              <Switch
                checked={!suspended}
                disabled={lifecycleMutation.isPending}
                onCheckedChange={() => lifecycleMutation.mutate()}
              />
              Active
            </label>
          ) : null}
          {canRun ? (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled={runMutation.isPending}
              onClick={() => runMutation.mutate()}
            >
              {lastFailed ? <RotateCcw /> : <Play />}
              {lastFailed ? "Retry run" : "Run now"}
            </Button>
          ) : null}
        </Header>

        <div
          ref={bodyRef}
          data-layout="fixed"
          className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          <div className="absolute inset-0">
            <TaskFlow
              key={graphId}
              nodes={detail?.nodes ?? []}
              edges={detail?.edges ?? []}
              isLoading={detailQuery.isLoading}
              isError={detailQuery.isError}
              onRetry={() => void detailQuery.refetch()}
              bottomInset={drawerInset}
              selectedName={selectedNode ? selectedNode.name : null}
              onSelect={setSelected}
              note={note}
              noteTone={lastFailed ? "danger" : "neutral"}
              trigger={trigger}
            />
          </div>

          {historyOpen ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col justify-end">
              <RunHistoryDrawer
                graphId={graphId}
                containerRef={bodyRef}
                onInsetChange={handleInsetChange}
              />
            </div>
          ) : null}
        </div>
      </div>

      {selectedNode ? (
        <TaskStepInspector
          key={selectedNode.task_id}
          graphId={graphId}
          node={selectedNode}
          onClose={() => setSelected(null)}
          onOpenAllRuns={() => setHistoryOpen(true)}
          className="fixed inset-y-0 end-0 z-40 w-full max-w-[360px] border-s border-border shadow-lg lg:static lg:z-auto lg:w-[360px] lg:shadow-none"
        />
      ) : null}
    </div>
  );
}
