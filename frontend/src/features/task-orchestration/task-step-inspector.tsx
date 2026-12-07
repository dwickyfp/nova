import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  CircleX,
  Code,
  Copy,
  Flag,
  MessageSquare,
  History,
  Terminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useTimezoneStore } from "@/stores/timezone-store";
import { toast } from "sonner";
import { ASK_ASTRO_EVENT } from "@/features/assistant/assistant-provider";
import {
  fetchGraphRun,
  fetchGraphRunsPage,
  type GraphNode,
  type GraphRunResponse,
  type OverlapPolicy,
} from "./api";
import {
  formatDuration,
  formatRunDay,
  formatRunLength,
  formatSchedule,
  formatTimestamp,
  graphRunTone,
  taskRunTone,
} from "./presentation";
import { TaskCode } from "./task-code";

/** How many recent graph runs the Runs tab charts (frame 09b). */
const RECENT_RUNS = 30;
/** How many of them it lists under the chart. */
const LISTED_RUNS = 6;

const OVERLAP_LABELS: Record<OverlapPolicy, string> = {
  skip: "Skip while the last run is still going",
  queue: "Queue after the last run",
  allow: "Allow runs to overlap",
};

const TONE_DOT: Record<string, string> = {
  success: "bg-status-success",
  danger: "bg-status-danger",
  info: "bg-status-info",
  warning: "bg-status-warning",
  neutral: "bg-status-neutral",
};

function stepKind(node: GraphNode): {
  icon: LucideIcon;
  label: string;
  tile: string;
} {
  if (node.last_state === "failed") {
    return {
      icon: CircleX,
      label: node.language === "python" ? "Python step" : "SQL step",
      tile: "bg-status-danger-bg text-status-danger",
    };
  }
  if (node.is_finalizer) {
    return {
      icon: Flag,
      label: "Finalizer",
      tile: "bg-tile-amber-bg text-tile-amber",
    };
  }
  if (node.language === "python") {
    return {
      icon: Code,
      label: "Python step",
      tile: "bg-tile-green-bg text-tile-green",
    };
  }
  return {
    icon: Terminal,
    label: "SQL step",
    tile: "bg-tile-lake-bg text-tile-lake",
  };
}

/** A state as a dot and a label (status is never colour alone). */
function StateLabel({ state, tone }: { state: string; tone: string }) {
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

function Property({
  label,
  children,
  mono,
}: {
  label: string;
  children: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex min-h-7 items-start gap-3 py-1">
      <dt className="w-[88px] shrink-0 type-body text-muted-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          "min-w-0 flex-1 break-words text-foreground",
          mono ? "type-mono" : "type-body",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

function StepSettings({ node }: { node: GraphNode }) {
  return (
    <dl className="flex flex-col">
      <Property label="Name" mono>
        {node.name}
      </Property>
      <Property label="Schedule">
        {node.is_finalizer
          ? "Runs after the task finishes"
          : formatSchedule(node.schedule_kind, node.schedule_expr)}
      </Property>
      <Property label="Time zone">{node.timezone ?? "—"}</Property>
      <Property label="Runs when" mono={Boolean(node.when_expr)}>
        {node.when_expr ?? "Always"}
      </Property>
      <Property label="Overlap">
        {OVERLAP_LABELS[node.overlap_policy] ?? node.overlap_policy}
      </Property>
      <Property label="Created by">{node.created_by ?? "—"}</Property>
      {node.language === "python" ? (
        <>
          <Property label="Runtime">
            {node.runtime_version ? `Python ${node.runtime_version}` : "Python"}
          </Property>
          <Property label="Packages" mono={Boolean(node.packages?.length)}>
            {node.packages?.length ? node.packages.join(", ") : "None"}
          </Property>
        </>
      ) : node.statement_count && node.statement_count > 1 ? (
        <Property label="Statements">{node.statement_count}</Property>
      ) : null}
    </dl>
  );
}

function StepRunDetail({
  run,
  node,
}: {
  run: GraphRunResponse;
  node: GraphNode;
}) {
  const query = useQuery({
    queryKey: ["task-orchestration", "run", run.id],
    queryFn: ({ signal }) => fetchGraphRun(run.id, signal),
  });
  if (query.isLoading) return <LoadingLines rows={3} />;
  if (query.isError) {
    return (
      <p className="type-body text-status-danger">
        Could not load this run.{" "}
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={() => void query.refetch()}
        >
          Retry
        </button>
      </p>
    );
  }
  const attempts = (query.data?.node_runs ?? [])
    .filter((item) => item.task_id === node.task_id)
    .sort((a, b) => a.attempt - b.attempt);
  const last = attempts[attempts.length - 1];
  if (!last) {
    return (
      <p className="type-body text-muted-foreground">
        This step did not run in this task run.
      </p>
    );
  }
  const tries = attempts.length > 1 || last.attempt > 1;
  return (
    <div className="flex flex-col gap-3">
      {last.error_message ? (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-xl bg-status-danger-bg px-3 py-2.5"
        >
          <p className="type-body text-foreground">{last.error_message}</p>
          <p className="type-caption text-ink-secondary tabular-nums">
            {tries ? `Tried ${last.attempt} times · ` : ""}
            {formatTimestamp(last.started_at)} to{" "}
            {formatTimestamp(last.finished_at)}
          </p>
        </div>
      ) : null}
      {last.error_message ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent(ASK_ASTRO_EVENT, {
                  detail: `The step ${node.name} failed: ${last.error_message} Explain the cause and propose a fix for me to review.`,
                }),
              )
            }
          >
            <MessageSquare />
            Ask Astro
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(last.error_message ?? "")
                .then(() => toast.success("Error copied"))
                .catch(() => toast.error("Could not copy the error"))
            }
          >
            <Copy />
            Copy error
          </Button>
        </div>
      ) : (
        <dl className="flex flex-col">
          <Property label="State">
            <StateLabel state={last.state} tone={taskRunTone(last.state)} />
          </Property>
          <Property label="Started">
            {formatTimestamp(last.started_at)}
          </Property>
          <Property label="Duration">
            {formatDuration(last.started_at, last.finished_at)}
          </Property>
          {tries ? <Property label="Attempts">{last.attempt}</Property> : null}
        </dl>
      )}
      {last.output ? (
        <div className="flex flex-col gap-1.5">
          <span className="type-caption text-muted-foreground">Output</span>
          <pre
            aria-label="Step output"
            className="overflow-x-auto rounded-xl border border-border bg-subtle px-3 py-2.5 type-mono whitespace-pre-wrap"
          >
            {last.output}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function StepRuns({
  graphId,
  node,
  onOpenAllRuns,
}: {
  graphId: string;
  node: GraphNode;
  onOpenAllRuns?: () => void;
}) {
  const timeZone = useTimezoneStore((state) => state.timezone);
  // A run is opened by clicking it; a failed latest run opens by itself.
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["task-orchestration", "runs", graphId, "recent", RECENT_RUNS],
    queryFn: ({ signal }) =>
      fetchGraphRunsPage(graphId, { limit: RECENT_RUNS, offset: 0 }, signal),
  });
  if (query.isLoading) return <LoadingLines rows={4} />;
  if (query.isError) {
    return (
      <EmptyState
        icon={AlertCircle}
        variant="error"
        title="Could not load runs"
        description="The run history did not respond. Retry to load it."
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  }
  const runs = query.data?.runs ?? [];
  if (runs.length === 0) {
    return (
      <p className="type-body text-muted-foreground">
        This task has not run yet.
      </p>
    );
  }
  const failed = runs.filter((run) => run.state === "failed").length;
  const succeeded = runs.filter((run) => run.state === "success").length;
  const lengths = runs.map((run) =>
    run.started_at && run.finished_at
      ? Math.max(
          0,
          new Date(run.finished_at).getTime() -
            new Date(run.started_at).getTime(),
        )
      : 0,
  );
  const longest = Math.max(1, ...lengths);
  const opened =
    runs.find((run) => run.id === selectedRun) ??
    (runs[0].state === "failed" ? runs[0] : undefined);
  const highlighted = opened ?? runs[0];
  return (
    <div className="flex flex-col gap-3.5">
      {opened ? (
        <StepRunDetail key={opened.id} run={opened} node={node} />
      ) : null}
      <div className="flex items-center justify-between type-caption text-muted-foreground">
        <span>
          Last {runs.length} {runs.length === 1 ? "run" : "runs"}
        </span>
        <span className="tabular-nums">
          {succeeded} succeeded{failed ? ` · ${failed} failed` : ""}
        </span>
      </div>
      <div
        role="img"
        aria-label={`Run lengths, oldest first. ${failed} failed.`}
        className="flex h-14 items-end gap-[3px]"
      >
        {[...runs].reverse().map((run, index) => {
          const length = lengths[runs.length - 1 - index];
          return (
            <span
              key={run.id}
              className={cn(
                "w-2 shrink-0 rounded-[2px]",
                run.state === "failed" ? "bg-status-danger" : "bg-chart-1",
              )}
              style={{ height: `${Math.max(8, (length / longest) * 100)}%` }}
            />
          );
        })}
      </div>
      <ul
        aria-label="Recent runs"
        className="overflow-hidden rounded-[10px] border border-border"
      >
        {runs.slice(0, LISTED_RUNS).map((run) => {
          const bad = run.state === "failed";
          return (
            <li key={run.id} className="border-b border-divider last:border-0">
              <button
                type="button"
                aria-pressed={run.id === highlighted.id}
                onClick={() => setSelectedRun(run.id)}
                className={cn(
                  "flex h-[34px] w-full items-center gap-2.5 px-3 text-start hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none",
                  run.id === highlighted.id && "bg-selected hover:bg-selected",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    TONE_DOT[graphRunTone(run.state)] ?? TONE_DOT.neutral,
                  )}
                />
                <span className="sr-only">{run.state}</span>
                <span className="flex-1 truncate type-body text-foreground tabular-nums">
                  {formatRunDay(run.started_at, timeZone)}
                </span>
                <span className="w-16 text-end type-caption text-ink-secondary tabular-nums">
                  {formatRunLength(run.started_at, run.finished_at)}
                </span>
                {bad ? (
                  <span className="w-16 text-end type-caption text-status-danger">
                    Failed
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
      {onOpenAllRuns ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={onOpenAllRuns}
        >
          <History />
          Open all runs
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The selected step, beside the canvas (frames 09, 09a–09c): its code, its
 * settings as stored, and what it did in recent runs. Steps are defined in SQL
 * (CREATE TASK), so the panel reads them; it does not edit them.
 */
export function TaskStepInspector({
  graphId,
  node,
  onClose,
  onOpenAllRuns,
  className,
}: {
  graphId: string;
  node: GraphNode;
  onClose: () => void;
  /** Opens the task's full run history under the canvas. */
  onOpenAllRuns?: () => void;
  className?: string;
}) {
  const kind = stepKind(node);
  const Icon = kind.icon;
  const [tab, setTab] = useState(
    node.last_state === "failed" ? "runs" : "query",
  );
  return (
    <aside
      aria-label={`Step ${node.name}`}
      className={cn("flex min-h-0 flex-col bg-surface", className)}
    >
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-3">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4",
            kind.tile,
          )}
        >
          <Icon />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="type-caption text-muted-foreground">
            {kind.label}
          </span>
          <h2 className="truncate type-body-medium text-foreground">
            {node.name}
          </h2>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close step"
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <Tabs
        value={tab}
        onValueChange={setTab}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <TabsList
          aria-label="Step details"
          className="w-full shrink-0 justify-start px-4"
        >
          <TabsTrigger value="query">
            {node.language === "python" ? "Code" : "Query"}
          </TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
          <TabsTrigger value="runs">Runs</TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <TabsContent value="query" className="mt-0">
            <TaskCode graphId={graphId} node={node} />
          </TabsContent>
          <TabsContent value="settings" className="mt-0">
            <StepSettings node={node} />
          </TabsContent>
          <TabsContent value="runs" className="mt-0">
            <StepRuns
              graphId={graphId}
              node={node}
              onOpenAllRuns={onOpenAllRuns}
            />
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}
