import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetchGraphs, type GraphSummary } from "@/features/task-orchestration/api";
import { describeSchedule } from "@/features/task-orchestration/presentation";

const ROWS = 4;

const RUN_LABELS: Record<string, string> = {
  success: "Succeeded",
  running: "Running",
  pending: "Pending",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

function ranToday(graph: GraphSummary, now: Date): boolean {
  const started = graph.last_run?.started_at;
  return Boolean(started && new Date(started).toDateString() === now.toDateString());
}

function clock(value: string): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

/**
 * Frame T1 "Tasks today": the task graphs the active role can read that ran
 * today, with their schedule, last run and its result. The subtitle totals
 * today's runs and failures from the same list.
 */
export function TasksTodayCard({ now }: { now: Date }) {
  const navigate = useNavigate();
  const graphs = useQuery({
    queryKey: ["dashboard", "tasks-today"],
    queryFn: ({ signal }) => fetchGraphs(signal),
    staleTime: 60_000,
  });
  const all = graphs.data?.graphs ?? [];
  const today = all.filter((graph) => ranToday(graph, now));
  const runs = all.reduce((sum, graph) => sum + (graph.run_counts.runs_day ?? 0), 0);
  const failed = all.reduce((sum, graph) => sum + (graph.run_counts.failed_day ?? 0), 0);

  return (
    <section
      aria-labelledby="home-tasks-today-title"
      className="flex min-w-0 flex-1 flex-col gap-2 rounded-xl border border-border bg-surface px-4 pt-3.5 pb-2"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id="home-tasks-today-title" className="type-title-section text-foreground">
          Tasks today
        </h2>
        {graphs.data ? (
          <p className="type-caption text-muted-foreground tabular-nums">
            {`${runs.toLocaleString()} ${runs === 1 ? "run" : "runs"} · ${failed.toLocaleString()} failed`}
          </p>
        ) : null}
      </div>
      {graphs.isLoading ? (
        <p className="py-1 type-caption text-muted-foreground">Loading tasks…</p>
      ) : graphs.isError ? (
        <p className="py-1 type-caption text-muted-foreground">Tasks could not be loaded.</p>
      ) : today.length === 0 ? (
        <p className="py-1 type-caption text-muted-foreground">No task ran today.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Task</TableHead>
              <TableHead className="w-[96px] px-1">Schedule</TableHead>
              <TableHead className="w-[60px] px-1">Last run</TableHead>
              <TableHead className="w-[76px] px-1">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {today.slice(0, ROWS).map((graph) => {
              const state = graph.last_run?.state ?? "";
              const open = () => void navigate({ to: "/tasks/$graphId", params: { graphId: graph.graph_id } });
              return (
                <TableRow
                  key={graph.graph_id}
                  role="button"
                  tabIndex={0}
                  className="cursor-pointer focus-visible:bg-subtle focus-visible:outline-none"
                  onClick={open}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      open();
                    }
                  }}
                >
                  <TableCell className="h-11 max-w-0 truncate type-body-medium">{graph.root_task ?? graph.graph_id}</TableCell>
                  <TableCell className="h-11 truncate px-1">{describeSchedule(graph.schedule_kind, graph.schedule_expr)}</TableCell>
                  <TableCell className="h-11 px-1 tabular-nums">{graph.last_run?.started_at ? clock(graph.last_run.started_at) : "—"}</TableCell>
                  <TableCell className="h-11 px-1">{RUN_LABELS[state] ?? state}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
