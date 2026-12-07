import { Handle, Position, type NodeProps } from "@xyflow/react";
import {
  CircleCheck,
  Clock,
  CircleX,
  Code,
  Flag,
  LoaderCircle,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { StatusTone } from "@/components/ui/status-badge";
import type {
  TaskFlowNode,
  TaskNodeData,
  TriggerFlowNode,
} from "./task-flow-layout";

const HANDLE_CLASS = "!size-1 !min-h-0 !min-w-0 !border-0 !bg-transparent";

const STATE_LABELS: Record<string, string> = {
  success: "Succeeded",
  running: "Running",
  pending: "Pending",
  failed: "Failed",
  skipped: "Skipped",
  abandoned: "Abandoned",
};

const TILE_CLASS: Record<string, string> = {
  sql: "bg-tile-lake-bg text-tile-lake",
  python: "bg-tile-green-bg text-tile-green",
  finalizer: "bg-tile-amber-bg text-tile-amber",
  failed: "bg-status-danger-bg text-status-danger",
};

/**
 * One step of a task (frame 09): a 280 × 52 card with its kind tile, name and
 * a caption of what it runs and how its last run ended.
 */
export function TaskNode({ data, selected }: NodeProps<TaskFlowNode>) {
  const nodeData = data as TaskNodeData;
  const failed = nodeData.lastState === "failed";
  const skipped = nodeData.lastState === "skipped";
  const tile = failed
    ? "failed"
    : nodeData.isFinalizer
      ? "finalizer"
      : nodeData.language;
  const Icon: LucideIcon = failed
    ? CircleX
    : nodeData.isFinalizer
      ? Flag
      : nodeData.language === "python"
        ? Code
        : Terminal;
  const state = nodeData.lastState
    ? (STATE_LABELS[nodeData.lastState] ?? nodeData.lastState)
    : "No runs yet";
  return (
    <div
      className={cn(
        "flex h-[52px] w-[280px] items-center gap-2.5 rounded-xl border bg-surface px-3 text-left transition-[border-color,box-shadow]",
        failed
          ? cn(
              "border-status-danger ring-[3px] ring-status-danger/15",
              selected && "border-[1.5px]",
            )
          : selected
            ? "border-[1.5px] border-lake ring-[3px] ring-lake/15"
            : nodeData.isFinalizer
              ? "border-dashed border-input"
              : "border-border",
        skipped && "opacity-60",
      )}
    >
      <Handle type="target" position={Position.Top} className={HANDLE_CLASS} />
      <span
        aria-hidden="true"
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4",
          TILE_CLASS[tile],
        )}
      >
        <Icon />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className="truncate type-body-medium text-foreground"
          title={nodeData.label}
        >
          {nodeData.label}
        </span>
        <span
          className={cn(
            "truncate type-caption",
            failed ? "text-status-danger" : "text-muted-foreground",
          )}
        >
          {nodeData.isFinalizer ? "Finalizer" : nodeData.kind} · {state}
        </span>
      </span>
      <StateIcon tone={nodeData.tone} state={nodeData.lastState} />
      <Handle
        type="source"
        position={Position.Bottom}
        className={HANDLE_CLASS}
      />
    </div>
  );
}

function StateIcon({
  tone,
  state,
}: {
  tone: StatusTone;
  state: string | null;
}) {
  if (state === "running")
    return (
      <LoaderCircle
        aria-hidden="true"
        className="size-3.5 shrink-0 animate-spin text-status-info"
      />
    );
  if (tone === "success")
    return (
      <CircleCheck
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-success"
      />
    );
  return null;
}

/** The schedule that starts the task (frame 09: the first card on the canvas). */
export function TriggerNode({ data }: NodeProps<TriggerFlowNode>) {
  return (
    <div className="flex h-[52px] w-[280px] cursor-default items-center gap-2.5 rounded-xl border border-border bg-surface px-3 text-left">
      <span
        aria-hidden="true"
        className="flex size-7 shrink-0 items-center justify-center rounded-md bg-tile-slate-bg text-tile-slate [&>svg]:size-4"
      >
        <Clock />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate type-body-medium text-foreground">
          {data.title}
        </span>
        <span className="truncate type-caption text-muted-foreground">
          {data.caption}
        </span>
      </span>
      <Handle
        type="source"
        position={Position.Bottom}
        className={HANDLE_CLASS}
      />
    </div>
  );
}
