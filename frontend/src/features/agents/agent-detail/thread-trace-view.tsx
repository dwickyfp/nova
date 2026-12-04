import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  CircleAlert,
  Clock3,
  Coins,
  Database,
  FileJson,
  MessageSquareText,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Route,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge"
import { StateBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import type { AgentMessage } from "@/features/agents/api";
import {
  observabilityApi,
  type ThreadTrace,
  type ThreadTurn,
  type TraceStep,
} from "@/features/agents/api";
import {
  replayThread,
  type TranscriptTurn,
} from "@/features/studio/studio-transcript";
import { emptyRunState } from "@/features/studio/runtime/turn-reducer";
import { ProcessRail } from "@/features/studio/thought-turn";
import { TurnContent } from "@/features/studio/turn-content";
import { ToolChips } from "@/features/studio/tool-chips";
import { cn } from "@/lib/utils";
import { Initials } from "@/features/intelligence/lake-kit";

type Pane = "conversation" | "thread" | "detail";
type DetailKind =
  | "turn"
  | "runtime"
  | "active-state"
  | "provider"
  | "semantic"
  | "sql"
  | "chart"
  | "tool"
  | "response"
  | "context"
  | "reasoning"
  | "guard";

type TraceNode = {
  id: string;
  turnId: string;
  label: string;
  description?: string;
  status: "done" | "failed" | "running";
  depth: number;
  detailKind: DetailKind;
  startedOffsetMs?: number;
  durationMs?: number;
  step?: TraceStep;
  toolCallId?: string;
};

type TraceGroup = {
  id: string;
  index: number;
  question: string;
  assistant: ThreadTurn;
  transcript: TranscriptTurn;
  nodes: TraceNode[];
  durationMs?: number;
  contentNode: Map<string, string>;
};

type Selection = {
  turnId: string;
  nodeId: string;
  contentId?: string;
};

/** Linked, read-only observability view for a persisted agent conversation. */
export function ThreadTraceView({
  agentId,
  threadId,
  onClose,
}: {
  agentId: string;
  threadId: string;
  onClose: () => void;
}) {
  const traceQuery = useQuery({
    queryKey: ["agents", "observability", "trace", agentId, threadId],
    queryFn: () => observabilityApi.trace(agentId, threadId),
  });
  const trace = traceQuery.data;
  const groups = useMemo(() => buildTraceGroups(trace?.turns ?? []), [trace]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [mobilePane, setMobilePane] = useState<Pane>("conversation");
  const [collapsedPanes, setCollapsedPanes] = useState<Record<Pane, boolean>>({
    conversation: false,
    thread: false,
    detail: false,
  });
  const timelineRefs = useRef(new Map<string, HTMLButtonElement>());
  const conversationRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!groups.length) return;
    setSelection((current) => {
      if (current && groups.some((group) => group.id === current.turnId))
        return current;
      return { turnId: groups[0].id, nodeId: groups[0].nodes[0].id };
    });
  }, [groups]);

  useEffect(() => {
    if (!selection) return;
    timelineRefs.current
      .get(selection.nodeId)
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selection]);

  const selectedTurnId = selection?.turnId;
  useEffect(() => {
    if (!selectedTurnId) return;
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    conversationRefs.current.get(selectedTurnId)?.scrollIntoView({
      block: "start",
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [selectedTurnId]);

  if (traceQuery.isLoading || !trace) {
    return (
      <FullScreen>
        <Skeleton className="m-6 min-h-0 flex-1" />
      </FullScreen>
    );
  }
  if (traceQuery.isError) {
    return (
      <FullScreen>
        <div className="flex h-full items-center justify-center">
          <div className="max-w-sm text-center">
            <p className="text-sm font-medium">
              Could not load this conversation
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              The trace request failed. Close this and try again.
            </p>
            <Button variant="outline" className="mt-4" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      </FullScreen>
    );
  }

  const activeGroup =
    groups.find((group) => group.id === selection?.turnId) ?? groups[0];
  const activeNode =
    activeGroup?.nodes.find((node) => node.id === selection?.nodeId) ??
    activeGroup?.nodes[0];
  const select = (next: Selection, pane?: Pane) => {
    setSelection(next);
    if (pane) setMobilePane(pane);
  };
  const togglePane = (pane: Pane) =>
    setCollapsedPanes((current) => ({
      ...current,
      [pane]: !current[pane],
    }));

  return (
    <FullScreen>
      <TraceHeader trace={trace} onClose={onClose} />
      <div className="flex shrink-0 border-b border-border px-4 py-2 lg:hidden"><div className="inline-flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5 max-sm:h-11 max-sm:w-full max-sm:rounded-[10px]">
        {(["conversation", "thread", "detail"] as const).map((pane) => (
          <button
            key={pane}
            type="button"
            onClick={() => setMobilePane(pane)}
            className={cn(
              // Compact (RULES §5b, P11): a full-width control with 40 px segments.
              "h-[22px] rounded-sm px-2 capitalize transition-colors max-sm:h-10 max-sm:flex-1 max-sm:rounded-lg max-sm:text-sm",
              mobilePane === pane
                ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(24,24,27,0.08)]"
                : "type-caption text-ink-secondary hover:text-foreground",
            )}
          >
            {pane === "thread" ? "Thread details" : pane}
          </button>
        ))}
      </div></div>

      <div className="flex min-h-0 flex-1 overflow-x-auto">
        <div
          data-testid="conversation-pane-shell"
          data-collapsed={collapsedPanes.conversation}
          className={cn(
            // O2: the conversation pane is 460 wide, Thread details fills the rest.
            "nova-trace-pane min-h-0 min-w-0 flex-1 flex-col lg:flex lg:data-[collapsed=false]:!grow-0 lg:data-[collapsed=false]:!basis-[460px]",
            mobilePane === "conversation" ? "flex" : "hidden",
          )}
        >
          <CollapsedPaneRail
            label="Conversation"
            side="left"
            onExpand={() => togglePane("conversation")}
          />
          <div className="nova-trace-pane-content flex min-h-0 flex-1 flex-col">
            <ConversationPane
              groups={groups}
              selection={selection}
              refs={conversationRefs}
              onSelect={(next) => select(next, "thread")}
              onCollapse={() => togglePane("conversation")}
            />
          </div>
        </div>
        <div
          data-testid="thread-pane-shell"
          data-collapsed={collapsedPanes.thread}
          className={cn(
            "nova-trace-pane min-h-0 min-w-0 flex-1 flex-col lg:flex",
            mobilePane === "thread" ? "flex" : "hidden",
          )}
        >
          <CollapsedPaneRail
            label="Thread details"
            side="left"
            onExpand={() => togglePane("thread")}
          />
          <div className="nova-trace-pane-content flex min-h-0 flex-1 flex-col">
            <ThreadDetailsPane
              trace={trace}
              groups={groups}
              selection={selection}
              refs={timelineRefs}
              onSelect={(next) => select(next, "detail")}
              onCollapse={() => togglePane("thread")}
            />
          </div>
        </div>
        <div
          data-testid="detail-pane-shell"
          data-collapsed={collapsedPanes.detail}
          className={cn(
            // O2: Trace detail is 360 wide.
            "nova-trace-pane min-h-0 min-w-0 flex-1 flex-col lg:flex lg:data-[collapsed=false]:!grow-0 lg:data-[collapsed=false]:!basis-[360px]",
            mobilePane === "detail" ? "flex" : "hidden",
          )}
        >
          <CollapsedPaneRail
            label="Trace detail"
            side="right"
            onExpand={() => togglePane("detail")}
          />
          <div className="nova-trace-pane-content flex min-h-0 flex-1 flex-col">
            <StepDetailPane
              group={activeGroup}
              node={activeNode}
              onCollapse={() => togglePane("detail")}
            />
          </div>
        </div>
      </div>
    </FullScreen>
  );
}

function FullScreen({ children }: { children: React.ReactNode }) {
  return (
    // Frame O2: the trace opens inside the Observability tab, flush with the
    // content surface under the agent's tab row.
    <div data-slot="thread-trace" className="flex min-h-0 flex-1 flex-col bg-surface">
      {children}
    </div>
  );
}

function TraceHeader({
  trace,
  onClose,
}: {
  trace: ThreadTrace;
  onClose: () => void;
}) {
  return (
    <header className="flex min-h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border py-1.5 ps-3 pe-3">
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Back">
          <ChevronLeft />
        </Button>
        <div className="min-w-0">
          <div className="truncate type-body-medium text-foreground">{trace.title}</div>
          <div className="truncate font-mono text-[11px] leading-4 text-muted-foreground">
            {trace.thread_id}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3 type-caption text-ink-secondary">
        <span className="hidden items-center gap-1.5 sm:flex">
          <Initials name={trace.user_name} />
          <span className="type-body text-foreground">{trace.user_name}</span>
        </span>
        <span className="flex items-center gap-1 tabular-nums">
          <Coins className="size-3.5" />
          {trace.total_tokens.toLocaleString()} tokens
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label="Close"
        >
          <X />
        </Button>
      </div>
    </header>
  );
}

function ConversationPane({
  groups,
  selection,
  refs,
  onSelect,
  onCollapse,
}: {
  groups: TraceGroup[];
  selection: Selection | null;
  refs: React.RefObject<Map<string, HTMLDivElement>>;
  onSelect: (selection: Selection) => void;
  onCollapse: () => void;
}) {
  return (
    <section className="flex min-h-0 flex-1 flex-col border-r">
      <PaneHeading
        label="Conversation"
        collapseSide="left"
        onCollapse={onCollapse}
      />
      <ScrollArea className={PANE_SCROLL}>
        <div
          data-testid="conversation-preview"
          className="nova-observability-preview mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-8 px-6 py-6"
        >
          {groups.map((group) => {
            const selected = selection?.turnId === group.id;
            const responseNode = responseNodeFor(group);
            return (
              <div
                key={group.id}
                ref={(element) => {
                  if (element) refs.current.set(group.id, element);
                  else refs.current.delete(group.id);
                }}
                data-testid={`conversation-turn-${group.index + 1}`}
                data-turn-id={group.id}
                className="flex scroll-mt-4 flex-col gap-3"
              >
                {group.question ? (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() =>
                        onSelect({
                          turnId: group.id,
                          nodeId: group.nodes[0].id,
                        })
                      }
                      className={cn(
                        // The same bubble Studio draws for a question.
                        "max-w-[85%] rounded-[14px] bg-muted px-3.5 py-[9px] text-left type-body text-foreground outline-none",
                        "focus-visible:ring-2 focus-visible:ring-ring",
                        selected &&
                          selection?.nodeId === group.nodes[0].id &&
                          "ring-2 ring-ring",
                      )}
                    >
                      <span className="break-words whitespace-pre-wrap">
                        {group.question}
                      </span>
                    </button>
                  </div>
                ) : null}
                <ProcessRail steps={group.transcript.steps} running={false} />
                <TurnContent
                  turn={group.transcript}
                  selectedContentId={
                    selection?.turnId === group.id ? selection.contentId : null
                  }
                  onSelectContent={(item) => {
                    const contentId = item?.id ?? "answer";
                    onSelect({
                      turnId: group.id,
                      nodeId:
                        group.contentNode.get(contentId) ??
                        responseNode?.id ??
                        group.nodes[0].id,
                      contentId,
                    });
                  }}
                />
                <ToolChips
                  steps={group.transcript.steps}
                  citations={group.transcript.content.flatMap((item) =>
                    item.type === "citation" ? [item.block] : [],
                  )}
                />
                {group.assistant.model_name || group.assistant.total_tokens ? (
                  <p className="flex gap-2 text-xs text-muted-foreground">
                    {group.assistant.model_name ? (
                      <span>{group.assistant.model_name}</span>
                    ) : null}
                    {group.assistant.total_tokens ? (
                      <span className="tabular-nums">
                        {group.assistant.total_tokens.toLocaleString()} tokens
                      </span>
                    ) : null}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </section>
  );
}

function ThreadDetailsPane({
  trace,
  groups,
  selection,
  refs,
  onSelect,
  onCollapse,
}: {
  trace: ThreadTrace;
  groups: TraceGroup[];
  selection: Selection | null;
  refs: React.RefObject<Map<string, HTMLButtonElement>>;
  onSelect: (selection: Selection) => void;
  onCollapse: () => void;
}) {
  const traceCount = groups.reduce(
    (sum, group) => sum + group.nodes.length - 1,
    0,
  );
  const totalDuration = groups.reduce(
    (sum, group) => sum + (group.durationMs ?? 0),
    0,
  );
  return (
    <section className="flex min-h-0 flex-1 flex-col border-r">
      <PaneHeading
        label="Thread details"
        collapseSide="left"
        onCollapse={onCollapse}
      />
      <ScrollArea className={PANE_SCROLL}>
        <div className="border-b px-4 py-3">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
            <dt className="text-muted-foreground">Thread ID</dt>
            <dd className="truncate text-right font-mono">{trace.thread_id}</dd>
            <dt className="text-muted-foreground">Timestamp</dt>
            <dd className="text-right tabular-nums">
              {formatTimestamp(trace.created_at)}
            </dd>
            <dt className="text-muted-foreground">Total traces</dt>
            <dd className="text-right tabular-nums">{traceCount}</dd>
            <dt className="text-muted-foreground">Duration</dt>
            <dd className="text-right tabular-nums">
              {totalDuration > 0
                ? formatDuration(totalDuration)
                : "Not recorded"}
            </dd>
          </dl>
        </div>
        <div className="py-2">
          {groups.map((group) => (
            <div key={group.id} className="border-b py-2 last:border-b-0">
              {group.nodes.map((node, nodeIndex) => (
                <TimelineRow
                  key={node.id}
                  node={node}
                  rail={railFor(group.nodes, nodeIndex)}
                  turnDuration={group.durationMs}
                  selected={selection?.nodeId === node.id}
                  ref={(element) => {
                    if (element) refs.current.set(node.id, element);
                    else refs.current.delete(node.id);
                  }}
                  onClick={() =>
                    onSelect({ turnId: group.id, nodeId: node.id })
                  }
                />
              ))}
            </div>
          ))}
        </div>
      </ScrollArea>
    </section>
  );
}

function TimelineRow({
  node,
  rail,
  turnDuration,
  selected,
  ref,
  onClick,
}: {
  node: TraceNode;
  rail: Rail;
  turnDuration?: number;
  selected: boolean;
  ref: (element: HTMLButtonElement | null) => void;
  onClick: () => void;
}) {
  const Icon = nodeIcon(node);
  // O3b: a guard refusal is a warning, a failed step is danger.
  const refused = node.detailKind === "guard" && node.status === "failed";
  const failed = node.status === "failed" && !refused;
  const left =
    turnDuration && node.startedOffsetMs != null
      ? Math.min(100, (node.startedOffsetMs / turnDuration) * 100)
      : 0;
  const width =
    turnDuration && node.durationMs != null
      ? Math.max(
          2,
          Math.min(100 - left, (node.durationMs / turnDuration) * 100),
        )
      : 0;
  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "relative grid min-h-[42px] w-full grid-cols-[minmax(0,1fr)_3.5rem_5rem] items-center gap-3 px-3 py-1.5 text-left type-caption outline-none transition-colors",
        "hover:bg-subtle focus-visible:bg-subtle focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        // Selected (O2, O3): the selected tint and a 2 px lake bar at the edge.
        selected && "bg-selected hover:bg-selected before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-lake",
      )}
    >
      <RailLines rail={rail} depth={node.depth} />
      <span
        className="relative flex min-w-0 items-center gap-2.5"
        style={{ paddingLeft: `${node.depth * RAIL_STEP}px` }}
      >
        <span
          className={cn(
            "grid size-6 shrink-0 place-items-center rounded-md border border-border bg-surface text-ink-secondary",
            failed && "border-status-danger text-status-danger",
            refused && "border-status-warning bg-status-warning-bg text-status-warning",
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <span className="min-w-0">
          <span
            className={cn(
              "block truncate type-body text-foreground",
              failed && "text-status-danger",
              refused && "text-status-warning",
            )}
          >
            {sentenceCase(node.label)}
          </span>
          {node.description ? (
            <span
              className={cn(
                "block truncate type-caption text-muted-foreground",
                failed && "text-status-danger",
                refused && "text-status-warning",
              )}
            >
              {node.description}
            </span>
          ) : null}
        </span>
      </span>
      <span className="text-right type-body tabular-nums text-foreground">
        {node.durationMs != null ? formatDuration(node.durationMs) : null}
      </span>
      <span className="relative h-1.5 overflow-hidden rounded-full bg-muted">
        {width > 0 ? (
          <span
            className={cn(
              "absolute top-0 h-full rounded-full",
              failed ? "bg-status-danger" : refused ? "bg-status-warning" : "bg-ink-secondary",
            )}
            style={{ left: `${left}%`, width: `${width}%` }}
          />
        ) : null}
      </span>
    </button>
  );
}

function StepDetailPane({
  group,
  node,
  onCollapse,
}: {
  group?: TraceGroup;
  node?: TraceNode;
  onCollapse: () => void;
}) {
  if (!group || !node) {
    return (
      <section className="flex min-h-0 flex-col">
        <PaneHeading
          label="Trace detail"
          collapseSide="right"
          onCollapse={onCollapse}
        />
        <p className="p-4 text-sm text-muted-foreground">
          Select a trace step.
        </p>
      </section>
    );
  }
  const detail = toolTraceDetail(node.step);
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <PaneHeading
        label={sentenceCase(node.label)}
        icon={node.detailKind === "semantic"}
        collapseSide="right"
        onCollapse={onCollapse}
      />
      <ScrollArea className={PANE_SCROLL}>
        <div className="space-y-3 p-4">
          <StepSummary group={group} node={node} />
          {node.detailKind === "semantic" || node.detailKind === "sql" ? (
            <SemanticDetail
              detail={detail}
              showSql={node.detailKind === "sql"}
            />
          ) : null}
          {node.detailKind === "turn" ? (
            <>
              <Panel title="Input">
                <DetailField label="User question">
                  <p className="whitespace-pre-wrap">
                    {group.question || "Not recorded"}
                  </p>
                </DetailField>
              </Panel>
              <Panel title="System instructions" defaultOpen={false}>
                {group.assistant.instructions ? (
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-mono text-xs">
                    {group.assistant.instructions}
                  </pre>
                ) : (
                  <EmptyDetail>Not recorded for this turn.</EmptyDetail>
                )}
              </Panel>
            </>
          ) : null}
          {node.detailKind === "provider" ? (
            <Panel title="Model call">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
                <dt className="text-muted-foreground">Purpose</dt>
                <dd className="text-right capitalize">
                  {node.step?.kind === "provider"
                    ? node.step.purpose
                    : "planning"}
                </dd>
                <dt className="text-muted-foreground">Model</dt>
                <dd className="text-right">
                  {group.assistant.model_name ?? "Not recorded"}
                </dd>
                <dt className="text-muted-foreground">Status</dt>
                <dd className="text-right capitalize">{node.status}</dd>
              </dl>
            </Panel>
          ) : null}
          {node.detailKind === "runtime" ? (
            <RuntimeDecisionDetail group={group} step={node.step} />
          ) : null}
          {node.detailKind === "active-state" ? (
            <ActiveStateDetail step={node.step} />
          ) : null}
          {node.detailKind === "guard" && node.step?.kind === "guard" ? (
            <Panel title="Guard decision">
              <dl className="space-y-3 text-xs">
                <DetailField label="Rule">
                  {node.step.rule_id} ({node.step.source})
                </DetailField>
                <DetailField label="Action">{node.step.action}</DetailField>
                <DetailField label="Message">{node.step.message}</DetailField>
                {node.step.locations?.length ? (
                  <DetailField label="Where">
                    {node.step.locations
                      .map((item) =>
                        item.column !== undefined
                          ? `Row ${(item.row ?? 0) + 1}, ${item.column}`
                          : (item.field ?? ""),
                      )
                      .join("; ")}
                  </DetailField>
                ) : null}
              </dl>
            </Panel>
          ) : null}
          {node.detailKind === "tool" || node.detailKind === "chart" ? (
            <ToolDetail step={node.step} />
          ) : null}
          {node.detailKind === "reasoning" &&
          node.step?.kind === "reasoning" ? (
            <Panel title="Recorded narration">
              <p className="whitespace-pre-wrap text-sm leading-relaxed">
                {node.step.text}
              </p>
            </Panel>
          ) : null}
          {node.detailKind === "context" ? (
            <Panel title="Context management">
              <pre className="overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs">
                {JSON.stringify(node.step, null, 2)}
              </pre>
            </Panel>
          ) : null}
          {node.detailKind === "response" ? (
            <>
              <Panel title="Output">
                <TurnContent turn={group.transcript} />
              </Panel>
              <Panel title="Usage" defaultOpen={false}>
                <dl className="grid grid-cols-2 gap-2 text-xs">
                  <dt className="text-muted-foreground">Prompt tokens</dt>
                  <dd className="text-right tabular-nums">
                    {group.assistant.prompt_tokens ?? "—"}
                  </dd>
                  <dt className="text-muted-foreground">Completion tokens</dt>
                  <dd className="text-right tabular-nums">
                    {group.assistant.completion_tokens ?? "—"}
                  </dd>
                  <dt className="text-muted-foreground">Total tokens</dt>
                  <dd className="text-right tabular-nums">
                    {group.assistant.total_tokens ?? "—"}
                  </dd>
                </dl>
              </Panel>
            </>
          ) : null}
        </div>
      </ScrollArea>
    </section>
  );
}

function StepSummary({ group, node }: { group: TraceGroup; node: TraceNode }) {
  return (
    <div className="border-b pb-3">
      <div className="flex items-center justify-between gap-3">
        {node.detailKind === "guard" && node.status === "failed" ? (
          // O3b: a guard refusal reads as Refused, in the warning tone.
          <StateBadge status={node.status} tone="warning">Refused</StateBadge>
        ) : (
          <StateBadge status={node.status} />
        )}
        <span className="text-xs tabular-nums text-muted-foreground">
          {node.durationMs != null
            ? formatDuration(node.durationMs)
            : "Duration not recorded"}
        </span>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Turn {group.index + 1} · {formatTimestamp(group.assistant.created_at)}
      </p>
    </div>
  );
}

function SemanticDetail({
  detail,
  showSql,
}: {
  detail: Record<string, unknown> | null;
  showSql: boolean;
}) {
  if (!detail)
    return (
      <EmptyDetail>
        Semantic context was not recorded for this legacy trace.
      </EmptyDetail>
    );
  const model = objectValue(detail.semantic_model);
  const datasets = arrayOfObjects(detail.datasets);
  const metrics = stringArray(detail.metrics);
  const warnings = stringArray(detail.validation_warnings);
  const sql = stringValue(detail.generated_sql);
  return (
    <>
      <Panel title="Input">
        <DetailField label="User question">
          <p className="whitespace-pre-wrap">
            {stringValue(detail.question) || "Not recorded"}
          </p>
        </DetailField>
      </Panel>
      <Panel title="Semantic View">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
          <dt className="text-muted-foreground">Name</dt>
          <dd className="text-right">
            {stringValue(model?.name) || "Not recorded"}
          </dd>
          <dt className="text-muted-foreground">View ID</dt>
          <dd className="truncate text-right font-mono">
            {stringValue(model?.id) || "—"}
          </dd>
          <dt className="text-muted-foreground">Ossie version</dt>
          <dd className="text-right">
            {stringValue(model?.ossie_version) || "—"}
          </dd>
          <dt className="text-muted-foreground">Legacy planner score</dt>
          <dd className="text-right tabular-nums">
            {numberValue(detail.confidence) ?? "Not recorded"}
          </dd>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground">
          A legacy planner score is not a probability that the answer or SQL is
          correct.
        </p>
      </Panel>
      <Panel title="Tables">
        {datasets.length ? (
          <div className="space-y-2">
            {datasets.map((dataset, index) => (
              <div
                key={`${stringValue(dataset.name)}-${index}`}
                className="rounded-md border px-3 py-2 text-xs"
              >
                <p className="font-medium">
                  {stringValue(dataset.name) || "Dataset"}
                </p>
                <p className="mt-0.5 break-all font-mono text-muted-foreground">
                  {stringValue(dataset.source) || "Source not recorded"}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <EmptyDetail>No datasets were recorded.</EmptyDetail>
        )}
      </Panel>
      {metrics.length ? (
        <Panel title="Metrics" defaultOpen={false}>
          <div className="flex flex-wrap gap-1.5">
            {metrics.map((metric) => (
              <Badge key={metric} variant="outline">
                {metric}
              </Badge>
            ))}
          </div>
        </Panel>
      ) : null}
      {(showSql || sql) && sql ? (
        <Panel title="Generated SQL">
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-mono text-xs">
            {sql}
          </pre>
        </Panel>
      ) : null}
      <Panel title="Validation warnings" defaultOpen={warnings.length > 0}>
        {warnings.length ? (
          <ul className="list-disc space-y-1 pl-4 text-xs">
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : (
          <EmptyDetail>No validation warnings.</EmptyDetail>
        )}
      </Panel>
      {stringValue(detail.error) ? (
        <Panel title="Error">
          <p className="rounded-lg bg-status-danger-bg px-3 py-2.5 type-body break-words text-status-danger">
            {stringValue(detail.error)}
          </p>
        </Panel>
      ) : null}
    </>
  );
}

function ToolDetail({ step }: { step?: TraceStep }) {
  if (!step || step.kind !== "tool") return null;
  return (
    <>
      <Panel title="Tool call">
        <dl className="space-y-3 text-xs">
          <DetailField label="Tool">
            <span className="font-mono">{step.name}</span>
          </DetailField>
          {step.evidence_id ? (
            <DetailField label="Verified evidence">
              <Badge variant="secondary" className="font-mono text-xs">
                {step.evidence_id}
              </Badge>
            </DetailField>
          ) : null}
          {step.preview ? (
            <DetailField label="Preview">
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-mono text-xs">
                {step.preview}
              </pre>
            </DetailField>
          ) : null}
          {Object.keys(step.arguments ?? {}).length ? (
            <DetailField label="Arguments">
              <dl className="space-y-1">
                {Object.entries(step.arguments).map(([key, value]) => (
                  <div key={key} className="grid grid-cols-[auto_1fr] gap-3">
                    <dt className="font-mono text-muted-foreground">{key}</dt>
                    <dd className="min-w-0 break-words text-right">{value}</dd>
                  </div>
                ))}
              </dl>
            </DetailField>
          ) : null}
          {step.detail ? (
            <DetailField label="Result">
              <p className="whitespace-pre-wrap">{step.detail}</p>
            </DetailField>
          ) : null}
          {step.error ? (
            <DetailField label="Error">
              <p className="rounded-lg bg-status-danger-bg px-3 py-2.5 type-body break-words text-status-danger">
                {step.error}
              </p>
            </DetailField>
          ) : null}
        </dl>
      </Panel>
      {step.progress?.length ? (
        <Panel title="Lifecycle" defaultOpen={false}>
          <ol className="space-y-2 text-xs">
            {step.progress.map((progress, index) => (
              <li
                key={`${progress.stage}-${index}`}
                className="flex items-start gap-2"
              >
                <Check className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="font-mono">{progress.stage}</span>
                  <span className="block text-muted-foreground">
                    {progress.text}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {progress.duration_ms != null
                    ? formatDuration(progress.duration_ms)
                    : "—"}
                </span>
              </li>
            ))}
          </ol>
        </Panel>
      ) : null}
    </>
  );
}

function RuntimeDecisionDetail({
  group,
  step,
}: {
  group: TraceGroup;
  step?: TraceStep;
}) {
  if (!step || step.kind !== "runtime_decision") return null;
  const states = group.assistant.steps
    .filter(
      (item): item is Extract<TraceStep, { kind: "state" }> =>
        item.kind === "state",
    )
    .map((item) => item.state);
  return (
    <>
      <Panel title="Routing decision">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
          <dt className="text-muted-foreground">Intent</dt>
          <dd className="text-right font-mono">{step.intent}</dd>
          <dt className="text-muted-foreground">Effective strategy</dt>
          <dd className="text-right capitalize">{step.harness_mode}</dd>
          <dt className="text-muted-foreground">Semantic Views</dt>
          <dd className="text-right tabular-nums">
            {(step.semantic_view_ids ?? step.semantic_model_ids).length}
          </dd>
        </dl>
      </Panel>
      <StringBadges
        title="Selected tools"
        values={step.selected_tools}
        empty="No tools exposed."
      />
      <StringBadges
        title="Selected skills"
        values={step.selected_skills}
        empty="No task procedure selected."
      />
      <Panel title="State machine" defaultOpen={false}>
        {states.length ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {states.map((state, index) => (
              <span key={`${state}-${index}`} className="contents">
                {index > 0 ? <ArrowRightSmall /> : null}
                <Badge variant="outline" className="font-mono text-xs">
                  {state}
                </Badge>
              </span>
            ))}
          </div>
        ) : (
          <EmptyDetail>State transitions were not recorded.</EmptyDetail>
        )}
      </Panel>
      <Panel title="Prompt budget" defaultOpen={false}>
        {Object.keys(step.prompt_telemetry).length ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-xs">
            {Object.entries(step.prompt_telemetry).map(([category, tokens]) => (
              <div key={category} className="contents">
                <dt className="text-muted-foreground">
                  {humanizeTraceLabel(category)}
                </dt>
                <dd className="text-right tabular-nums">
                  {tokens.toLocaleString()} tokens
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <EmptyDetail>Prompt categories were not recorded.</EmptyDetail>
        )}
      </Panel>
    </>
  );
}

function ActiveStateDetail({ step }: { step?: TraceStep }) {
  if (!step || step.kind !== "active_state") return null;
  const entries = Object.entries(step.state).filter(([, value]) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object")
      return Object.keys(value).length > 0;
    return value !== null && value !== "";
  });
  return (
    <Panel title="Conversation state">
      {entries.length ? (
        <dl className="space-y-3 text-xs">
          {entries.map(([key, value]) => (
            <DetailField key={key} label={humanizeTraceLabel(key)}>
              <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-muted/40 p-2 font-mono text-xs">
                {typeof value === "string"
                  ? value
                  : JSON.stringify(value, null, 2)}
              </pre>
            </DetailField>
          ))}
        </dl>
      ) : (
        <EmptyDetail>No active constraints were retained.</EmptyDetail>
      )}
    </Panel>
  );
}

function StringBadges({
  title,
  values,
  empty,
}: {
  title: string;
  values: string[];
  empty: string;
}) {
  return (
    <Panel title={title} defaultOpen={values.length > 0}>
      {values.length ? (
        <div className="flex flex-wrap gap-1.5">
          {values.map((value) => (
            <Badge key={value} variant="outline" className="font-mono text-xs">
              {value}
            </Badge>
          ))}
        </div>
      ) : (
        <EmptyDetail>{empty}</EmptyDetail>
      )}
    </Panel>
  );
}

function ArrowRightSmall() {
  return <span className="text-xs text-muted-foreground">→</span>;
}

function DetailField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <p className="mb-1 text-xs text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

function EmptyDetail({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function PaneHeading({
  label,
  icon = false,
  collapseSide,
  onCollapse,
}: {
  label: string;
  icon?: boolean;
  collapseSide: "left" | "right";
  onCollapse: () => void;
}) {
  const CollapseIcon =
    collapseSide === "left" ? PanelLeftClose : PanelRightClose;
  return (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2 type-body-medium text-foreground">
      <span className="flex min-w-0 items-center gap-2">
        {icon ? <FileJson className="size-3.5 text-muted-foreground" /> : null}
        <span className="truncate">{label}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="hidden lg:inline-flex"
        onClick={onCollapse}
        aria-label={`Collapse ${label}`}
        title={`Collapse ${label}`}
      >
        <CollapseIcon className="size-3.5" />
      </Button>
    </div>
  );
}

function CollapsedPaneRail({
  label,
  side,
  onExpand,
}: {
  label: string;
  side: "left" | "right";
  onExpand: () => void;
}) {
  const ExpandIcon = side === "left" ? PanelLeftOpen : PanelRightOpen;
  return (
    <aside className="nova-trace-pane-rail hidden min-h-0 flex-none flex-col items-center overflow-hidden border-r bg-muted/10 py-1 lg:flex">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-9 shrink-0"
        onClick={onExpand}
        aria-label={`Expand ${label}`}
        title={`Expand ${label}`}
      >
        <ExpandIcon className="size-4" />
      </Button>
      <button
        type="button"
        onClick={onExpand}
        className="mt-2 flex min-h-0 flex-1 items-start text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="[writing-mode:vertical-rl]">{label}</span>
      </button>
    </aside>
  );
}

function Panel({
  title,
  children,
  defaultOpen = true,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="rounded-xl border">
      <CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {title}
        <ChevronDown className="size-4 text-muted-foreground transition-transform data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t px-3 py-3">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * The pane's scroll body. Radix wraps content in a `display: table` box that
 * grows to its widest child, which pushed the conversation past the pane's
 * edge; a block wrapper lets text and blocks wrap to the pane instead.
 */
const PANE_SCROLL = "min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!";

/** `Runtime Routing` → `Runtime routing`, keeping acronyms such as LLM or SQL. */
function sentenceCase(label: string): string {
  return label
    .split(" ")
    .map((word, index) =>
      index === 0 || /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase(),
    )
    .join(" ");
}

/** Indent per level; a parent's icon centre sits at `RAIL_STEP / 2`. */
const RAIL_STEP = 24;
/** The row's left padding (`px-4`). */
const RAIL_INSET = 16;

type Rail = {
  /** Levels (1-based) whose line passes straight through this row. */
  through: number[];
  /** This row's own line continues to a later sibling. */
  continues: boolean;
  /** This row has children below, so a line leaves its icon. */
  parent: boolean;
};

/** Where Studio-style rail lines run for one row of a flat, depth-ordered list. */
function railFor(nodes: TraceNode[], index: number): Rail {
  const depth = nodes[index].depth;
  const laterAt = (level: number) => {
    for (const next of nodes.slice(index + 1)) {
      if (next.depth < level) return false;
      if (next.depth === level) return true;
    }
    return false;
  };
  const through: number[] = [];
  for (let level = 1; level < depth; level += 1)
    if (laterAt(level)) through.push(level);
  return {
    through,
    continues: depth > 0 && laterAt(depth),
    parent: (nodes[index + 1]?.depth ?? 0) > depth,
  };
}

/**
 * The rail Studio draws for a run's steps: one hairline per level, and a
 * rounded elbow into each step.
 */
function RailLines({ rail, depth }: { rail: Rail; depth: number }) {
  const x = (level: number) => RAIL_INSET + (level - 1) * RAIL_STEP + RAIL_STEP / 2 - 0.5;
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0">
      {rail.through.map((level) => (
        <span
          key={level}
          className="absolute inset-y-0 border-l border-border"
          style={{ left: x(level) }}
        />
      ))}
      {depth > 0 ? (
        <>
          <span
            className="absolute top-0 h-1/2 w-3 rounded-bl-lg border-b border-l border-border"
            style={{ left: x(depth) }}
          />
          {rail.continues ? (
            <span
              className="absolute inset-y-0 border-l border-border"
              style={{ left: x(depth) }}
            />
          ) : null}
        </>
      ) : null}
      {rail.parent ? (
        <span
          className="absolute bottom-0 border-l border-border"
          style={{ left: x(depth + 1), top: "calc(50% + 12px)" }}
        />
      ) : null}
    </span>
  );
}

function buildTraceGroups(turns: ThreadTurn[]): TraceGroup[] {
  const groups: TraceGroup[] = [];
  let latestUser: ThreadTurn | undefined;
  for (const message of turns) {
    if (message.role === "user") {
      latestUser = message;
      continue;
    }
    if (message.role !== "assistant") continue;
    const replayMessages: AgentMessage[] = [];
    if (latestUser) replayMessages.push(toAgentMessage(latestUser));
    replayMessages.push(toAgentMessage(message));
    const transcript =
      replayThread(replayMessages)[0] ?? emptyTranscript(message);
    groups.push(buildGroup(message, latestUser, transcript, groups.length));
    latestUser = undefined;
  }
  return groups;
}

function buildGroup(
  assistant: ThreadTurn,
  user: ThreadTurn | undefined,
  transcript: TranscriptTurn,
  index: number,
): TraceGroup {
  const nodes: TraceNode[] = [];
  const rootId = `${assistant.message_id}:root`;
  const hasProvider = assistant.steps.some((step) => step.kind === "provider");
  const firstOffset = Math.min(
    ...assistant.steps.flatMap((step) =>
      "started_offset_ms" in step && typeof step.started_offset_ms === "number"
        ? [step.started_offset_ms]
        : [],
    ),
  );
  nodes.push({
    id: rootId,
    turnId: assistant.message_id,
    label: `Agent turn ${index + 1}`,
    description: assistant.model_name ?? undefined,
    status: assistant.steps.some(isFailedStep) ? "failed" : "done",
    depth: 0,
    detailKind: "turn",
  });
  // The time before the first recorded step: loading the thread, the agent
  // and its context. Shown so a turn's children account for its duration.
  if (Number.isFinite(firstOffset) && firstOffset >= 100)
    nodes.push({
      id: `${assistant.message_id}:preparation`,
      turnId: assistant.message_id,
      label: "Preparation",
      description: "Loading the conversation, agent and context",
      status: "done",
      depth: 1,
      detailKind: "turn",
      startedOffsetMs: 0,
      durationMs: firstOffset,
    });

  for (const [stepIndex, step] of assistant.steps.entries()) {
    const baseId = stepId(step) ?? `${assistant.message_id}:step:${stepIndex}`;
    const timing = stepTiming(step);
    if (step.kind === "runtime_decision") {
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label: "Runtime Routing",
        description: `${step.intent} · ${step.harness_mode}`,
        status: "done",
        depth: 1,
        detailKind: "runtime",
        step,
        ...timing,
      });
      continue;
    }
    if (step.kind === "guard") {
      nodes.push({
        id: `${baseId}:guard:${stepIndex}`,
        turnId: assistant.message_id,
        label: `Guard · ${step.rule_id}`,
        description: `${step.action}${step.tool_name ? ` · ${step.tool_name}` : ""}`,
        status: step.action === "blocked" ? "failed" : "done",
        depth: 1,
        detailKind: "guard",
        step,
        toolCallId: step.tool_call_id,
      });
      continue;
    }
    if (step.kind === "active_state") {
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label: "Active Conversation State",
        status: "done",
        depth: 1,
        detailKind: "active-state",
        step,
        ...timing,
      });
      continue;
    }
    if (step.kind === "state") continue;
    if (step.kind === "provider") {
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label:
          step.purpose === "response"
            ? "LLM Response Generation"
            : "LLM Planning",
        status: normalizeStatus(step.status),
        depth: 1,
        detailKind: "provider",
        step,
        ...timing,
      });
      continue;
    }
    if (step.kind === "reasoning") {
      // A reasoning phase is shown unless a recorded model call already
      // covers its time, or it is an instant marker. Hiding every plan phase
      // whenever any model call was recorded dropped the planning call (often
      // most of the turn) when only the response call had a provider step.
      if (coveredByProvider(step, assistant.steps)) continue;
      if (
        ["act", "answer"].includes(step.phase) &&
        (step.duration_ms ?? 0) < 1
      )
        continue;
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label: reasoningLabel(step.phase),
        description: step.text,
        status: normalizeStatus(step.status ?? "done"),
        depth: 1,
        detailKind: "reasoning",
        step,
        ...timing,
      });
      continue;
    }
    if (step.kind === "tool") {
      const detail = toolTraceDetail(step);
      const toolNode: TraceNode = {
        id: baseId,
        turnId: assistant.message_id,
        label: toolLabel(step.name),
        description: step.status_text || step.detail || undefined,
        status: normalizeStatus(step.status),
        depth: 1,
        detailKind: step.name === "data_to_chart" ? "chart" : "tool",
        step,
        toolCallId: step.tool_call_id,
        ...timing,
      };
      nodes.push(toolNode);
      if (detail?.kind === "semantic_context") {
        nodes.push({
          id: `${baseId}:semantic`,
          turnId: assistant.message_id,
          label: "Semantic Context",
          description:
            stringValue(objectValue(detail.semantic_model)?.name) || undefined,
          status: toolNode.status,
          depth: 2,
          detailKind: "semantic",
          step,
          toolCallId: step.tool_call_id,
          startedOffsetMs: timing.startedOffsetMs,
          durationMs: numberValue(detail.generation_duration_ms) ?? undefined,
        });
        if (stringValue(detail.generated_sql)) {
          nodes.push({
            id: `${baseId}:sql`,
            turnId: assistant.message_id,
            label: "SQL Execution",
            description: step.status_text || "Ran the generated query",
            status: toolNode.status,
            depth: 2,
            detailKind: "sql",
            step,
            toolCallId: step.tool_call_id,
            startedOffsetMs:
              timing.startedOffsetMs == null
                ? undefined
                : timing.startedOffsetMs +
                  (numberValue(detail.generation_duration_ms) ?? 0),
            durationMs: numberValue(detail.execution_duration_ms) ?? undefined,
          });
        }
      }
      continue;
    }
    if (step.kind === "context") {
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label: "Context Management",
        status: "done",
        depth: 1,
        detailKind: "context",
        step,
        ...timing,
      });
      continue;
    }
    if (step.kind === "answer" && !hasProvider) {
      nodes.push({
        id: baseId,
        turnId: assistant.message_id,
        label: "LLM Response Generation",
        status: "done",
        depth: 1,
        detailKind: "response",
        step,
        ...timing,
      });
    }
  }

  if (!nodes.some((node) => node.detailKind === "response")) {
    const responseProvider = [...nodes]
      .reverse()
      .find(
        (node) =>
          node.step?.kind === "provider" && node.step.purpose === "response",
      );
    if (responseProvider) responseProvider.detailKind = "response";
    else
      nodes.push({
        id: `${assistant.message_id}:response`,
        turnId: assistant.message_id,
        label: "LLM Response Generation",
        status: "done",
        depth: 1,
        detailKind: "response",
      });
  }

  const durationMs =
    nodes.reduce(
      (highest, node) =>
        node.startedOffsetMs == null || node.durationMs == null
          ? highest
          : Math.max(highest, node.startedOffsetMs + node.durationMs),
      0,
    ) || undefined;
  nodes[0].durationMs = durationMs;
  nodes[0].startedOffsetMs = 0;
  const contentNode = new Map<string, string>();
  const response = [...nodes]
    .reverse()
    .find((node) => node.detailKind === "response");
  contentNode.set("answer", response?.id ?? rootId);
  for (const step of assistant.steps) {
    if (step.kind === "text" && step.content_id)
      contentNode.set(step.content_id, response?.id ?? rootId);
    if (
      (step.kind === "table" ||
        step.kind === "chart" ||
        step.kind === "citation") &&
      step.content_id
    ) {
      const producers = nodes.filter(
        (node) =>
          node.toolCallId &&
          "tool_call_id" in step &&
          node.toolCallId === step.tool_call_id,
      );
      const producer =
        step.kind === "table"
          ? (producers.find((node) => node.detailKind === "sql") ??
            producers[0])
          : (producers.find((node) => node.detailKind === "chart") ??
            producers[0]);
      contentNode.set(step.content_id, producer?.id ?? rootId);
    }
  }
  return {
    id: assistant.message_id,
    index,
    question: user?.content ?? "",
    assistant,
    transcript,
    nodes,
    durationMs,
    contentNode,
  };
}

function toAgentMessage(turn: ThreadTurn): AgentMessage {
  return {
    message_id: turn.message_id,
    role:
      turn.role === "tool"
        ? "tool"
        : turn.role === "assistant"
          ? "assistant"
          : "user",
    content: turn.content,
    created_at: turn.created_at,
    steps: turn.steps,
    prompt_tokens: turn.prompt_tokens,
    completion_tokens: turn.completion_tokens,
    total_tokens: turn.total_tokens,
    model_name: turn.model_name,
  };
}

function emptyTranscript(message: ThreadTurn): TranscriptTurn {
  return {
    id: message.message_id,
    question: "",
    steps: [],
    answer: message.content,
    content: [],
    blocks: { tables: [], charts: [], citations: [] },
    state: "done",
    run: emptyRunState("done"),
    protocolVersion: 1,
  };
}

function responseNodeFor(group: TraceGroup): TraceNode | undefined {
  return [...group.nodes]
    .reverse()
    .find((node) => node.detailKind === "response");
}

function nodeIcon(node: TraceNode) {
  if (node.depth === 0) return Bot;
  if (node.status === "failed") return CircleAlert;
  if (node.detailKind === "semantic") return FileJson;
  if (node.detailKind === "sql" || node.detailKind === "tool") return Database;
  if (node.detailKind === "chart") return BarChart3;
  if (node.detailKind === "response") return MessageSquareText;
  if (node.detailKind === "provider") return Sparkles;
  if (node.detailKind === "context") return Clock3;
  if (node.detailKind === "active-state") return FileJson;
  if (node.detailKind === "guard") return ShieldAlert;
  return Route;
}

function stepId(step: TraceStep): string | undefined {
  return "step_id" in step ? step.step_id : undefined;
}
function stepTiming(
  step: TraceStep,
): Pick<TraceNode, "startedOffsetMs" | "durationMs"> {
  return "started_offset_ms" in step
    ? { startedOffsetMs: step.started_offset_ms, durationMs: step.duration_ms }
    : {};
}
function isFailedStep(step: TraceStep): boolean {
  return "status" in step && step.status === "failed";
}
function normalizeStatus(status: string): TraceNode["status"] {
  if (["failed", "denied", "cancelled"].includes(status)) return "failed";
  return ["running", "pending"].includes(status) ? "running" : "done";
}
/** A reasoning step whose time a recorded model call (provider step) covers. */
function coveredByProvider(step: TraceStep, steps: TraceStep[]): boolean {
  if (!("started_offset_ms" in step) || typeof step.started_offset_ms !== "number")
    return steps.some((other) => other.kind === "provider");
  const start = step.started_offset_ms;
  const end = start + Math.max(1, step.duration_ms ?? 0);
  return steps.some(
    (other) =>
      other.kind === "provider" &&
      "started_offset_ms" in other &&
      typeof other.started_offset_ms === "number" &&
      other.started_offset_ms >= start - 1 &&
      other.started_offset_ms <= end + 1,
  );
}

function reasoningLabel(phase: string): string {
  if (phase === "observe") return "Result review";
  if (phase === "skill") return "Skill loading";
  if (phase === "answer") return "LLM response generation";
  return "LLM planning";
}
function toolLabel(name: string): string {
  if (name === "semantic_query") return "Semantic Query";
  if (name === "query_execute") return "SQL Execution";
  if (name === "data_to_chart") return "Chart Generation";
  if (name === "load_skill") return "Skill Loading";
  return name
    .replace(/_/g, " ")
    .replace(/\b\w/g, (character: string) => character.toUpperCase());
}
function toolTraceDetail(step?: TraceStep): Record<string, unknown> | null {
  return step?.kind === "tool" && step.trace_detail ? step.trace_detail : null;
}
function humanizeTraceLabel(value: string): string {
  return value
    .replace(/_/g, " ")
    .replace(/\b\w/g, (letter: string) => letter.toUpperCase());
}
function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function arrayOfObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value
        .map(objectValue)
        .filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
}
function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))}ms`;
  if (milliseconds < 60_000)
    return `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(milliseconds / 60_000);
  const seconds = Math.round((milliseconds % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
