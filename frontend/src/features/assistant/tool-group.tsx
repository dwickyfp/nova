import { useState } from "react";
import { ChevronDown, CircleCheck, Layers, Wrench } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { formatSeconds } from "./thinking-block";
import { sqlTarget, TOOL_ICON, TOOL_LABEL } from "./tool-call-card";
import type { TranscriptMessage } from "./use-assistant-transcript";

const QUERY_NAMES = new Set(["query_execute", "semantic_query", "semantic_view_query"]);

/**
 * Calls that ran together fold into one group (RULES §10d): two or more
 * finished calls of the same tool in a row. A call still running, waiting or
 * failed keeps its own card.
 */
export function foldsIntoGroup(run: TranscriptMessage[]): boolean {
  if (run.length < 2) return false;
  const name = run[0].tool_call?.tool_name;
  return run.every(
    (message) =>
      message.role === "tool" &&
      message.tool_call?.tool_name === name &&
      message.tool_call?.status === "done" &&
      message.tool_call?.classification === "read_only",
  );
}

function elapsedOf(message: TranscriptMessage): number | null {
  return message.started_at !== undefined && message.ended_at !== undefined
    ? message.ended_at - message.started_at
    : null;
}

/**
 * A2b / A4: "Ran 2 queries · 3.1 s" with one 30 px row per call. On a phone
 * (P8b) the group starts folded to "✓ Ran 2 queries" beside the thought, and
 * its rows open below the pair.
 */
export function ToolGroup({ calls }: { calls: TranscriptMessage[] }) {
  const phone = useIsMobile();
  const [open, setOpen] = useState(!phone);
  const name = calls[0].tool_call?.tool_name ?? "";
  const times = calls.map(elapsedOf);
  const total = times.every((time) => time !== null)
    ? formatSeconds(times.reduce<number>((sum, time) => sum + (time ?? 0), 0))
    : null;
  const summary = QUERY_NAMES.has(name) ? `Ran ${calls.length} queries` : `Ran ${calls.length} steps`;
  const Icon = TOOL_ICON[name] ?? Wrench;
  const title = TOOL_LABEL[name] ?? "Work step";

  return (
    <div
      data-slot="tool-group"
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-surface max-sm:contents"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-[34px] w-full min-w-0 items-center gap-2 px-2.5 text-start hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset max-sm:h-11 max-sm:w-fit max-sm:gap-1 max-sm:rounded-xs max-sm:px-0 max-sm:hover:bg-transparent"
      >
        <Layers aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground max-sm:hidden" />
        <CircleCheck aria-hidden="true" className="size-3.5 shrink-0 text-status-success sm:hidden" />
        <span className="min-w-0 flex-1 truncate type-body-medium text-foreground max-sm:type-caption max-sm:text-ink-secondary">
          {summary}
        </span>
        {total ? <span className="type-caption text-muted-foreground tabular-nums max-sm:hidden">{total}</span> : null}
        <ChevronDown
          aria-hidden="true"
          className={cn("size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none max-sm:hidden", open && "rotate-180")}
        />
      </button>
      {open ? (
        <ul aria-label={summary} className="max-sm:basis-full max-sm:overflow-hidden max-sm:rounded-lg max-sm:border max-sm:border-border max-sm:bg-surface max-sm:[&>li:first-child]:border-t-0">
          {calls.map((call, index) => {
            const view = call.tool_call!;
            const target = view.purpose || sqlTarget(view.sql_preview) || view.result_summary || "";
            return (
              <li
                key={call.message_id}
                className="flex h-[30px] min-w-0 items-center gap-2 border-t border-divider ps-3 pe-2.5"
              >
                <Icon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 type-caption-medium text-foreground">{title}</span>
                <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">{target}</span>
                <CircleCheck aria-hidden="true" className="size-3 shrink-0 text-status-success" />
                <span className="type-caption text-muted-foreground tabular-nums">
                  {times[index] !== null ? formatSeconds(times[index]!) : "Done"}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
