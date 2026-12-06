import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  Bookmark,
  BookOpen,
  Box as BoxIcon,
  BrainCircuit,
  ChartColumn,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  CircleCheck,
  Copy,
  Database,
  Eye,
  File,
  FileBraces,
  FileImage,
  FileSpreadsheet,
  Hash,
  History,
  Layers,
  Link,
  ListChecks,
  MessageSquare,
  WandSparkles,
  Lock,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  RefreshCw,
  Route,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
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
import { RunTrace } from "@/features/studio/run-trace";
import type { RailStep } from "@/features/studio/thought-turn";
import { AnswerFooter } from "@/features/studio/answer-footer";
import { AnswerSources } from "@/features/studio/answer-sources";
import { TurnContent } from "@/features/studio/turn-content";
import { CountPill, IconTile } from "@/features/intelligence/lake-kit";
import { InitialsAvatar } from "@/features/monitoring/components/lake-kit";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { PhoneAppBar, phoneTapIconClass } from "@/components/layout/phone-header";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type Pane = "conversation" | "thread" | "detail";
type DetailKind =
  | "turn"
  | "runtime"
  | "active-state"
  | "provider"
  | "reasoning"
  | "review"
  | "skill"
  | "attachments"
  | "semantic"
  | "sql"
  | "toolcall"
  | "chart"
  | "tool"
  | "response"
  | "context"
  | "memory"
  | "guard";

type TraceNode = {
  id: string;
  turnId: string;
  label: string;
  description?: string;
  status: "done" | "failed" | "running";
  /** 0 for a step of the turn, 1 for a step inside another (a tool call inside SQL execution). */
  depth: number;
  detailKind: DetailKind;
  icon: LucideIcon;
  /** A failed step reads in the danger tone, a guard refusal in the warning tone. */
  tone?: "danger" | "warning";
  startedOffsetMs?: number;
  durationMs?: number;
  step?: TraceStep;
  toolCallId?: string;
  /** What the agent said around a model call (narration steps), already screened. */
  narration?: string[];
};

type TraceGroup = {
  id: string;
  index: number;
  question: string;
  user?: ThreadTurn;
  assistant: ThreadTurn;
  transcript: TranscriptTurn;
  nodes: TraceNode[];
  durationMs?: number;
  contentNode: Map<string, string>;
  errors: number;
  refused: boolean;
};

type Selection = {
  turnId: string;
  nodeId: string;
  contentId?: string;
};

/** Conversation pane width (frame O2). */
const CONVERSATION_WIDTH = 460;

/** Linked, read-only observability view for a persisted agent conversation (frames O2-O5). */
export function ThreadTraceView({
  agentId,
  agentName,
  threadId,
  onClose,
}: {
  agentId: string;
  agentName?: string;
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
  const [openTurns, setOpenTurns] = useState<Set<string>>(new Set());
  const [mobilePane, setMobilePane] = useState<Pane>("conversation");
  const [conversationCollapsed, setConversationCollapsed] = useState(false);
  const [fullView, setFullView] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [matchIndex, setMatchIndex] = useState(0);
  const timelineRefs = useRef(new Map<string, HTMLButtonElement>());
  const conversationRefs = useRef(new Map<string, HTMLDivElement>());
  // Compact (RULES §5b, P11, P11b): Chat, Steps and Detail as a pushed page.
  const compact = useIsMobile();

  useEffect(() => {
    if (!groups.length) return;
    setSelection((current) => {
      if (current && groups.some((group) => group.id === current.turnId))
        return current;
      return { turnId: groups[0].id, nodeId: groups[0].nodes[0].id };
    });
  }, [groups]);

  // Thread details opens the turn of the selected step and folds the others
  // (frame O2); a person can still open any turn by hand.
  const selectedTurnId = selection?.turnId;
  useEffect(() => {
    if (!selectedTurnId) return;
    setOpenTurns(new Set([selectedTurnId]));
  }, [selectedTurnId]);

  useEffect(() => {
    if (!selection) return;
    timelineRefs.current
      .get(selection.nodeId)
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selection]);

  useEffect(() => {
    if (!selectedTurnId) return;
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    conversationRefs.current.get(selectedTurnId)?.scrollIntoView({
      block: "start",
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [selectedTurnId, fullView]);

  const matches = useMemo(() => searchMatches(groups, query), [groups, query]);
  const currentMatch = matches.length
    ? matches[Math.min(matchIndex, matches.length - 1)]
    : undefined;
  useEffect(() => {
    if (!currentMatch) return;
    setSelection({ turnId: currentMatch.turnId, nodeId: currentMatch.id });
  }, [currentMatch]);

  if (traceQuery.isError) {
    return (
      <FullScreen>
        <div className="flex h-full items-center justify-center">
          <div className="max-w-sm text-center">
            <p className="type-body-medium">Could not load this conversation</p>
            <p className="mt-1 type-body text-muted-foreground">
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
  if (traceQuery.isLoading || !trace) {
    return (
      <FullScreen>
        <Skeleton className="m-6 min-h-0 flex-1" />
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
  const toggleTurn = (turnId: string) =>
    setOpenTurns((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  const allOpen = groups.every((group) => openTurns.has(group.id));
  const role = groups.find((group) => group.user?.active_role)?.user?.active_role;
  const person = trace.user_name;
  const name = agentName ?? "Agent";

  const conversation = (
    <ConversationChat
      groups={groups}
      selection={selection}
      activeNode={fullView ? undefined : activeNode}
      refs={conversationRefs}
      agentName={name}
      person={person}
      wide={fullView}
      onSelect={(next) => select(next, "thread")}
    />
  );

  if (compact)
    return (
      <CompactTrace
        trace={trace}
        groups={groups}
        role={role}
        activeGroup={activeGroup}
        activeNode={activeNode}
        conversation={conversation}
        query={query}
        matches={matches}
        onQuery={(value) => {
          setQuery(value);
          setMatchIndex(0);
        }}
        onSelect={(next) => setSelection(next)}
        onClose={onClose}
      />
    );

  return (
    <FullScreen>
      <TraceHeader
        trace={trace}
        role={role}
        query={query}
        matchCount={matches.length}
        matchPosition={currentMatch ? matches.indexOf(currentMatch) + 1 : 0}
        onQuery={(value) => {
          setQuery(value);
          setMatchIndex(0);
        }}
        onStep={(delta) =>
          setMatchIndex((index) =>
            matches.length ? (index + delta + matches.length) % matches.length : 0,
          )
        }
        fullView={fullView}
        onFullView={setFullView}
        onClose={onClose}
      />
      {fullView ? (
        <>
          {trace.read_only ? (
            <div className="flex h-[34px] shrink-0 items-center gap-2 border-b border-divider bg-subtle px-4">
              <Eye className="size-3.5 shrink-0 text-ink-secondary" />
              <p className="min-w-0 flex-1 truncate type-body text-ink-secondary">
                Viewing {person}&apos;s conversation as an auditor · read only
              </p>
              <span className="shrink-0 type-caption text-muted-foreground">
                Your view is recorded in Audit
              </span>
            </div>
          ) : null}
          <ScrollArea className={cn(PANE_SCROLL, "[container-type:size]")}>{conversation}</ScrollArea>
          <div className="flex h-11 shrink-0 items-center justify-center gap-2 border-t border-divider">
            <Lock className="size-3 text-muted-foreground" />
            <p className="type-caption text-muted-foreground">
              Read only. You cannot reply in this conversation, and nothing here
              runs again.
            </p>
          </div>
        </>
      ) : (
        <>
          <div className="flex shrink-0 border-b border-border px-4 py-2 lg:hidden">
            <div className="inline-flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5 max-sm:h-11 max-sm:w-full max-sm:rounded-[10px]">
              {(["conversation", "thread", "detail"] as const).map((pane) => (
                <button
                  key={pane}
                  type="button"
                  onClick={() => setMobilePane(pane)}
                  className={cn(
                    // Compact (RULES §5b, P11): a full-width control with 40 px segments.
                    "h-[22px] rounded-sm px-2 transition-colors max-sm:h-10 max-sm:flex-1 max-sm:rounded-lg max-sm:text-sm",
                    mobilePane === pane
                      ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(24,24,27,0.08)]"
                      : "type-caption text-ink-secondary hover:text-foreground",
                  )}
                >
                  {PANE_LABEL[pane]}
                </button>
              ))}
            </div>
          </div>
          <div className="flex min-h-0 flex-1 overflow-x-auto">
            <div
              data-testid="conversation-pane-shell"
              data-collapsed={conversationCollapsed}
              className={cn(
                "min-h-0 min-w-0 flex-1 flex-col border-border lg:flex lg:flex-none lg:border-r",
                conversationCollapsed ? "lg:w-11" : "lg:w-[460px]",
                mobilePane === "conversation" ? "flex" : "hidden",
              )}
              style={{ maxWidth: conversationCollapsed ? undefined : CONVERSATION_WIDTH }}
            >
              {conversationCollapsed ? (
                <CollapsedConversation
                  groups={groups}
                  selectedTurn={selection?.turnId}
                  onExpand={() => setConversationCollapsed(false)}
                  onSelect={(group) =>
                    select({ turnId: group.id, nodeId: group.nodes[0].id })
                  }
                />
              ) : (
                <section className="flex min-h-0 flex-1 flex-col">
                  <PaneHead title="Conversation">
                    <span className="truncate type-caption text-muted-foreground">
                      {count(groups.length, "turn")} · as LakeStudio shows it
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Open the full conversation"
                      title="Open the full conversation"
                      onClick={() => setFullView(true)}
                    >
                      <Maximize2 className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="hidden lg:inline-flex"
                      aria-label="Collapse Conversation"
                      title="Collapse Conversation"
                      onClick={() => setConversationCollapsed(true)}
                    >
                      <PanelLeftClose className="size-4" />
                    </Button>
                  </PaneHead>
                  <ScrollArea className={cn(PANE_SCROLL, "[container-type:size]")}>{conversation}</ScrollArea>
                </section>
              )}
            </div>
            <div
              data-testid="thread-pane-shell"
              className={cn(
                "min-h-0 min-w-0 flex-1 flex-col border-border lg:flex lg:min-w-[20rem] lg:border-r",
                mobilePane === "thread" ? "flex" : "hidden",
              )}
            >
              <ThreadDetailsPane
                trace={trace}
                groups={groups}
                selection={selection}
                openTurns={openTurns}
                matches={query ? new Set(matches.map((node) => node.id)) : null}
                refs={timelineRefs}
                allOpen={allOpen}
                onToggleAll={() =>
                  setOpenTurns(allOpen ? new Set() : new Set(groups.map((group) => group.id)))
                }
                onToggleTurn={toggleTurn}
                onSelect={(next) => select(next, "detail")}
              />
            </div>
            <div
              data-testid="detail-pane-shell"
              className={cn(
                "min-h-0 min-w-0 flex-1 flex-col lg:flex lg:w-[360px] lg:flex-none",
                mobilePane === "detail" ? "flex" : "hidden",
              )}
            >
              <StepDetailPane
                trace={trace}
                group={activeGroup}
                node={activeNode}
                onSelect={(next) => select(next)}
              />
            </div>
          </div>
        </>
      )}
    </FullScreen>
  );
}

/** True inside the Compact trace (P11b): panels use the phone type and 44 px heads. */
const CompactContext = createContext(false);

type CompactPane = "chat" | "steps" | "detail";
const COMPACT_PANES: [CompactPane, string][] = [
  ["chat", "Chat"],
  ["steps", "Steps"],
  ["detail", "Detail"],
];

/**
 * Frames P11 and P11b (mob_space `mMonitor`): below 640 px the trace is a
 * pushed page over the shell, with no tab bar. An app bar, a 44 px segmented
 * control (Chat, Steps, Detail), then the turn picker and 52 px step rows with
 * a time and a 52 px bar; a tapped step opens Detail with its own app bar.
 */
function CompactTrace({
  trace,
  groups,
  role,
  activeGroup,
  activeNode,
  conversation,
  query,
  matches,
  onQuery,
  onSelect,
  onClose,
}: {
  trace: ThreadTrace;
  groups: TraceGroup[];
  role?: string | null;
  activeGroup?: TraceGroup;
  activeNode?: TraceNode;
  conversation: React.ReactNode;
  query: string | null;
  matches: TraceNode[];
  onQuery: (value: string | null) => void;
  onSelect: (selection: Selection) => void;
  onClose: () => void;
}) {
  const [pane, setPane] = useState<CompactPane>("steps");
  const matched = query ? new Set(matches.map((node) => node.id)) : null;
  const detail = pane === "detail" && activeGroup && activeNode;
  const position = activeGroup && activeNode ? activeGroup.nodes.indexOf(activeNode) + 1 : 0;
  const appBar = detail ? (
    <PhoneAppBar
      className="sm:flex"
      title={activeNode.label}
      subtitle={[
        `Turn ${activeGroup.index + 1}`,
        `step ${position} of ${activeGroup.nodes.length}`,
        activeNode.durationMs != null ? formatDuration(activeNode.durationMs) : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      onBack={() => setPane("steps")}
      backLabel="Back to steps"
      actions={
        <button
          type="button"
          aria-label="Copy this step as JSON"
          title="Copy this step as JSON"
          className={phoneTapIconClass}
          onClick={() => void navigator.clipboard?.writeText(JSON.stringify(activeNode.step ?? { label: activeNode.label }, null, 2))}
        >
          <Copy aria-hidden="true" />
        </button>
      }
    />
  ) : (
    <PhoneAppBar
      className="sm:flex"
      title={trace.title}
      subtitle={[trace.user_name, role, `${trace.total_tokens.toLocaleString()} tokens`].filter(Boolean).join(" · ")}
      onBack={onClose}
      backLabel="Back to conversations"
      actions={
        <button
          type="button"
          aria-label="Search in trace"
          aria-pressed={query !== null}
          className={phoneTapIconClass}
          onClick={() => {
            onQuery(query === null ? "" : null);
            setPane("steps");
          }}
        >
          <Search aria-hidden="true" />
        </button>
      }
    />
  );
  return (
    <div data-slot="thread-trace" data-compact className="fixed inset-0 z-50 flex flex-col bg-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      {appBar}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4">
        <div role="tablist" aria-label="Trace view" className="flex h-11 shrink-0 gap-0.5 rounded-[10px] bg-muted p-[3px]">
          {COMPACT_PANES.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={pane === key}
              onClick={() => setPane(key)}
              className={cn(
                "flex flex-1 items-center justify-center rounded-lg text-[14px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                pane === key
                  ? "border border-border bg-surface font-medium text-foreground"
                  : "text-ink-secondary",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {pane === "chat" ? (
          <div className="-mx-4 min-w-0">{conversation}</div>
        ) : pane === "detail" ? (
          activeGroup && activeNode ? (
            <CompactContext.Provider value>
              <StepPanels key={activeNode.id} trace={trace} group={activeGroup} node={activeNode} onSelect={onSelect} />
            </CompactContext.Provider>
          ) : (
            <p className="text-[14px] leading-5 text-muted-foreground">Tap a step to see its detail.</p>
          )
        ) : (
          <>
            {query !== null ? (
              <div className="flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-input bg-surface px-3">
                <Search className="size-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />
                <input
                  autoFocus
                  aria-label="Search steps"
                  value={query}
                  onChange={(event) => onQuery(event.target.value)}
                  placeholder="Search steps"
                  className="min-w-0 flex-1 bg-transparent text-[14px] leading-5 text-foreground outline-none placeholder:text-muted-foreground"
                />
                {query ? (
                  <span className="shrink-0 text-[12px] leading-4 tabular-nums text-muted-foreground">
                    {matches.length ? count(matches.length, "match", "matches") : "No matches"}
                  </span>
                ) : null}
              </div>
            ) : null}
            {activeGroup ? (
              <TurnPicker
                groups={groups}
                group={activeGroup}
                onPick={(group) => onSelect({ turnId: group.id, nodeId: group.nodes[0].id })}
              />
            ) : null}
            {activeGroup ? (
              <CompactSteps
                group={activeGroup}
                selectedId={activeNode?.id}
                matched={matched}
                onOpen={(node) => {
                  onSelect({ turnId: node.turnId, nodeId: node.id });
                  setPane("detail");
                }}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** P11 turn picker: 52 high, radius 10, 1 px border, padding 0 12, gap 8. */
function TurnPicker({ groups, group, onPick }: { groups: TraceGroup[]; group: TraceGroup; onPick: (group: TraceGroup) => void }) {
  const files = group.user?.attachments?.length ?? 0;
  const meta = [
    count(group.nodes.length, "step"),
    group.durationMs != null ? formatDuration(group.durationMs) : null,
    files ? `${count(files, "file")} attached` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Turn ${group.index + 1} of ${groups.length}. Pick another turn`}
        className="flex h-[52px] w-full shrink-0 items-center gap-2 rounded-[10px] border border-border px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[14px] leading-5 font-medium text-foreground">
            Turn {group.index + 1} of {groups.length} · {group.question || "No question recorded"}
          </span>
          <span className="truncate text-[12px] leading-4 tabular-nums text-muted-foreground">{meta}</span>
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[var(--radix-dropdown-menu-trigger-width)]">
        {groups.map((item) => (
          <DropdownMenuItem key={item.id} className="min-h-11" onSelect={() => onPick(item)}>
            <span className="truncate">
              Turn {item.index + 1} · {item.question || "No question recorded"}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PHONE_STEP_ICONS: Record<string, LucideIcon> = {
  Preparation: ListChecks,
  "Skill loading": WandSparkles,
  "LLM response generation": MessageSquare,
};

/**
 * P11 step rows: the turn's top-level steps, 52 high, padding 0 8, gap 12, a
 * 20 px icon, Body/Medium over a caption, then the time over a 52 × 4 bar
 * scaled to the longest step. The selected row is tinted, radius 10.
 */
function CompactSteps({
  group,
  selectedId,
  matched,
  onOpen,
}: {
  group: TraceGroup;
  selectedId?: string;
  matched: Set<string> | null;
  onOpen: (node: TraceNode) => void;
}) {
  const rows = group.nodes.filter((node) => node.depth === 0);
  // mob_space STEPS draws these three steps with other icons than the desktop
  // trace (agent_obs); each layout follows its own frame.
  const longest = Math.max(1, ...rows.map((node) => node.durationMs ?? 0));
  return (
    <ul className="flex flex-col gap-0.5">
      {rows.map((node, index) => {
        const Icon = PHONE_STEP_ICONS[node.label] ?? node.icon;
        const selected = node.id === selectedId;
        const dim = matched !== null && !matched.has(node.id);
        const last = index === rows.length - 1;
        const tone = node.tone === "danger" ? "text-status-danger" : node.tone === "warning" ? "text-status-warning" : null;
        const fill =
          node.tone === "danger"
            ? "bg-status-danger"
            : node.tone === "warning"
              ? "bg-status-warning"
              : selected
                ? "bg-lake"
                : "bg-input";
        return (
          <li key={node.id}>
            <button
              type="button"
              aria-current={selected ? "step" : undefined}
              onClick={() => onOpen(node)}
              className={cn(
                "flex h-[52px] w-full items-center gap-3 px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected ? "rounded-[10px] bg-selected" : !last && "border-b border-divider",
                dim && "opacity-50",
              )}
            >
              <Icon
                aria-hidden="true"
                className={cn("size-5 shrink-0", tone ?? (selected ? "text-lake" : "text-ink-secondary"))}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className={cn("truncate text-[14px] leading-5 font-medium", tone ?? "text-foreground")}>{node.label}</span>
                {node.description ? (
                  <span className="truncate text-[12px] leading-4 text-muted-foreground">{node.description}</span>
                ) : null}
              </span>
              <span className="flex w-14 shrink-0 flex-col items-end gap-1">
                <span className="text-[12px] leading-4 tabular-nums text-ink-secondary">
                  {node.durationMs != null ? formatDuration(node.durationMs) : "—"}
                </span>
                <span aria-hidden="true" className="relative h-1 w-[52px] overflow-hidden rounded-sm bg-muted">
                  <span
                    className={cn("absolute inset-y-0 left-0 rounded-sm", fill)}
                    style={{ width: Math.max(2, (52 * 0.92 * (node.durationMs ?? 0)) / longest) }}
                  />
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const PANE_LABEL: Record<Pane, string> = {
  conversation: "Conversation",
  thread: "Thread details",
  detail: "Trace detail",
};

function FullScreen({ children }: { children: React.ReactNode }) {
  return (
    // Frame O2: the trace opens inside the Observability tab, flush with the
    // content surface under the agent's tab row.
    <div data-slot="thread-trace" className="flex min-h-0 flex-1 flex-col bg-surface">
      {children}
    </div>
  );
}

/** Frame O2 trace header: back, title and id, search, who asked as which role, tokens, link, close. */
function TraceHeader({
  trace,
  role,
  query,
  matchCount,
  matchPosition,
  onQuery,
  onStep,
  fullView,
  onFullView,
  onClose,
}: {
  trace: ThreadTrace;
  role?: string | null;
  query: string | null;
  matchCount: number;
  matchPosition: number;
  onQuery: (value: string | null) => void;
  onStep: (delta: number) => void;
  fullView: boolean;
  onFullView: (value: boolean) => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyLink = () => {
    const url = new URL(window.location.href);
    url.searchParams.set("thread", trace.thread_id);
    void navigator.clipboard?.writeText(url.toString()).then(() => setCopied(true));
  };
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-y border-border px-3">
      <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Back to conversations">
        <ChevronLeft />
      </Button>
      <div className="min-w-0 flex-1">
        <div className="truncate type-body-medium text-foreground">{trace.title}</div>
        <div className="truncate type-mono text-muted-foreground">{trace.thread_id}</div>
      </div>
      {query !== null && !fullView ? (
        <div className="flex h-7 w-[300px] shrink-0 items-center gap-1.5 rounded-[7px] border border-lake bg-surface ps-2 pe-1 max-md:w-48">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            aria-label="Search in trace"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onQuery(null);
              if (event.key === "Enter") onStep(event.shiftKey ? -1 : 1);
            }}
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
            placeholder="Search steps"
          />
          {query ? (
            <span className="shrink-0 type-caption tabular-nums text-muted-foreground">
              {matchCount ? `${matchPosition} of ${matchCount}` : "No matches"}
            </span>
          ) : null}
          <Button variant="ghost" size="icon-sm" aria-label="Previous match" disabled={!matchCount} onClick={() => onStep(-1)}>
            <ChevronUp />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Next match" disabled={!matchCount} onClick={() => onStep(1)}>
            <ChevronDown />
          </Button>
        </div>
      ) : (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Search in trace"
          title="Search in trace"
          onClick={() => {
            // From the full conversation, searching goes back to the trace.
            onFullView(false);
            onQuery("");
          }}
        >
          <Search />
        </Button>
      )}
      {fullView ? (
        <label className="flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border border-border px-2 type-body text-foreground">
          <Switch
            checked={false}
            onCheckedChange={(checked) => {
              if (checked) onFullView(false);
            }}
            aria-label="Show trace"
          />
          Show trace
        </label>
      ) : null}
      <span className="hidden shrink-0 items-center gap-1.5 sm:flex">
        <InitialsAvatar name={trace.user_name} tone="lake" />
        <span className="type-body text-foreground">{trace.user_name}</span>
        {role ? (
          <span className="inline-flex h-5 items-center gap-1 rounded-[5px] bg-muted px-1.5 type-caption-medium text-ink-secondary">
            <Shield className="size-[11px] text-muted-foreground" />
            {role}
          </span>
        ) : null}
      </span>
      <span className="hidden shrink-0 items-center gap-1 type-caption tabular-nums text-ink-secondary md:flex">
        <Hash className="size-[13px] text-muted-foreground" />
        {trace.total_tokens.toLocaleString()} tokens
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copied ? "Link copied" : "Copy link"}
        title={copied ? "Link copied" : "Copy link"}
        onClick={copyLink}
      >
        <Link />
      </Button>
      <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close">
        <X />
      </Button>
    </header>
  );
}

/** Frame O2 pane header: 38 high, Body/Medium title, its tools on the right. */
function PaneHead({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-border ps-3.5 pe-2">
      <h3 className="min-w-0 flex-1 truncate type-body-medium text-foreground">{title}</h3>
      {children}
    </div>
  );
}

/** Frame O4: the conversation pane collapsed to a rail of turn numbers. */
function CollapsedConversation({
  groups,
  selectedTurn,
  onExpand,
  onSelect,
}: {
  groups: TraceGroup[];
  selectedTurn?: string;
  onExpand: () => void;
  onSelect: (group: TraceGroup) => void;
}) {
  return (
    <aside className="hidden min-h-0 flex-1 flex-col items-center gap-1.5 py-2 lg:flex">
      <Button variant="ghost" size="icon-sm" aria-label="Expand Conversation" title="Expand Conversation" onClick={onExpand}>
        <PanelLeftOpen />
      </Button>
      <span aria-hidden className="h-1" />
      {groups.map((group) => {
        const selected = group.id === selectedTurn;
        return (
          <button
            key={group.id}
            type="button"
            aria-label={`Turn ${group.index + 1}`}
            aria-pressed={selected}
            onClick={() => onSelect(group)}
            className={cn(
              "grid size-[26px] place-items-center rounded-[7px] border type-caption-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected ? "border-lake bg-selected text-lake" : "border-border text-ink-secondary hover:bg-subtle",
            )}
          >
            {group.index + 1}
          </button>
        );
      })}
    </aside>
  );
}

/** The conversation as LakeStudio shows it, with the turn selected in the trace highlighted. */
function ConversationChat({
  groups,
  selection,
  activeNode,
  refs,
  agentName,
  person,
  wide,
  onSelect,
}: {
  groups: TraceGroup[];
  selection: Selection | null;
  activeNode?: TraceNode;
  refs: React.RefObject<Map<string, HTMLDivElement>>;
  agentName: string;
  person: string;
  wide: boolean;
  onSelect: (selection: Selection) => void;
}) {
  return (
    <div
      data-testid="conversation-preview"
      className={cn(
        "mx-auto flex w-full min-w-0 flex-col pb-3.5 [&_[aria-label='Answer_actions']_button_svg]:size-4",
        wide ? "max-w-[720px] gap-[22px] px-4 pt-5" : "max-w-[432px] gap-[18px] px-3 pt-3",
      )}
    >
      {groups.map((group) => {
        const selected = !wide && selection?.turnId === group.id;
        const responseNode = responseNodeFor(group);
        const linkedStep =
          selected && activeNode && PROCESS_KINDS.has(activeNode.detailKind)
            ? activeNode
            : undefined;
        const role = group.user?.active_role;
        const sent = group.user ? clockTime(group.user.created_at) : "";
        const runSteps = withRecordedStatements(group);
        const shownSteps = conversationSteps(group, runSteps);
        const lastSelected = selected && group === groups[groups.length - 1];
        const turn = (
          <div
            key={group.id}
            ref={(element) => {
              if (element) refs.current.set(group.id, element);
              else refs.current.delete(group.id);
            }}
            data-testid={`conversation-turn-${group.index + 1}`}
            data-turn-id={group.id}
            data-selected={selected || undefined}
            className={cn(
              // The selected turn scrolls in under the end of the turn before it (O2).
              "flex scroll-mt-[74px] flex-col gap-4",
              selected && "-mx-3 rounded-xl bg-selected p-3",
              selected && !lastSelected && "gap-[18px]",
              lastSelected && "scroll-mt-[138px]",
            )}
          >
            {group.question || group.user?.attachments?.length ? (
              <div className="flex flex-col items-end gap-1.5">
                {group.user?.attachments?.length ? (
                  <div className="flex flex-wrap items-end justify-end gap-2">
                    {group.user.attachments.map((file) => (
                      <SentFile key={file.name} file={file} />
                    ))}
                  </div>
                ) : null}
                {group.question ? (
                  <button
                    type="button"
                    onClick={() =>
                      onSelect({ turnId: group.id, nodeId: group.nodes[0].id })
                    }
                    className="max-w-[78%] rounded-[14px] bg-muted px-3.5 py-[9px] text-left type-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="break-words whitespace-pre-wrap">{group.question}</span>
                  </button>
                ) : null}
                <p className="flex gap-1.5 type-caption text-muted-foreground">
                  <span>{role ? `${person} · ${role}` : person}</span>
                  <span className="tabular-nums">{sent}</span>
                </p>
              </div>
            ) : null}
            <div className="flex min-w-0 flex-col gap-2.5">
              <div className="flex h-6 items-center gap-2">
                <IconTile icon={BrainCircuit} size={24} />
                <span className="type-body-medium text-foreground">{agentName}</span>
                {group.durationMs ? (
                  <span className="type-caption text-muted-foreground">
                    Answered in {formatDuration(group.durationMs)}
                  </span>
                ) : null}
              </div>
              <RunTrace
                steps={shownSteps}
                running={false}
                role={role}
                summary="count"
                thoughtMs={thoughtMs(group, responseNode)}
                linked={
                  linkedStep
                    ? {
                        target: linkedTarget(linkedStep, shownSteps),
                        label: (
                          <span className="inline-flex h-5 items-center gap-1 rounded-[5px] bg-lake ps-[5px] pe-[7px] type-caption-medium text-[var(--text-inverse)]">
                            <Link className="size-[11px]" />
                            Step {group.nodes.indexOf(linkedStep) + 1} · {linkedStep.label}
                          </span>
                        ),
                      }
                    : undefined
                }
              />
              <TurnContent
                turn={group.transcript}
                selectedContentId={selected ? selection?.contentId : null}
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
              <AnswerSources
                steps={runSteps}
                citations={group.transcript.content.flatMap((item) =>
                  item.type === "citation" ? [item.block] : [],
                )}
                evidence={group.transcript.evidence}
              />
              {group.assistant.steps.map((step, index) =>
                step.kind === "memory" && step.action === "saved" && step.status === "done" && typeof step.text === "string" && step.text.trim() ? (
                  <p key={index} className="inline-flex min-h-[26px] max-w-full items-center gap-1.5 self-start rounded-lg border border-divider bg-subtle px-2 type-caption text-muted-foreground">
                    <Bookmark aria-hidden="true" className="size-3 shrink-0 text-ink-secondary" />
                    <span className="shrink-0 type-caption-medium text-ink-secondary">Memory updated</span>
                    <span className="truncate">{step.text}</span>
                  </p>
                ) : null
              )}
              {group.transcript.suggestions?.length ? (
                <ul aria-label="Suggested follow-up questions" className="flex flex-wrap gap-2">
                  {group.transcript.suggestions.map((question) => (
                    <li key={question} className="inline-flex min-h-7 items-center gap-1.5 rounded-lg border border-border px-2.5 type-body text-ink-secondary">
                      <ArrowRight aria-hidden="true" className="size-3" />
                      {question}
                    </li>
                  ))}
                </ul>
              ) : null}
              <AnswerFooter
                answer={group.assistant.content}
                elapsedMs={group.durationMs || undefined}
                steps={group.nodes.length || undefined}
                tokens={group.assistant.total_tokens ?? undefined}
              />
            </div>
          </div>
        );
        return lastSelected ? <div key={group.id} className="min-h-[calc(100cqh-138px)]">{turn}</div> : turn;
      })}
    </div>
  );
}

/**
 * The run's steps with the statement each query tool ran. A stored turn keeps
 * the generated SQL in the trace step (already redacted), not in the replayed
 * tool call, so the cards and sources would otherwise not know what was read.
 */
function withRecordedStatements(group: TraceGroup): RailStep[] {
  const statements = new Map<string, string>();
  for (const step of group.assistant.steps) {
    if (step.kind !== "tool" || !step.tool_call_id) continue;
    const sql = stringValue(step.trace_detail?.generated_sql);
    if (sql) statements.set(step.tool_call_id, sql);
  }
  if (!statements.size) return group.transcript.steps;
  return group.transcript.steps.map((step) =>
    step.kind === "tool" && !step.preview?.trim() && statements.has(step.id)
      ? { ...step, preview: statements.get(step.id) }
      : step,
  );
}

/**
 * The run as the conversation beside the trace shows it (O2, O3): the trace
 * lists the skill load and the chart call, so the chat leaves the skill to it
 * and draws the chart in the answer; an attachment read shows one row per
 * file ("Read file · stores_q3.csv · 38 rows", "Read image").
 */
function conversationSteps(group: TraceGroup, steps: RailStep[]): RailStep[] {
  const drawn = group.transcript.content.some((item) => item.type === "chart" || item.type === "ui");
  const files = group.user?.attachments ?? [];
  return steps.flatMap((step) => {
    if (step.refusedTool && !step.preview) {
      const target = plannedTarget(group, step.refusedTool);
      return [target ? { ...step, preview: target } : step];
    }
    if (step.kind !== "tool") return [step];
    if (step.label === "load_skill") return [];
    if (step.label === "data_to_chart" && drawn) return [];
    if ((step.label === "read_attachments" || step.label === "read_attachment") && files.length) {
      const namedFile = files.find((file) => file.name === step.preview);
      const read = namedFile ? [namedFile] : step.label === "read_attachment" && step.preview ? [] : files;
      if (!read.length) return [step];
      return read.map((file, index) => ({
        ...step,
        id: index === 0 ? step.id : `${step.id}:${index}`,
        preview: typeof file.table_rows === "number" ? `${file.name} · ${count(file.table_rows, "row")}` : file.name,
        // One call read every file: its time stays on the first row, so the
        // group's total is the call's, and the other rows read "Done".
        ...(index > 0 ? { durationMs: 0 } : {}),
      }));
    }
    return [step];
  });
}

/**
 * What a refused call was for, from the call the model planned ("finance team ·
 * 1,284 rows", O3b). The guard records the tool, never its arguments, so the
 * card reads the planned call's plain values.
 */
function plannedTarget(group: TraceGroup, tool: string): string | undefined {
  for (const node of group.nodes) {
    const calls = node.step?.kind === "provider" ? node.step.tool_calls : undefined;
    const call = (Array.isArray(calls) ? calls : []).find((item) => item?.name === tool);
    if (!call?.arguments || typeof call.arguments !== "object") continue;
    const values = Object.values(call.arguments as Record<string, unknown>).filter(
      (value): value is string | number => typeof value === "string" || typeof value === "number",
    );
    if (values.length) return values.map(String).join(" · ");
  }
  return undefined;
}

/** How long the turn's model calls spent planning, as the trace measured them. */
function thoughtMs(group: TraceGroup, response?: TraceNode): number | undefined {
  const planning = group.nodes.filter(
    (node) => (node.detailKind === "provider" || node.detailKind === "reasoning") && node !== response && node.depth === 0,
  );
  if (!planning.length || planning.some((node) => node.durationMs == null)) return undefined;
  return planning.reduce((sum, node) => sum + (node.durationMs ?? 0), 0);
}

/**
 * The part of the LakeStudio run a trace step belongs to: a model call is the
 * thought, a tool call is its card. A step with no card of its own (a guard, a
 * review) outlines the thought, where the run's reasoning sits.
 */
function linkedTarget(node: TraceNode, steps: RailStep[]): string {
  if (node.step?.kind === "guard") {
    const prefix = `guard-${node.step.rule_id}`;
    const refused = steps.find((step) => step.label === "guard" && step.id.startsWith(prefix));
    if (refused) return refused.id;
  }
  if (node.toolCallId && steps.some((step) => step.id === node.toolCallId)) return node.toolCallId;
  return "thought";
}

const PROCESS_KINDS = new Set<DetailKind>([
  "provider",
  "reasoning",
  "skill",
  "attachments",
  "semantic",
  "sql",
  "toolcall",
  "tool",
  "guard",
  "review",
]);

/** A file sent with a question, as LakeStudio shows it after sending. */
function SentFile({ file }: { file: { name: string; size_bytes: number; media_type: string; table_rows?: number } }) {
  const image = file.media_type.startsWith("image/");
  const table = typeof file.table_rows === "number" || /csv|spreadsheet|excel|tab-separated/.test(file.media_type);
  const Icon = image ? FileImage : table ? FileSpreadsheet : File;
  if (image)
    // The audit view shows attachment metadata without fetching file content.
    return (
      <span
        data-slot="sent-image"
        aria-label={`Image attachment: ${file.name}`}
        title={`${file.name} · ${formatBytes(file.size_bytes)}`}
        className="relative block h-[88px] w-[140px] shrink-0 overflow-hidden rounded-[9px] border border-border bg-tile-lake-bg"
      >
        <span className="absolute inset-x-0 top-0 grid h-[66px] place-items-center text-tile-lake">
          <FileImage aria-hidden="true" className="size-6" />
        </span>
        <span className="absolute inset-x-0 bottom-0 flex h-[22px] items-center gap-1 bg-surface/90 px-1.5">
          <FileImage aria-hidden="true" className="size-[11px] shrink-0 text-ink-secondary" />
          <span className="min-w-0 truncate type-caption text-ink-secondary">{file.name}</span>
        </span>
      </span>
    );
  const meta = [
    formatBytes(file.size_bytes),
    typeof file.table_rows === "number" ? `read as a table · ${count(file.table_rows, "row")}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <span className="flex h-11 max-w-[220px] min-w-0 items-center gap-2 rounded-[9px] border border-border bg-surface ps-1.5 pe-2.5">
      <span
        className={cn(
          "grid size-[30px] shrink-0 place-items-center rounded-[7px]",
          table ? "bg-tile-green-bg text-tile-green" : "bg-tile-slate-bg text-tile-slate",
        )}
      >
        <Icon className="size-[15px]" />
      </span>
      <span className="min-w-0">
        <span className="block truncate type-body-medium text-foreground">{file.name}</span>
        <span className="block truncate type-caption text-muted-foreground">{meta}</span>
      </span>
    </span>
  );
}

function ThreadDetailsPane({
  trace,
  groups,
  selection,
  openTurns,
  matches,
  refs,
  allOpen,
  onToggleAll,
  onToggleTurn,
  onSelect,
}: {
  trace: ThreadTrace;
  groups: TraceGroup[];
  selection: Selection | null;
  openTurns: Set<string>;
  /** Steps that match the search in trace, or null when not searching. */
  matches: Set<string> | null;
  refs: React.RefObject<Map<string, HTMLButtonElement>>;
  allOpen: boolean;
  onToggleAll: () => void;
  onToggleTurn: (turnId: string) => void;
  onSelect: (selection: Selection) => void;
}) {
  const traceCount = groups.reduce((sum, group) => sum + group.nodes.length, 0);
  const totalDuration = groups.reduce((sum, group) => sum + (group.durationMs ?? 0), 0);
  // While searching, turns with a match come first (frame O4).
  const ordered = matches
    ? [...groups].sort(
        (a, b) =>
          Number(b.nodes.some((node) => matches.has(node.id))) -
          Number(a.nodes.some((node) => matches.has(node.id))),
      )
    : groups;
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <PaneHead title="Thread details">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={allOpen ? "Collapse all turns" : "Expand all turns"}
          title={allOpen ? "Collapse all turns" : "Expand all turns"}
          onClick={onToggleAll}
        >
          <ChevronsUpDown />
        </Button>
      </PaneHead>
      <ScrollArea className={PANE_SCROLL}>
        <dl className="grid h-[52px] grid-cols-4 border-b border-border">
          {[
            ["Thread ID", shortThreadId(trace.thread_id), true],
            ["Timestamp", clockTime(trace.created_at), false],
            ["Total traces", traceCount.toLocaleString(), false],
            ["Duration", totalDuration > 0 ? formatDuration(totalDuration) : "Not recorded", false],
          ].map(([label, value, mono]) => (
            <div key={label as string} className="flex min-w-0 flex-col justify-center gap-0.5 px-3.5">
              <dt className="type-caption text-muted-foreground">{label}</dt>
              <dd className={cn("truncate tabular-nums text-foreground", mono ? "type-mono" : "type-body")}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
        {ordered.map((group) => {
          const open = openTurns.has(group.id);
          const hits = matches ? group.nodes.filter((node) => matches.has(node.id)).length : 0;
          const meta = matches
            ? hits
              ? count(hits, "match", "matches")
              : "No matches"
            : [
                count(group.nodes.length, "trace"),
                group.durationMs ? formatDuration(group.durationMs) : null,
                group.errors ? count(group.errors, "error") : null,
                group.refused ? "refused" : null,
              ]
                .filter(Boolean)
                .join(" · ");
          return (
            <div key={group.id}>
              <button
                type="button"
                aria-expanded={open}
                onClick={() => onToggleTurn(group.id)}
                className="flex h-[34px] w-full items-center gap-2 border-b border-divider bg-subtle px-3.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {open ? (
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                )}
                <span className="shrink-0 type-caption-medium text-ink-secondary">
                  Turn {group.index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate type-body text-foreground">
                  {group.question || "No question recorded"}
                </span>
                <span className="shrink-0 type-caption tabular-nums text-muted-foreground">{meta}</span>
              </button>
              {open ? (
                <>
                  <div className="flex h-[26px] items-center gap-2.5 border-b border-divider px-3 type-caption text-muted-foreground">
                    <span className="flex-1">Step</span>
                    <span className="w-[46px] text-right">Time</span>
                    <span className="w-16">Timeline</span>
                  </div>
                  {group.nodes.map((node) => (
                    <TimelineRow
                      key={node.id}
                      node={node}
                      turnDuration={group.durationMs}
                      selected={selection?.nodeId === node.id}
                      match={Boolean(matches?.has(node.id))}
                      dim={Boolean(matches) && !matches?.has(node.id)}
                      ref={(element) => {
                        if (element) refs.current.set(node.id, element);
                        else refs.current.delete(node.id);
                      }}
                      onClick={() => onSelect({ turnId: group.id, nodeId: node.id })}
                    />
                  ))}
                </>
              ) : null}
            </div>
          );
        })}
      </ScrollArea>
    </section>
  );
}

/** Frame O2 timeline row: 42 high, an icon tile, label and detail, time and a 64 px waterfall. */
function TimelineRow({
  node,
  turnDuration,
  selected,
  match,
  dim,
  ref,
  onClick,
}: {
  node: TraceNode;
  turnDuration?: number;
  selected: boolean;
  match: boolean;
  dim: boolean;
  ref: (element: HTMLButtonElement | null) => void;
  onClick: () => void;
}) {
  const Icon = node.icon;
  const left =
    turnDuration && node.startedOffsetMs != null
      ? Math.min(100, (node.startedOffsetMs / turnDuration) * 100)
      : 0;
  const width =
    turnDuration && node.durationMs != null
      ? Math.max(4.7, Math.min(100 - left, (node.durationMs / turnDuration) * 100))
      : 0;
  const danger = node.tone === "danger";
  const warning = node.tone === "warning";
  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      data-match={match || undefined}
      className={cn(
        "relative flex h-[42px] w-full items-center gap-2.5 pe-3 text-left outline-none transition-colors",
        "hover:bg-subtle focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        match && !selected && "bg-lake-subtle hover:bg-lake-subtle",
        // Selected (O2, O3): the selected tint and a 2 px lake bar at the edge.
        selected && "bg-selected hover:bg-selected before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-lake",
      )}
      style={{ paddingInlineStart: 12 + node.depth * 18 }}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        {node.depth ? <span aria-hidden className="h-[34px] w-px shrink-0 bg-input" /> : null}
        <span
          className={cn(
            "grid size-6 shrink-0 place-items-center rounded-md border",
            danger
              ? "border-status-danger bg-status-danger-bg text-status-danger"
              : warning
                ? "border-status-warning bg-status-warning-bg text-status-warning"
                : cn("border-border bg-surface", dim ? "text-disabled" : "text-ink-secondary"),
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate",
              selected ? "type-body-medium" : "type-body",
              dim ? "text-disabled" : danger ? "text-status-danger" : warning ? "text-status-warning" : "text-foreground",
            )}
          >
            {node.label}
          </span>
          {node.description ? (
            <span className={cn("block truncate type-caption", dim ? "text-disabled" : "text-muted-foreground")}>
              {node.description}
            </span>
          ) : null}
        </span>
      </span>
      <span
        className={cn(
          "w-[46px] shrink-0 text-right type-caption tabular-nums",
          dim ? "text-disabled" : "text-ink-secondary",
        )}
      >
        {node.durationMs != null ? formatDuration(node.durationMs) : null}
      </span>
      <span aria-hidden className="relative h-1.5 w-16 shrink-0 overflow-hidden rounded-[3px] bg-muted">
        {width > 0 ? (
          <span
            className={cn(
              "absolute top-0 h-full rounded-[3px]",
              danger
                ? "bg-status-danger"
                : warning
                  ? "bg-status-warning"
                  : dim
                    ? "bg-input"
                    : selected
                      ? "bg-lake"
                      : "bg-muted-foreground",
            )}
            style={{ left: `${left}%`, width: `${width}%` }}
          />
        ) : null}
      </span>
    </button>
  );
}

function StepDetailPane({
  trace,
  group,
  node,
  onSelect,
}: {
  trace: ThreadTrace;
  group?: TraceGroup;
  node?: TraceNode;
  onSelect: (selection: Selection) => void;
}) {
  const [raw, setRaw] = useState(false);
  if (!group || !node) {
    return (
      <section className="flex min-h-0 flex-1 flex-col">
        <PaneHead title="Trace detail" />
        <p className="p-3.5 type-body text-muted-foreground">Select a trace step.</p>
      </section>
    );
  }
  const position = group.nodes.indexOf(node) + 1;
  const at = node.startedOffsetMs != null && group.user
    ? clockTime(group.user.created_at, node.startedOffsetMs, true)
    : null;
  const meta = [
    `Turn ${group.index + 1}`,
    `step ${position} of ${group.nodes.length}`,
    node.durationMs != null ? formatDuration(node.durationMs) : null,
    at,
  ]
    .filter(Boolean)
    .join(" · ");
  const Icon = node.icon;
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <PaneHead title="Trace detail">
        <Button variant="ghost" size="sm" aria-pressed={raw} onClick={() => setRaw((value) => !value)}>
          <FileBraces />
          Raw JSON
        </Button>
      </PaneHead>
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 border-b border-divider px-3.5">
        <span
          className={cn(
            "grid size-7 shrink-0 place-items-center rounded-[7px]",
            node.tone === "danger"
              ? "bg-status-danger-bg text-status-danger"
              : node.tone === "warning"
                ? "bg-status-warning-bg text-status-warning"
                : "bg-lake-subtle text-lake",
          )}
        >
          <Icon className="size-[15px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="truncate type-body-medium text-foreground">{node.label}</h4>
          <p className="truncate type-caption tabular-nums text-muted-foreground">{meta}</p>
        </div>
        <NodeBadge node={node} />
      </div>
      <ScrollArea className={PANE_SCROLL}>
        {raw ? (
          <Panel title="Raw JSON" copy={JSON.stringify(node.step ?? {}, null, 2)}>
            <pre className="overflow-x-auto rounded-lg bg-subtle px-2.5 py-2 type-mono whitespace-pre-wrap text-ink-secondary">
              {JSON.stringify(node.step ?? { label: node.label }, null, 2)}
            </pre>
          </Panel>
        ) : (
          // Keyed by step, so each step opens its panels as the frame draws them.
          <StepPanels key={node.id} trace={trace} group={group} node={node} onSelect={onSelect} />
        )}
      </ScrollArea>
    </section>
  );
}

function NodeBadge({ node }: { node: TraceNode }) {
  if (node.tone === "warning") return <StatusBadge tone="warning">Refused</StatusBadge>;
  if (node.status === "failed") return <StatusBadge tone="danger">Failed</StatusBadge>;
  if (node.status === "running") return <StatusBadge tone="info">Running</StatusBadge>;
  return <StatusBadge tone="success">Completed</StatusBadge>;
}

function StepPanels({
  trace,
  group,
  node,
  onSelect,
}: {
  trace: ThreadTrace;
  group: TraceGroup;
  node: TraceNode;
  onSelect: (selection: Selection) => void;
}) {
  const compact = useContext(CompactContext);
  const step = node.step;
  const detail = toolTraceDetail(step);
  const runtime = group.assistant.steps.find(
    (item): item is Extract<TraceStep, { kind: "runtime_decision" }> =>
      item.kind === "runtime_decision",
  );
  const role = group.user?.active_role;
  const events = rawEvents(group, node);
  const rawPanel = (
    <Panel
      title="Raw events"
      count={events.length}
      defaultOpen={false}
      right={compact ? "Copy JSON" : undefined}
      action={
        compact ? undefined : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void navigator.clipboard?.writeText(JSON.stringify(events, null, 2))}
          >
            <Copy />
            Copy JSON
          </Button>
        )
      }
    >
      <pre className="max-h-80 overflow-auto rounded-lg bg-subtle px-2.5 py-2 type-mono whitespace-pre-wrap text-ink-secondary">
        {JSON.stringify(events, null, 2)}
      </pre>
    </Panel>
  );
  const instructionTokens = runtime ? instructionTokenCount(runtime.prompt_telemetry) : 0;
  const files = group.user?.attachments ?? [];
  const usedIn = (name: string) => {
    const reader = group.nodes.findIndex(
      ({ step }) => {
        if (step?.kind === "attachments") return step.files.some((file) => file.name === name);
        if (step?.kind !== "tool" || step.status !== "done" || step.name !== "read_attachments") return false;
        return step.arguments?.files?.split(",").some((file) => file.trim() === name);
      },
    );
    return reader >= 0 ? `Used in step ${reader + 1}` : undefined;
  };
  const input = (
    <Panel
      title="Input"
      right={files.length ? `User question · ${count(files.length, "file")}` : "User question"}
      copy={group.question}
    >
      {compact ? (
        <p className="text-[14px] leading-5 whitespace-pre-wrap text-foreground">{group.question || "Not recorded"}</p>
      ) : (
        <Box>
          <p className="type-body whitespace-pre-wrap text-foreground">{group.question || "Not recorded"}</p>
        </Box>
      )}
      {files.map((file) => (
        <AttachmentItem key={file.name} file={file} threadId={trace.thread_id} usedIn={usedIn(file.name)} />
      ))}
    </Panel>
  );
  const instructions = (
    <Panel
      title="System instructions"
      right={instructionTokens ? `${instructionTokens.toLocaleString()} tokens` : undefined}
      copy={group.assistant.instructions ?? undefined}
      defaultOpen={Boolean(group.assistant.instructions)}
    >
      {group.assistant.instructions ? (
        <MonoLines lines={group.assistant.instructions.split("\n")} />
      ) : (
        <EmptyDetail>Not recorded for this turn.</EmptyDetail>
      )}
    </Panel>
  );
  const usage = (usageOf: { prompt_tokens?: number | null; completion_tokens?: number | null; total_tokens?: number | null } | undefined) => {
    const total = usageOf?.total_tokens;
    const parts = [
      usageOf?.prompt_tokens != null ? `${usageOf.prompt_tokens.toLocaleString()} in` : null,
      usageOf?.completion_tokens != null ? `${usageOf.completion_tokens.toLocaleString()} out` : null,
      total != null && !compact ? `${total.toLocaleString()} tokens` : null,
    ].filter(Boolean);
    return (
      <Panel title="Usage" defaultOpen={false} right={parts.length ? parts.join(" · ") : "Not recorded"}>
        <KeyValues
          pairs={[
            ["Prompt", usageOf?.prompt_tokens != null ? usageOf.prompt_tokens.toLocaleString() : "—"],
            ["Completion", usageOf?.completion_tokens != null ? usageOf.completion_tokens.toLocaleString() : "—"],
            ["Total", total != null ? total.toLocaleString() : "—"],
          ]}
        />
      </Panel>
    );
  };

  if (node.detailKind === "turn")
    return (
      <>
        {input}
        {instructions}
        {usage(group.assistant)}
        {rawPanel}
      </>
    );

  if (node.detailKind === "provider" && step?.kind === "provider") {
    const picked = step.tool_calls ?? [];
    let plan = picked.map(toolCallLine);
    if (picked.length === 2 && picked[0].name === "read_attachments" && picked[1].name === "query_semantic_view") {
      const names = picked[0].arguments.files?.split(",").map((name) => name.trim()).filter(Boolean);
      const { metric, by, filter } = picked[1].arguments;
      if (names?.length && metric && by)
        plan = [
          `plan: read ${count(names.length, "file")}, then ${picked[1].name}`,
          `metric: ${metric}  by: ${by}`,
          ...(filter ? [`filter: ${filter}`] : []),
        ];
    }
    return (
      <>
        {input}
        {instructions}
        <Panel title="Model call" defaultOpen={false} right={step.model ?? group.assistant.model_name ?? undefined} rightMono={!compact}>
          <KeyValues
            pairs={[
              ["Purpose", step.purpose === "planning" ? "Planning" : "Response"],
              ["Model", step.model ?? group.assistant.model_name ?? "Not recorded", { mono: true }],
              ["Tools picked", picked.length ? picked.map((call) => call.name).join(", ") : "None", { mono: true }],
            ]}
          />
          {step.error ? <ErrorBox error={step.error} /> : null}
        </Panel>
        {/* P11b leaves narration to the Chat segment, where the agent said it. */}
        {compact ? null : (
          <Panel
            title="Recorded narration"
            defaultOpen={false}
            right={node.narration?.length ? count(node.narration.length, "line") : "None"}
          >
            {node.narration?.length ? (
              node.narration.map((line, index) => (
                <p key={index} className="type-body text-foreground">{line}</p>
              ))
            ) : (
              <EmptyDetail>The agent said nothing before acting.</EmptyDetail>
            )}
          </Panel>
        )}
        <Panel
          title="Output"
          copy={plan.join("\n")}
          defaultOpen={!compact}
          right={compact && picked.length ? count(plan.length, "line") : undefined}
        >
          {picked.length ? (
            <MonoLines lines={plan} />
          ) : (
            <EmptyDetail>No tool was picked.</EmptyDetail>
          )}
        </Panel>
        {usage(step.usage)}
        {rawPanel}
      </>
    );
  }

  if (node.detailKind === "response") {
    const usageOf = step?.kind === "provider" ? (step.usage ?? group.assistant) : group.assistant;
    return (
      <>
        <Panel title="Output" copy={group.assistant.content}>
          <div className="type-body text-foreground [&_p]:type-body">
            <TurnContent turn={group.transcript} />
          </div>
        </Panel>
        <Panel title="Model call" defaultOpen={false} right={(step?.kind === "provider" ? step.model : undefined) ?? group.assistant.model_name ?? undefined} rightMono>
          <KeyValues pairs={[["Purpose", "Response"], ["Model", group.assistant.model_name ?? "Not recorded", { mono: true }]]} />
        </Panel>
        {usage(usageOf)}
        {rawPanel}
      </>
    );
  }

  if (node.detailKind === "guard" && step?.kind === "guard") {
    const blocked = step.action === "blocked";
    const planned = group.assistant.steps
      .flatMap((item) => (item.kind === "provider" ? (item.tool_calls ?? []) : []))
      .find((call) => call.name === step.tool_name);
    return (
      <>
        <Panel title="Guard decision" copy={JSON.stringify(step, null, 2)}>
          <KeyValues
            pairs={[
              ["Action", sentence(blocked ? "refused" : step.action), { badge: blocked ? "warning" : "neutral" }],
              ["Rule", step.rule_id, { mono: true }],
              ["Where", `${step.stage === "before_tool" || step.tool_name ? "Before tool call" : sentence(step.stage)}${step.tool_name ? ` · ${step.tool_name}` : ""}`],
              ...(role ? [["Role", role, { mono: true }] as Pair] : []),
            ]}
          />
        </Panel>
        <Panel title="Message">
          <Box>
            <p className="type-body text-foreground">{step.message}</p>
          </Box>
        </Panel>
        {step.tool_name ? (
          <Panel title="Tool call">
            <KeyValues
              pairs={[
                ["Tool", step.tool_name, { mono: true }],
                ...(planned ? [["Arguments", argumentText(planned.arguments)] as Pair] : []),
                ["Result", blocked ? "Not run" : "Ran", { badge: blocked ? "neutral" : "success" }],
              ]}
            />
          </Panel>
        ) : null}
        <Panel title="Output" copy={group.assistant.content}>
          <p className="type-body text-ink-secondary">{group.assistant.content}</p>
        </Panel>
        {usage(responseUsage(group) ?? group.assistant)}
        {rawPanel}
      </>
    );
  }

  if ((node.detailKind === "sql" || node.detailKind === "toolcall") && step?.kind === "tool") {
    const sql = stringValue(detail?.generated_sql);
    const error = step.error || stringValue(detail?.error);
    const warnings = stringArray(detail?.validation_warnings);
    const retry = error ? retryOf(group, node) : undefined;
    const metric = retry?.step?.kind === "tool" ? stringValue(retry.step.arguments?.metric) : "";
    const retryRows = toolTraceDetail(retry?.step)?.row_count;
    const recovery = metric && typeof retryRows === "number"
      ? ` with ${metric}: ${count(retryRows, "row")}`
      : retry?.description ? `: ${retry.description}` : "";
    const errorColumn = /column '([^']+)'/i.exec(error)?.[1];
    return (
      <>
        {error ? (
          <Panel title="Error" copy={error}>
            <ErrorBox error={error} note={step.detail} />
          </Panel>
        ) : null}
        {sql ? (
          <Panel title="Generated SQL" copy={sql}>
            <CodeBlock lines={sql.split("\n")} highlight={errorColumn} />
          </Panel>
        ) : null}
        <Panel title="Tool call">
          <KeyValues
            pairs={[
              ["Tool", step.name, { mono: true }],
              ...(Object.keys(step.arguments ?? {}).length
                ? [["Arguments", argumentText(step.arguments)] as Pair]
                : []),
              ["Runs as", role ? `${trace.user_name} · ${role}` : trace.user_name],
              ["Result", step.status === "failed" ? "Error" : "Success", { badge: step.status === "failed" ? "danger" : "success" }],
            ]}
          />
        </Panel>
        {retry ? (
          <Panel title="Recovery">
            <div className="flex min-h-7 items-center gap-2">
              <RefreshCw className="size-3.5 shrink-0 text-status-success" />
              <p className="min-w-0 flex-1 type-body text-foreground">
                Retried once{recovery}
                {retry.durationMs != null ? ` in ${formatDuration(retry.durationMs)}` : ""}.
              </p>
              <Button variant="ghost" size="sm" onClick={() => onSelect({ turnId: group.id, nodeId: retry.id })}>
                <ChevronDown />
                Open retry
              </Button>
            </div>
          </Panel>
        ) : null}
        <Panel title="Validation warnings" defaultOpen={warnings.length > 0} right={warnings.length ? String(warnings.length) : "None"}>
          {warnings.length ? (
            <ul className="list-disc space-y-1 ps-4 type-body">
              {warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : (
            <EmptyDetail>No validation warnings.</EmptyDetail>
          )}
        </Panel>
        {rawPanel}
      </>
    );
  }

  if (node.detailKind === "semantic") {
    const model = objectValue(detail?.semantic_model);
    const datasets = arrayOfObjects(detail?.datasets);
    const metrics = stringArray(detail?.metrics);
    const score = numberValue(detail?.confidence);
    const total = runtime?.prompt_telemetry?.total_prompt_tokens;
    const active = group.assistant.steps.find(
      (item): item is Extract<TraceStep, { kind: "active_state" }> => item.kind === "active_state",
    );
    const kept = active ? activeEntries(active.state).length : 0;
    return (
      <>
        <Panel title="Semantic View" copy={stringValue(model?.name)}>
          <KeyValues
            pairs={[
              ["Name", stringValue(model?.name) || "Not recorded", { mono: true, lake: true }],
              ["View ID", stringValue(model?.id) || "—", { mono: true }],
              ["Metrics", metrics.length ? metrics.join(", ") : "—"],
              ...(score != null ? [["Planner score", String(score)] as Pair] : []),
            ]}
          />
          {score != null ? (
            <p className="type-caption text-muted-foreground">
              A legacy planner score is not a probability that the answer or SQL is correct.
            </p>
          ) : null}
        </Panel>
        <Panel title="Tables" count={datasets.length}>
          {datasets.length ? (
            <MonoLines lines={datasets.map((dataset) => stringValue(dataset.source) || stringValue(dataset.name))} />
          ) : (
            <EmptyDetail>No tables were recorded.</EmptyDetail>
          )}
        </Panel>
        {total ? (
          <Panel title="Context management">
            <KeyValues pairs={[["Prompt budget", `${total.toLocaleString()} tokens`]]} />
          </Panel>
        ) : null}
        <Panel title="Conversation state" defaultOpen={false} right={active ? `${count(kept, "constraint")} kept` : "None"}>
          {active ? <ActiveState state={active.state} /> : <EmptyDetail>No active constraints were retained.</EmptyDetail>}
        </Panel>
        {rawPanel}
      </>
    );
  }

  if (node.detailKind === "runtime" && step?.kind === "runtime_decision") {
    const states = group.assistant.steps
      .filter((item): item is Extract<TraceStep, { kind: "state" }> => item.kind === "state")
      .map((item) => item.state);
    return (
      <>
        <Panel title="Routing decision">
          <KeyValues
            pairs={[
              ["Intent", step.intent, { mono: true }],
              ["Strategy", sentence(step.harness_mode)],
              ["Semantic Views", String((step.semantic_view_ids ?? step.semantic_model_ids).length)],
            ]}
          />
        </Panel>
        <BadgePanel title="Selected tools" values={step.selected_tools} empty="No tools exposed." />
        <BadgePanel title="Selected skills" values={step.selected_skills} empty="No task procedure selected." />
        <Panel title="State machine" defaultOpen={false} right={states.length ? count(states.length, "state") : "None"}>
          {states.length ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {states.map((state, index) => (
                <span key={`${state}-${index}`} className="contents">
                  {index > 0 ? <span className="type-caption text-muted-foreground">→</span> : null}
                  <Badge variant="outline" className="font-mono text-xs">{state}</Badge>
                </span>
              ))}
            </div>
          ) : (
            <EmptyDetail>State transitions were not recorded.</EmptyDetail>
          )}
        </Panel>
        <Panel title="Prompt budget" defaultOpen={false}>
          {Object.keys(step.prompt_telemetry).length ? (
            <KeyValues
              pairs={Object.entries(step.prompt_telemetry).map(([category, tokens]) => [
                humanizeTraceLabel(category),
                `${tokens.toLocaleString()} tokens`,
              ])}
            />
          ) : (
            <EmptyDetail>Prompt categories were not recorded.</EmptyDetail>
          )}
        </Panel>
        {rawPanel}
      </>
    );
  }

  if (node.detailKind === "attachments" && step?.kind === "attachments")
    return (
      <>
        <Panel title="Files" count={step.files.length}>
          {step.files.map((file) => (
            <AttachmentItem key={file.name} file={file} threadId={trace.thread_id} />
          ))}
        </Panel>
        {rawPanel}
      </>
    );

  if (node.detailKind === "active-state" && step?.kind === "active_state")
    return (
      <>
        <Panel title="Conversation state">
          <ActiveState state={step.state} />
        </Panel>
        {rawPanel}
      </>
    );

  if (step?.kind === "tool")
    return (
      <>
        <Panel title="Tool call">
          <KeyValues
            pairs={[
              ["Tool", step.name, { mono: true }],
              ...(Object.keys(step.arguments ?? {}).length
                ? [["Arguments", argumentText(step.arguments)] as Pair]
                : []),
              ...(step.evidence_id ? [["Verified evidence", step.evidence_id, { mono: true }] as Pair] : []),
              ["Result", step.status === "failed" ? "Error" : step.status === "running" ? "Running" : "Success", {
                badge: step.status === "failed" ? "danger" : step.status === "running" ? "info" : "success",
              }],
            ]}
          />
        </Panel>
        {step.error ? (
          <Panel title="Error" copy={step.error}>
            <ErrorBox error={step.error} />
          </Panel>
        ) : null}
        {step.preview || step.detail ? (
          <Panel title="Result" copy={step.detail || step.preview}>
            <MonoLines lines={(step.detail || step.preview).split("\n")} />
          </Panel>
        ) : null}
        {step.progress?.length ? (
          <Panel title="Lifecycle" defaultOpen={false} right={count(step.progress.length, "stage")}>
            <KeyValues
              pairs={step.progress.map((progress) => [
                progress.stage,
                `${progress.text}${progress.duration_ms != null ? ` · ${formatDuration(progress.duration_ms)}` : ""}`,
              ])}
            />
          </Panel>
        ) : null}
        {rawPanel}
      </>
    );

  return (
    <>
      {step?.kind === "reasoning" ? (
        <Panel title="Recorded narration">
          <p className="type-body whitespace-pre-wrap text-foreground">{step.text}</p>
        </Panel>
      ) : null}
      {step?.kind === "context" ? (
        <Panel title="Context management">
          <KeyValues
            pairs={[
              ["Dropped turns", String(step.dropped_turns ?? 0)],
              ["Cleared tool results", String(step.cleared_tool_results ?? 0)],
            ]}
          />
        </Panel>
      ) : null}
      {rawPanel}
    </>
  );
}

type Pair = [string, string, { mono?: boolean; lake?: boolean; badge?: "success" | "warning" | "danger" | "neutral" | "info" }?];

/** Frame O2 key and value rows: a 104 px Body muted key, the value beside it. */
function KeyValues({ pairs }: { pairs: Pair[] }) {
  return (
    <dl className="flex flex-col">
      {pairs.map(([key, value, options]) => (
        <div key={key} className="flex min-h-6 items-center gap-3">
          <dt className="w-[104px] shrink-0 type-body text-muted-foreground">{key}</dt>
          <dd className="min-w-0 flex-1">
            {options?.badge ? (
              <StatusBadge tone={options.badge}>{value}</StatusBadge>
            ) : (
              <span
                className={cn(
                  "block truncate",
                  options?.mono ? "type-mono" : "type-body",
                  options?.lake ? "text-lake" : "text-foreground",
                )}
                title={value}
              >
                {value}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Frame O2 detail panel: a 30 px header with its chevron, title, figure and tools. */
function Panel({
  title,
  count: itemCount,
  right,
  rightMono = false,
  copy,
  action,
  defaultOpen = true,
  children,
}: {
  title: string;
  count?: number;
  right?: string;
  rightMono?: boolean;
  copy?: string;
  action?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const compact = useContext(CompactContext);
  if (compact) {
    // P11b section: 44 high with a bottom hairline, a 14 px chevron, gap 6,
    // Body/Medium title and a caption on the right; content follows at gap 12.
    const meta = [itemCount != null ? itemCount.toLocaleString() : null, right].filter(Boolean).join(" · ");
    return (
      <>
        <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-divider">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {open ? (
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="flex-1 truncate text-[14px] leading-5 font-medium text-foreground">{title}</span>
            {meta ? <span className="min-w-0 truncate text-[12px] leading-4 tabular-nums text-muted-foreground">{meta}</span> : null}
          </button>
          {action}
        </div>
        {open ? children : null}
      </>
    );
  }
  return (
    <section className={cn("flex flex-col gap-1.5 border-b border-divider px-3.5", open && "pb-2.5")}>
      <div className="flex h-[30px] items-center gap-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {open ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
          )}
          <span className="shrink-0 type-caption-medium text-ink-secondary">{title}</span>
          {itemCount != null ? <CountPill value={itemCount} /> : null}
          <span className="flex-1" />
          {right ? (
            <span
              className={cn(
                "min-w-0 truncate tabular-nums text-muted-foreground",
                rightMono ? "type-mono" : "type-caption",
              )}
            >
              {right}
            </span>
          ) : null}
        </button>
        {copy ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Copy ${title}`}
            onClick={() => void navigator.clipboard?.writeText(copy)}
          >
            <Copy />
          </Button>
        ) : null}
        {action}
      </div>
      {open ? children : null}
    </section>
  );
}

function Box({ children, className }: { children: React.ReactNode; className?: string }) {
  const compact = useContext(CompactContext);
  return (
    <div className={cn("flex flex-col gap-0.5 rounded-lg bg-subtle px-2.5 py-2", compact && "rounded-[10px] p-2.5", className)}>
      {children}
    </div>
  );
}

/** Monospace lines; a line holding "[redacted]" shows the redaction chip instead. */
function MonoLines({ lines }: { lines: string[] }) {
  // P11b: Geist Mono 12/18 in the primary colour; the redaction pill is 22 high.
  const compact = useContext(CompactContext);
  const mono = compact ? "font-mono text-[12px] leading-[18px] text-foreground" : "type-mono text-ink-secondary";
  return (
    <Box className="gap-0">
      {lines.map((line, index) => {
        const redacted = /^(.*?)\s*\[redacted\]\s*$/i.exec(line);
        return redacted ? (
          <span key={index} className="flex min-h-[18px] items-center gap-1.5">
            <span className={mono}>{redacted[1]}</span>
            <span
              className={cn(
                "inline-flex items-center rounded bg-muted text-muted-foreground",
                compact ? "h-[22px] gap-1 rounded-md px-2 text-[12px] leading-4 text-ink-secondary" : "h-4 gap-[3px] px-[5px] type-caption",
              )}
            >
              <Lock className={compact ? "size-3.5" : "size-2.5"} />
              redacted
            </span>
          </span>
        ) : (
          <span key={index} className={cn(mono, "break-words whitespace-pre-wrap")}>
            {line || " "}
          </span>
        );
      })}
    </Box>
  );
}

/** Generated SQL (frame O3): 18 px rows, keywords and strings in the code colours, the line naming the failing column marked. */
function CodeBlock({ lines, highlight }: { lines: string[]; highlight?: string }) {
  return (
    <div className="overflow-x-auto rounded-lg bg-subtle py-1.5">
      {lines.map((line, index) => {
        const marked = Boolean(highlight && new RegExp(`\\b${escapeRegExp(highlight)}\\b`).test(line));
        return (
          <div
            key={index}
            className={cn("flex h-[18px] items-center gap-3 px-2.5 type-mono whitespace-pre", marked && "bg-selected")}
          >
            <span className="w-4 shrink-0 text-right text-muted-foreground tabular-nums">{index + 1}</span>
            <span className="text-foreground">{sqlTokens(line)}</span>
          </div>
        );
      })}
    </div>
  );
}

const SQL_TOKEN = /('(?:[^']|'')*')|\b(SELECT|FROM|WHERE|AND|OR|NOT|IN|AS|ON|JOIN|LEFT|INNER|GROUP|ORDER|BY|LIMIT|HAVING|WITH|CASE|WHEN|THEN|ELSE|END|DISTINCT|UNION|ALL)\b/gi;

function sqlTokens(line: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of line.matchAll(SQL_TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push(line.slice(last, at));
    parts.push(
      <span key={at} className={match[1] ? "text-code-string" : "text-code-keyword"}>
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  parts.push(line.slice(last));
  return parts;
}

function ErrorBox({ error, note }: { error: string; note?: string }) {
  return (
    <Box className="gap-1 bg-status-danger-bg">
      <p className="type-body-medium break-words text-status-danger">{error}</p>
      {note && note !== error ? <p className="type-caption text-ink-secondary">{note}</p> : null}
    </Box>
  );
}

/** A file sent with the question: name, type and size, its stage path, the step that read it. */
function AttachmentItem({
  file,
  threadId,
  usedIn,
}: {
  file: NonNullable<ThreadTurn["attachments"]>[number];
  threadId: string;
  usedIn?: string;
}) {
  const image = file.media_type.startsWith("image/");
  const table = typeof file.table_rows === "number" || /csv|spreadsheet|excel|tab-separated/.test(file.media_type);
  const kind = file.name.includes(".") ? file.name.split(".").pop()!.toUpperCase() : "File";
  const compact = useContext(CompactContext);
  if (compact) {
    // P11b file card: padding 8 10, radius 10, 1 px border, gap 10, an 18 px lake icon.
    const FileIcon = image ? FileImage : table ? FileSpreadsheet : File;
    const meta = [
      kind,
      formatBytes(file.size_bytes),
      typeof file.table_rows === "number" ? `${count(file.table_rows, "row")}${usedIn ? " read" : ""}` : null,
      image && file.width_pixels && file.height_pixels ? `${file.width_pixels} × ${file.height_pixels}` : null,
      usedIn ? usedIn.replace(/^Used in s/, "s") : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <div className="flex items-center gap-2.5 rounded-[10px] border border-border px-2.5 py-2">
        <FileIcon className="size-[18px] shrink-0 text-lake" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[14px] leading-5 font-medium text-foreground">{file.name}</span>
          <span className="truncate text-[12px] leading-4 tabular-nums text-muted-foreground">{meta}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-2 rounded-lg border border-divider px-2.5 py-[5px]">
      <IconTile icon={image ? FileImage : table ? FileSpreadsheet : File} tone={image ? "lake" : table ? "green" : "slate"} size={24} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex h-[18px] items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">{file.name}</span>
          {usedIn ? <span className="shrink-0 type-caption text-lake">{usedIn}</span> : null}
        </div>
        <span className="truncate type-caption tabular-nums text-muted-foreground">
          {kind} · {formatBytes(file.size_bytes)}
          {typeof file.table_rows === "number" && ` · ${count(file.table_rows, "row")}${usedIn ? " read" : ""}`}
          {image && file.width_pixels && file.height_pixels ? ` · ${file.width_pixels} × ${file.height_pixels}` : ""}
          {image && usedIn && " · read as image"}
        </span>
        <span className="truncate type-mono text-ink-secondary">
          @chat_uploads/{shortThreadId(threadId)}/{file.name}
        </span>
      </div>
    </div>
  );
}

function ActiveState({ state }: { state: Record<string, unknown> }) {
  const entries = activeEntries(state);
  return entries.length ? (
    <KeyValues
      pairs={entries.map(([key, value]) => [
        humanizeTraceLabel(key),
        typeof value === "string" ? value : JSON.stringify(value),
      ])}
    />
  ) : (
    <EmptyDetail>No active constraints were retained.</EmptyDetail>
  );
}

function BadgePanel({ title, values, empty }: { title: string; values: string[]; empty: string }) {
  return (
    <Panel title={title} count={values.length} defaultOpen={values.length > 0}>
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

function EmptyDetail({ children }: { children: React.ReactNode }) {
  return <p className="type-body text-muted-foreground">{children}</p>;
}

/**
 * The pane's scroll body. Radix wraps content in a `display: table` box that
 * grows to its widest child, which pushed the conversation past the pane's
 * edge; a block wrapper lets text and blocks wrap to the pane instead.
 */
const PANE_SCROLL = "min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!";

// ── Trace model ───────────────────────────────────────────────────────────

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
    const transcript = replayThread(replayMessages)[0] ?? emptyTranscript(message);
    groups.push(buildGroup(message, latestUser, transcript, groups.length));
    latestUser = undefined;
  }
  return groups;
}

const SQL_TOOLS = new Set(["run_query", "query_execute", "query_mutate", "semantic_query", "query_semantic_view"]);

function buildGroup(
  assistant: ThreadTurn,
  user: ThreadTurn | undefined,
  transcript: TranscriptTurn,
  index: number,
): TraceGroup {
  const nodes: TraceNode[] = [];
  const turnId = assistant.message_id;
  const role = user?.active_role;
  const hasProvider = assistant.steps.some((step) => step.kind === "provider");
  const firstOffset = Math.min(
    ...assistant.steps.flatMap((step) =>
      "started_offset_ms" in step && typeof step.started_offset_ms === "number"
        ? [step.started_offset_ms]
        : [],
    ),
  );
  // The time before the first recorded step: loading the thread, the agent
  // and its context. Shown so a turn's steps account for its duration; it
  // opens the turn's own detail (question and instructions).
  nodes.push({
    id: `${turnId}:preparation`,
    turnId,
    label: "Preparation",
    description: "Loading the conversation, agent and context",
    status: "done",
    depth: 0,
    detailKind: "turn",
    icon: BoxIcon,
    ...(Number.isFinite(firstOffset) && firstOffset > 0
      ? { startedOffsetMs: 0, durationMs: firstOffset }
      : {}),
  });
  let lastModelCall: TraceNode | undefined;

  for (const [stepIndex, step] of assistant.steps.entries()) {
    // Scoped to the turn: a step id is only unique within the turn that recorded it.
    const baseId = `${turnId}:${stepId(step) ?? `step:${stepIndex}`}`;
    const timing = stepTiming(step);
    const base = { id: baseId, turnId, depth: 0, step, ...timing };
    if (step.kind === "runtime_decision") {
      const views = (step.semantic_view_ids ?? step.semantic_model_ids).length;
      nodes.push({
        ...base,
        label: "Runtime routing",
        description: `Intent: ${step.intent}${views ? " · semantic view first" : ""}`,
        status: "done",
        detailKind: "runtime",
        icon: Route,
      });
      continue;
    }
    if (step.kind === "narration") {
      if (lastModelCall) {
        lastModelCall.narration = [...(lastModelCall.narration ?? []), step.text];
        if (lastModelCall.detailKind === "provider")
          lastModelCall.description = planningDescription(lastModelCall);
      }
      continue;
    }
    if (step.kind === "memory" && step.action === "saved" && step.status === "done") {
      nodes.push({ ...base, label: "Memory updated", description: step.text, status: "done", detailKind: "memory", icon: Bookmark });
      continue;
    }
    if (step.kind === "guard") {
      const blocked = step.action === "blocked";
      nodes.push({
        ...base,
        id: `${baseId}:guard:${stepIndex}`,
        label: `Guard · ${step.rule_id}`,
        description: blocked
          ? `Refused${step.tool_name ? ` before ${step.tool_name} ran` : ""}`
          : `${sentence(step.action)}${step.tool_name ? ` · ${step.tool_name}` : ""}`,
        status: blocked ? "failed" : "done",
        tone: blocked ? "warning" : undefined,
        detailKind: "guard",
        icon: ShieldAlert,
        toolCallId: step.tool_call_id,
      });
      continue;
    }
    if (step.kind === "active_state") {
      nodes.push({ ...base, label: "Active conversation state", status: "done", detailKind: "active-state", icon: History });
      continue;
    }
    if (step.kind === "attachments") {
      nodes.push({
        ...base,
        label: "Attachments",
        description: step.files.map((file) => file.name).join(" · "),
        status: "done",
        detailKind: "attachments",
        icon: Paperclip,
      });
      continue;
    }
    if (step.kind === "provider") {
      const planning = step.purpose !== "response";
      const status = normalizeStatus(step.status);
      const node: TraceNode = {
        ...base,
        label: planning ? "LLM planning" : "LLM response generation",
        status,
        tone: status === "failed" ? "danger" : undefined,
        detailKind: planning ? "provider" : "response",
        icon: planning ? BrainCircuit : Sparkles,
      };
      node.description = planning ? planningDescription(node) : "Wrote the answer";
      nodes.push(node);
      lastModelCall = node;
      continue;
    }
    if (step.kind === "reasoning") {
      // A reasoning phase is shown unless a recorded model call already
      // covers its time, or it is an instant marker. Hiding every plan phase
      // whenever any model call was recorded dropped the planning call (often
      // most of the turn) when only the response call had a provider step.
      // Result review and skill loading are the loop's own work, never a model call's.
      if (!["observe", "skill"].includes(step.phase) && coveredByProvider(step, assistant.steps))
        continue;
      if (["act", "answer"].includes(step.phase) && (step.duration_ms ?? 0) < 1) continue;
      const review = step.phase === "observe";
      nodes.push({
        ...base,
        label: reasoningLabel(step.phase),
        description: step.text,
        status: normalizeStatus(step.status ?? "done"),
        detailKind: review ? "review" : step.phase === "skill" ? "skill" : "reasoning",
        icon: review ? CircleCheck : step.phase === "skill" ? BookOpen : BrainCircuit,
      });
      continue;
    }
    if (step.kind === "tool") {
      const status = normalizeStatus(step.status);
      const failed = status === "failed";
      const tone = failed ? ("danger" as const) : undefined;
      const detail = toolTraceDetail(step);
      const toolCall = (parentDepth: number, offset = timing): TraceNode => ({
        ...base,
        ...offset,
        id: `${baseId}:call`,
        depth: parentDepth + 1,
        label: `Tool call · ${step.name}`,
        description: failed ? step.detail || step.error : role ? `Read as ${role}` : undefined,
        status,
        tone,
        detailKind: "toolcall",
        icon: Terminal,
        toolCallId: step.tool_call_id,
      });
      if (step.name === "load_skill") {
        nodes.push({
          ...base,
          label: "Skill loading",
          description: step.arguments?.name ?? step.arguments?.skill ?? step.status_text,
          status,
          tone,
          detailKind: "skill",
          icon: BookOpen,
          toolCallId: step.tool_call_id,
        });
        continue;
      }
      if (step.name === "data_to_chart") {
        nodes.push({
          ...base,
          label: "Chart generation",
          description: step.status_text || step.arguments?.title,
          status,
          tone,
          detailKind: "chart",
          icon: ChartColumn,
          toolCallId: step.tool_call_id,
        });
        continue;
      }
      if (/attachment/.test(step.name)) {
        nodes.push({
          ...base,
          label: "Attachments",
          description: step.status_text || step.arguments?.files,
          status,
          tone,
          detailKind: "tool",
          icon: Paperclip,
          toolCallId: step.tool_call_id,
        });
        continue;
      }
      if (detail?.kind === "semantic_context") {
        const generation = numberValue(detail.generation_duration_ms);
        const execution = numberValue(detail.execution_duration_ms);
        const model = objectValue(detail.semantic_model);
        const by = step.arguments?.by;
        const metric = step.arguments?.metric;
        const hasSql = Boolean(stringValue(detail.generated_sql)) || failed;
        nodes.push({
          ...base,
          id: `${baseId}:semantic`,
          label: "Semantic context",
          description:
            [stringValue(model?.name), metric ? `${metric}${by ? ` by ${by}` : ""}` : ""]
              .filter(Boolean)
              .join(" · ") || undefined,
          status: hasSql ? "done" : status,
          detailKind: "semantic",
          icon: Layers,
          toolCallId: step.tool_call_id,
          durationMs: generation ?? (hasSql ? undefined : timing.durationMs),
        });
        if (hasSql) {
          const sqlTiming = {
            startedOffsetMs:
              timing.startedOffsetMs == null ? undefined : timing.startedOffsetMs + (generation ?? 0),
            durationMs: execution ?? undefined,
          };
          const sqlError = step.error || stringValue(detail.error);
          nodes.push({
            ...base,
            ...sqlTiming,
            id: `${baseId}:sql`,
            label: "SQL execution",
            description: failed ? sqlError || "Failed" : step.status_text || "Ran the generated query",
            status,
            tone,
            detailKind: "sql",
            icon: Database,
            toolCallId: step.tool_call_id,
          });
          const call = toolCall(0, sqlTiming);
          const statementMs = numberValue(detail.statement_duration_ms);
          const engineCode = numberValue(detail.engine_error_code);
          if (statementMs != null) call.durationMs = statementMs;
          if (failed && engineCode != null) call.description = `Error ${engineCode} from the engine`;
          nodes.push(call);
        } else nodes.push(toolCall(0));
        continue;
      }
      if (SQL_TOOLS.has(step.name)) {
        nodes.push({
          ...base,
          id: `${baseId}:sql`,
          label: "SQL execution",
          description: failed ? step.error || "Failed" : step.status_text || "Ran the generated query",
          status,
          tone,
          detailKind: "sql",
          icon: Database,
          toolCallId: step.tool_call_id,
        });
        // A successful retry is a single execution unless the trace recorded
        // a separate nested call. Its first attempt remains expandable.
        const retry = !failed && nodes.some((earlier) => earlier.detailKind === "sql" &&
          earlier.status === "failed" && earlier.step?.kind === "tool" && earlier.step.name === step.name);
        if (!retry) nodes.push(toolCall(0));
        continue;
      }
      nodes.push({
        ...base,
        label: `Tool call · ${step.name}`,
        description: (failed ? step.error : step.status_text || step.detail) || undefined,
        status,
        tone,
        detailKind: "tool",
        icon: Terminal,
        toolCallId: step.tool_call_id,
      });
      continue;
    }
    if (step.kind === "context") {
      nodes.push({ ...base, label: "Context management", status: "done", detailKind: "context", icon: History });
      continue;
    }
    if (step.kind === "answer" && !hasProvider) {
      nodes.push({
        ...base,
        label: "LLM response generation",
        description: "Wrote the answer",
        status: "done",
        detailKind: "response",
        icon: Sparkles,
      });
    }
  }

  if (!nodes.some((node) => node.detailKind === "response"))
    nodes.push({
      id: `${turnId}:response`,
      turnId,
      label: "LLM response generation",
      description: "Wrote the answer",
      status: "done",
      depth: 0,
      detailKind: "response",
      icon: Sparkles,
    });

  const durationMs =
    nodes.reduce(
      (highest, node) =>
        node.startedOffsetMs == null || node.durationMs == null
          ? highest
          : Math.max(highest, node.startedOffsetMs + node.durationMs),
      0,
    ) || undefined;
  const contentNode = new Map<string, string>();
  const response = [...nodes].reverse().find((node) => node.detailKind === "response");
  const fallback = response?.id ?? nodes[0].id;
  contentNode.set("answer", fallback);
  for (const step of assistant.steps) {
    if (step.kind === "text" && step.content_id) contentNode.set(step.content_id, fallback);
    if ((step.kind === "table" || step.kind === "chart" || step.kind === "citation") && step.content_id) {
      const producers = nodes.filter(
        (node) => node.toolCallId && "tool_call_id" in step && node.toolCallId === step.tool_call_id,
      );
      const producer =
        step.kind === "table"
          ? (producers.find((node) => node.detailKind === "sql") ?? producers[0])
          : (producers.find((node) => node.detailKind === "chart") ?? producers[0]);
      contentNode.set(step.content_id, producer?.id ?? fallback);
    }
  }
  return {
    id: turnId,
    index,
    question: user?.content ?? "",
    user,
    assistant,
    transcript,
    nodes,
    durationMs,
    contentNode,
    // A failed tool's call row repeats its SQL execution row; count each failed step once.
    errors: nodes.filter((node) => node.tone === "danger" && node.detailKind !== "toolcall").length,
    refused: nodes.some((node) => node.tone === "warning"),
  };
}

/** "claude-sonnet-5-5 · read files, then query": the model and what it said it would do, or picked. */
function planningDescription(node: TraceNode): string | undefined {
  const step = node.step?.kind === "provider" ? node.step : undefined;
  const said = node.narration?.[0]?.replace(/\.$/, "");
  const picked = step?.tool_calls?.map((call) => call.name).join(", then ");
  const what = said ? said.charAt(0).toLowerCase() + said.slice(1) : picked ? `picked ${picked}` : undefined;
  return [step?.model, what].filter(Boolean).join(" · ") || undefined;
}

/** The step that retried a failed one: the next step of the same tool that succeeded. */
function retryOf(group: TraceGroup, node: TraceNode): TraceNode | undefined {
  if (node.step?.kind !== "tool") return undefined;
  const name = node.step.name;
  const after = group.nodes.slice(group.nodes.indexOf(node) + 1);
  return after.find(
    (item) =>
      item.step?.kind === "tool" &&
      item.step.name === name &&
      item.step !== node.step &&
      item.status === "done" &&
      item.detailKind === node.detailKind,
  );
}

/** Search in trace (frame O4): steps whose label, detail or narration mention the words. */
function searchMatches(groups: TraceGroup[], query: string | null): TraceNode[] {
  const words = query?.trim().toLowerCase();
  if (!words) return [];
  return groups.flatMap((group) =>
    group.nodes.filter((node) =>
      [node.label, node.description, ...(node.narration ?? [])].join(" ")
        .toLowerCase()
        .includes(words),
    ),
  );
}

/** The streamed events that belong to a step, or the step itself when no journal was kept. */
function rawEvents(group: TraceGroup, node: TraceNode): unknown[] {
  const journal = group.assistant.steps.find(
    (item): item is Extract<TraceStep, { kind: "event_journal" }> => item.kind === "event_journal",
  );
  const keys = [node.step && stepId(node.step), node.toolCallId].filter(Boolean);
  const events = journal && keys.length
    ? journal.events.filter((event) =>
        keys.some((key) => JSON.stringify(event.data).includes(`"${key}"`)),
      )
    : [];
  return events.length ? events : node.step ? [node.step] : [];
}

/** The answering model call's own usage, when it was recorded. */
function responseUsage(group: TraceGroup) {
  const call = [...group.assistant.steps]
    .reverse()
    .find((item): item is Extract<TraceStep, { kind: "provider" }> => item.kind === "provider" && item.purpose === "response");
  return call?.usage;
}

function instructionTokenCount(telemetry: Record<string, number> | undefined): number {
  if (!telemetry) return 0;
  return ["platform_tokens", "agent_contract_tokens", "state_tokens", "skill_tokens", "semantic_tokens"].reduce(
    (sum, key) => sum + (telemetry[key] ?? 0),
    0,
  );
}

function activeEntries(state: Record<string, unknown>): [string, unknown][] {
  return Object.entries(state).filter(([, value]) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object") return Object.keys(value).length > 0;
    return value !== null && value !== "";
  });
}

function toolCallLine(call: { name: string; arguments: Record<string, string> }): string {
  const args = Object.entries(call.arguments ?? {});
  return args.length ? `${call.name}  ${args.map(([key, value]) => `${key}: ${value}`).join("  ")}` : call.name;
}

function argumentText(args: Record<string, string>): string {
  return Object.entries(args)
    .map(([key, value]) => `${key}: ${value}`)
    .join(" · ");
}

function toAgentMessage(turn: ThreadTurn): AgentMessage {
  return {
    message_id: turn.message_id,
    role: turn.role === "tool" ? "tool" : turn.role === "assistant" ? "assistant" : "user",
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
  return [...group.nodes].reverse().find((node) => node.detailKind === "response");
}

function stepId(step: TraceStep): string | undefined {
  return "step_id" in step ? step.step_id : undefined;
}
function stepTiming(step: TraceStep): Pick<TraceNode, "startedOffsetMs" | "durationMs"> {
  return "started_offset_ms" in step
    ? { startedOffsetMs: step.started_offset_ms, durationMs: step.duration_ms }
    : {};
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
function toolTraceDetail(step?: TraceStep): Record<string, unknown> | null {
  return step?.kind === "tool" && step.trace_detail ? step.trace_detail : null;
}
function humanizeTraceLabel(value: string): string {
  const words = value.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function sentence(value: string): string {
  const words = value.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function arrayOfObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.map(objectValue).filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
}
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** "120 ms", "1.8 s", "2m 4s" (frame O2). */
function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))} ms`;
  if (milliseconds < 60_000) return `${(Math.round(milliseconds / 100) / 10).toFixed(1)} s`;
  const minutes = Math.floor(milliseconds / 60_000);
  const seconds = Math.round((milliseconds % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
/** "09:12", or "09:13:04" with seconds; an offset in milliseconds is added first. */
function clockTime(value: string, offsetMs = 0, seconds = false): string {
  const date = new Date(new Date(value).getTime() + offsetMs);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  });
}
/** The stored id's first part: `t_7f3a91c2-4be0-…` → `t_7f3a91c2`. */
function shortThreadId(id: string): string {
  return id.split("-")[0] || id;
}
function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
