import { Fragment, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  ListTree,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import {
  SimpleTablePagination,
  SimpleTableViewport,
} from "@/components/data-table/simple-table-controls";
import { fetchGraph, fetchGraphRun, fetchGraphRunsPage } from "./api";
import { RunErrorDialog } from "./run-error-dialog";
import {
  formatDuration,
  formatTimestamp,
  graphRunTone,
  isAccessError,
  taskRunTone,
} from "./presentation";

const PAGE_SIZE = 10;

const TONE_DOT: Record<string, string> = {
  success: "bg-status-success",
  danger: "bg-status-danger",
  info: "bg-status-info",
  warning: "bg-status-warning",
  neutral: "bg-status-neutral",
};

/** A run state as a dot and a label: status is never colour alone. */
function StateDot({ state, tone }: { state: string; tone: string }) {
  return (
    <span className="flex items-center gap-1.5 type-body text-foreground">
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])}
      />
      {state.charAt(0).toUpperCase() + state.slice(1)}
    </span>
  );
}

/**
 * Paginated run history for one graph. The page is server-side: the request
 * carries `limit`/`offset`, and the response's `count` (the full history size)
 * drives the controls, so a graph with thousands of runs never loads them all.
 */
export function RunHistory({ graphId }: { graphId: string }) {
  const [page, setPage] = useState(1);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  const runsQuery = useQuery({
    queryKey: ["task-orchestration", "graph-runs", graphId, page],
    queryFn: ({ signal }) =>
      fetchGraphRunsPage(
        graphId,
        { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
        signal,
      ),
    placeholderData: keepPreviousData,
  });

  const runs = runsQuery.data?.runs ?? [];
  const total = runsQuery.data?.count ?? 0;

  if (runsQuery.isError) {
    return isAccessError(runsQuery.error) ? (
      <EmptyState
        icon={CircleSlash}
        title="Run history not available"
        description="You do not have access to this task run history."
      />
    ) : (
      <EmptyState
        variant="error"
        icon={AlertCircle}
        title="Could not load run history"
        description="The task API did not respond. Retry to load the runs."
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runsQuery.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  }

  if (!runsQuery.isLoading && runs.length === 0) {
    return (
      <EmptyState
        icon={ListTree}
        title="No runs recorded yet"
        description="A run appears here after the task fires manually, on schedule, or from a stream."
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="relative min-h-0 flex-1">
        <SimpleTableViewport className="max-h-full h-full">
          <table className="w-full">
            <thead className="border-b border-border">
              <tr>
                <th className="w-8" />
                <th className="h-[30px] px-3 text-start font-normal type-caption text-muted-foreground">
                  Started
                </th>
                <th className="h-[30px] px-3 text-start font-normal type-caption text-muted-foreground">
                  Finished
                </th>
                <th className="h-[30px] px-3 text-start font-normal type-caption text-muted-foreground">
                  State
                </th>
                <th className="h-[30px] px-3 text-start font-normal type-caption text-muted-foreground">
                  Trigger
                </th>
                <th className="h-[30px] px-3 text-end font-normal type-caption text-muted-foreground">
                  Duration
                </th>
              </tr>
            </thead>
            <tbody>
              {runsQuery.isLoading ? (
                <tr>
                  <td colSpan={6} className="px-3 py-4">
                    <LoadingLines rows={4} />
                  </td>
                </tr>
              ) : (
                runs.map((run) => {
                  const expanded = expandedRunId === run.id;
                  return (
                    <Fragment key={run.id}>
                      <tr
                        onClick={() =>
                          setExpandedRunId(expanded ? null : run.id)
                        }
                        className={cn(
                          "h-[34px] cursor-pointer border-b border-divider transition-colors hover:bg-subtle",
                          expanded && "bg-selected hover:bg-selected",
                        )}
                      >
                        <td className="ps-3 text-muted-foreground">
                          {expanded ? (
                            <ChevronDown
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          ) : (
                            <ChevronRight
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          )}
                        </td>
                        <td className="px-3 type-body whitespace-nowrap text-foreground tabular-nums">
                          {formatTimestamp(run.started_at)}
                        </td>
                        <td className="px-3 type-body whitespace-nowrap text-ink-secondary tabular-nums">
                          {formatTimestamp(run.finished_at)}
                        </td>
                        <td className="px-3">
                          <div className="flex items-center gap-2">
                            <StateDot
                              state={run.state}
                              tone={graphRunTone(run.state)}
                            />
                            {run.state === "failed" ? (
                              <RunErrorDialog
                                runId={run.id}
                                taskName={graphId}
                              />
                            ) : null}
                          </div>
                        </td>
                        <td className="px-3 type-body text-ink-secondary">
                          {run.trigger_type}
                        </td>
                        <td className="px-3 text-end type-body whitespace-nowrap text-ink-secondary tabular-nums">
                          {formatDuration(run.started_at, run.finished_at)}
                        </td>
                      </tr>
                      {expanded ? (
                        <tr className="border-b border-divider bg-subtle">
                          <td colSpan={6} className="px-3 py-3">
                            <RunNodes graphId={graphId} runId={run.id} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </SimpleTableViewport>
      </div>

      <SimpleTablePagination
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        onPageChange={(next) => {
          setPage(next);
          setExpandedRunId(null);
        }}
        onPageSizeChange={() => {}}
      />
    </div>
  );
}

function RunNodes({ graphId, runId }: { graphId: string; runId: string }) {
  const runQuery = useQuery({
    queryKey: ["task-orchestration", "run", runId],
    queryFn: ({ signal }) => fetchGraphRun(runId, signal),
  });
  // Same query as the task detail page, so this is normally a cache hit. A
  // node run whose task was dropped since keeps its id as the label.
  const graphQuery = useQuery({
    queryKey: ["task-orchestration", "graph", graphId],
    queryFn: ({ signal }) => fetchGraph(graphId, signal),
  });
  const taskNames = new Map(
    (graphQuery.data?.nodes ?? []).map((node) => [node.task_id, node.name]),
  );

  if (runQuery.isLoading) return <LoadingLines rows={3} />;
  if (runQuery.isError) {
    return (
      <EmptyState
        variant="error"
        icon={AlertCircle}
        title="Could not load this run"
        description="The task API did not respond. Retry to load the node runs."
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runQuery.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  }

  const nodes = runQuery.data?.node_runs ?? [];
  if (nodes.length === 0) {
    return (
      <EmptyState
        icon={ListTree}
        title="No node runs for this run"
        description="The graph run has no recorded node executions yet."
      />
    );
  }

  return (
    <div className="space-y-3">
      {runQuery.data?.run.execution_user ? (
        <p className="break-words type-caption text-ink-secondary">
          Executed as {runQuery.data.run.execution_user}
          {runQuery.data.run.execution_role
            ? ` · ${runQuery.data.run.execution_role}`
            : ""}
        </p>
      ) : null}
      <ul className="space-y-2">
        {nodes.map((node) => (
          <li
            key={node.id}
            className="rounded-xl border border-border bg-surface px-3 py-2.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">
                {(node.task_id && taskNames.get(node.task_id)) ??
                  node.task_id ??
                  node.id}
              </span>
              <StateDot state={node.state} tone={taskRunTone(node.state)} />
              <span className="type-caption text-muted-foreground">
                {node.delegated ? "Delegated" : "Local"}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 type-caption text-ink-secondary tabular-nums sm:grid-cols-4">
              <div>
                <dt className="text-muted-foreground">Attempt</dt>
                <dd>{node.attempt}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Started</dt>
                <dd>{formatTimestamp(node.started_at)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Finished</dt>
                <dd>{formatTimestamp(node.finished_at)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Duration</dt>
                <dd>{formatDuration(node.started_at, node.finished_at)}</dd>
              </div>
            </dl>
            {node.error_message ? (
              <div className="mt-2">
                <p className="mb-1 flex items-center gap-1.5 type-caption text-status-danger">
                  <AlertCircle aria-hidden="true" className="size-3" />
                  Error
                </p>
                <pre className="overflow-x-auto rounded-lg bg-status-danger-bg px-2.5 py-2 type-mono whitespace-pre-wrap text-status-danger">
                  {node.error_message}
                </pre>
              </div>
            ) : null}
            {node.output ? (
              <div className="mt-2">
                <p className="mb-1 type-caption text-muted-foreground">
                  Output
                </p>
                <pre className="max-h-64 overflow-auto rounded-lg bg-subtle px-2.5 py-2 type-mono whitespace-pre-wrap">
                  {node.output}
                </pre>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
