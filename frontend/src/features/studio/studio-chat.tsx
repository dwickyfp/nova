import { useClientDaypart } from "./use-client-daypart";
import { threadTitle } from "./thread-title";
import { relativeUpdatedAt } from "./thread-time";
import { GREETING } from "./greeting";
import { DatavizGreeting } from "./dataviz/dataviz-greeting";
import { useIsMobile } from "@/hooks/use-mobile";
import { useMedia } from "./use-studio-size";
import { PhoneSuggestedQuestions, suggestionIcon, suggestionSource, useSuggestedQuestions, type SuggestedQuestion } from "./studio-suggestions";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import type { SelectedModel } from "@/features/assistant/assistant-provider";
import type { MyFile } from "./files/api";
import { researchQuestion } from "./studio-commands";
import {
  BrainCircuit,
  FileText,
  ImageIcon,
  MessageSquare,
  ArrowRight,
  RefreshCcw,
  RotateCcw,
  CircleAlert,
  CirclePause,
  Play,
  X,
  FileUp,
  Info,
  ArrowDown,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  agentsApi,
  streamAgentTurn,
  resumeAgentTurn,
  studioApi,
  type Agent,
  type AgentMessage,
  type AgentThread,
  type DatavizTurnContext,
} from "@/features/agents/api";
import { RunTrace, useRunMeta } from "./run-trace";
import { AnswerSources } from "./answer-sources";
import { followUpQuestions, toolChips } from "./tool-chip-model";
import { HitlRequest } from "./runtime/hitl/hitl-request";
import type { HitlAnswerBody } from "./runtime/hitl/types";
import { TurnContent } from "./turn-content";
import {
  CREATE_SKILL_COMMAND,
  SKILL_AUTHOR_ID,
  extractSkillDraft,
} from "./skill-document";
import { SkillEditor } from "./skill-editor";
import { AnswerFooter, type AnswerFeedback } from "./answer-footer";
import { DeepResearchCard } from "./deep-research-card";
import { deepResearchApi } from "@/features/agents/studio-intelligence-api";
import { UserMessageFooter } from "./user-message-footer";
import {
  MAX_FILES,
  MAX_TOTAL_BYTES,
  MAX_TEXT_TOTAL_BYTES,
  myFileContents,
  readAttachment,
  AttachmentRefused,
  type FileInProgress,
  type PendingAttachment,
} from "./studio-attachments";
import { Composer } from "./studio-composer";
import { useTranscriptStream } from "./use-transcript-stream";
import { rememberLastAgent } from "./default-agent";
import { mergeMissionProjection, type Mission } from "./workflow-api";
import { useAuthStore } from "@/stores/auth-store";
import {
  NATIVE_DASHBOARD_ACTIVITY,
  NATIVE_DASHBOARD_CHANGED,
  type NativeDashboardActivity,
  type AstroState,
} from "@/features/native-dataviz/dashboard/events";
import {
  applyToTurn,
  contentFromParts,
  newTurn,
  patchTurn,
  replayThread,
  settleStream,
  settleTurn,
  stepsFromParts,
  syncTurn,
  turnSegments,
  type StudioEvent,
  type TranscriptTurn,
} from "./studio-transcript";
import { emptyRunState, type ArtifactPart, type HitlPart } from "./runtime/turn-reducer";
import { parseStudioRecord } from "./runtime/protocol";
import type { ArtifactEventRecord } from "./runtime/artifacts/api";
import { ArtifactProvider, ArtifactSidePanel, SaveSuggestion } from "./runtime/artifacts/artifact-views";
import { ArtifactChatCard, artifactCardMeta } from "./artifacts/artifact-card";
import { KIND_LOOK, KindTile } from "./artifacts/kit";
import { artifactKeys, studioArtifactsApi, type ArtifactListItem } from "./artifacts/api";
import { artifactPlaceholder, artifactTurnInput, artifactWorkDetail, regionIcon, useArtifactChatLink } from "./artifact-chat-link";
import { artifactScope } from "./runtime/artifacts/scope";
import { STUDIO_HANDOFF_EVENT, takeChatHandoffs } from "./studio-handoff";
import { errorText, fileBlob } from "./files/api";
import { stageFileBlob, type StagePick } from "./stage-attach";

function activity(detail: NativeDashboardActivity) {
  window.dispatchEvent(new CustomEvent(NATIVE_DASHBOARD_ACTIVITY, { detail }));
}

export type { OrderedContent, TranscriptTurn } from "./studio-transcript";

/** A News story handed to Studio: its thread, investigating Mission and prompt. */
export type StudioHandoff = { threadId: string; missionId: string; prompt: string };


/**
 * How long Stop waits for the server's closing frame after the run accepted the
 * cancel. The server normally ends the stream itself; past this, the browser
 * stops listening so Stop always ends the turn on screen.
 */
const STOP_GRACE_MS = 3000;

type ActiveRun = { agentId: string; threadId: string; runId: string };

/** What a sent turn needs to be sent again exactly: its text, files and UI action. */
type TurnRequest = { content: string; attachments: PendingAttachment[] };

let turnSeq = 0;
function nextTurnId(): string {
  turnSeq += 1;
  return `turn-${turnSeq}`;
}

/**
 * LakeStudio's transcript.
 *
 * Structurally this follows Snowflake CoWork: the question on the right, then
 * one grouped process rail, then the answer with its result blocks. It is not a
 * chat log of every event. The agentic work is transparent when you open it and
 * invisible when you do not, which is the only way a long transcript stays
 * readable.
 */
export function StudioChat({
  agent,
  agents,
  onSelectAgent,
  currentRole,
  displayName,
  activeThreadId,
  onThreadChange,
  newChatNonce = 0,
  initialPrompt = "",
  handoff = null,
  noAgents = false,
  variant = "full",
  datavizContext,
  dashboardTitle = null,
  recentChats = [],
  onOpenThread,
  onOpenMemory,
  onManageSkills,
}: {
  /** Opens Capabilities › Memory from the composer's memory indicator. */
  onOpenMemory?: () => void;
  /** Opens Capabilities › Skills from the "/" menu. */
  onManageSkills?: () => void;
  /** The newest conversations, for "Continue where you left off" on the welcome page. */
  recentChats?: AgentThread[];
  /** Opens a conversation from the welcome page. */
  onOpenThread?: (threadId: string) => void;
  agent: Agent | null;
  agents: Agent[];
  onSelectAgent: (id: string) => void | Promise<boolean | void>;
  currentRole: string | null;
  /** Preferred Studio greeting name, falling back to the signed-in username. */
  displayName?: string | null;
  /** The thread the sidebar has open, or null for a fresh conversation. */
  activeThreadId: string | null;
  /** Report a newly created thread up, so the sidebar can highlight it. */
  onThreadChange: (threadId: string | null) => void;
  /** Bumped by the sidebar's "New" control to start a fresh conversation. */
  newChatNonce?: number;
  initialPrompt?: string;
  /** A News story handed to Studio; applied only in the thread it created. */
  handoff?: StudioHandoff | null;
  /** The catalog loaded and the user has no agent to chat with. */
  noAgents?: boolean;
  /** `panel`: the Dataviz assistant beside the dashboard (narrow, no research). */
  variant?: "full" | "panel";
  /** Read when a message is sent: the dashboard on screen in Dataviz. */
  datavizContext?: () => DatavizTurnContext | null;
  /** `panel`: the dashboard open beside Astro, named in its greeting (D6). */
  dashboardTitle?: string | null;
}) {
  const queryClient = useQueryClient();
  const selectComposerAgent = async (id: string) => {
    if (streaming || readingFiles || abortRef.current) return;
    preserveDraft.current = true;
    try {
      const changed = await onSelectAgent(id);
      if (changed === false) preserveDraft.current = false;
    } catch (error) {
      preserveDraft.current = false;
      toast.error((error as Error).message);
    }
  };
  const preserveDraft = useRef(false);
  // `threadId` records the thread whose transcript is actually loaded. It
  // starts empty even when the URL names a thread, so the load effect below
  // always runs for that thread instead of assuming it is already in hand.
  const [threadId, setThreadId] = useState<string | null>(null);
  const [research, setResearch] = useState<{ agentId: string; runId: string } | null>(null);
  // The model for the next message; null lets the agent's own model answer.
  const [model, setModel] = useState<SelectedModel>(null);
  const [turns, setTurns] = useState<TranscriptTurn[]>([]);
  const turnsRef = useRef(turns);
  useLayoutEffect(() => {
    turnsRef.current = turns;
  }, [turns]);
  const [followUpMissionId, setFollowUpMissionId] = useState<string>();
  const securityEpoch = useAuthStore((state) => state.securityEpoch);
  const draftSecurityEpoch = useRef(securityEpoch);
  useEffect(() => {
    if (draftSecurityEpoch.current === securityEpoch) return;
    draftSecurityEpoch.current = securityEpoch;
    preserveDraft.current = false;
  }, [securityEpoch]);
  useEffect(() => setFollowUpMissionId(undefined), [activeThreadId, agent?.agent_id, securityEpoch]);
  const storedMessagesRef = useRef<AgentMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const historyRequestRef = useRef(0);
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [skillDraft, setSkillDraft] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const awaitingAnswer = streaming && (turns[turns.length - 1]?.run.parts ?? []).some(
    (part) => part.type === "hitl_request" && part.status === "pending",
  );
  const directRunRef = useRef<ActiveRun | null>(null);
  const stopRequestedRef = useRef(false);
  // File contents are not kept on the transcript; Retry re-sends them from here.
  const turnRequestsRef = useRef(new Map<string, TurnRequest>());
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [loadingThread, setLoadingThread] = useState(false);
  const [extended, setExtended] = useState(false);
  const [deepenTarget, setDeepenTarget] = useState<string | null>(null);
  const { abortRef, queueEvent, flushEvents, discardQueuedEvents } = useTranscriptStream(setTurns);
  /** Ask the server to cancel a run, then stop listening if it does not close the stream. */
  const cancelActiveRun = useCallback((run: ActiveRun) => {
    const controller = abortRef.current;
    void agentsApi.cancelRun(run.agentId, run.threadId, run.runId).then(() => {
      window.setTimeout(() => {
        if (controller && abortRef.current === controller) controller.abort();
      }, STOP_GRACE_MS);
    }, () => {
      toast.error("Could not cancel the agent run. Try Stop again.");
    });
  }, [abortRef]);
  /** Remember a turn's server run, cancelling it at once when Stop came first. */
  const registerRun = useCallback((run: ActiveRun) => {
    directRunRef.current = run;
    if (stopRequestedRef.current) cancelActiveRun(run);
  }, [cancelActiveRun]);
  /** part id → tool call id, so status events reach the dashboard pointer. */
  const toolParts = useRef(new Map<string, string>());
  // The artifact open beside this chat: sent with each message, and Astro's
  // work on it shows in its panel with a Stop that stops this run.
  const artifactLink = useArtifactChatLink();
  const artifactLinkRef = useRef(artifactLink);
  const stopRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    artifactLinkRef.current = artifactLink;
  }, [artifactLink]);
  const onTurnEvent = useCallback((turnId: string, event: StudioEvent) => {
    const aux = event.type === "aux" ? event.event : null;
    const workflow = aux as unknown as { type: string; mission?: Mission } | null;
    if (workflow?.type === "mission_updated" && workflow.mission) {
      const mission = workflow.mission;
      queryClient.setQueryData<{ missions: Mission[] }>(
        ["studio", "workflow", useAuthStore.getState().securityEpoch, mission.thread_id],
        (current) => mergeMissionProjection(current, mission, mission.thread_id),
      );
    }
    if (aux?.type === "dashboard_changed") {
      // Native dashboards reload the committed revision the assistant just wrote.
      window.dispatchEvent(new CustomEvent(NATIVE_DASHBOARD_CHANGED, {
        detail: { dashboard_id: aux.dashboard_id, revision: aux.revision },
      }));
      activity({ kind: "status", tool_call_id: aux.tool_call_id, state: "saved" });
    }
    if (aux?.type === "studio_artifact") {
      // An artifact the assistant made or changed: an open panel and the
      // gallery load the saved revision.
      void queryClient.invalidateQueries({ queryKey: artifactKeys.one(aux.artifact_id) });
      void queryClient.invalidateQueries({ queryKey: artifactKeys.list });
    }
    // The assistant's pointer on the dashboard follows the change it makes and
    // whether it was saved.
    if (event.type === "part.start" && event.part.type === "tool") {
      toolParts.current.set(event.partId, event.part.toolCallId);
      const link = artifactLinkRef.current;
      const detail = link ? artifactWorkDetail(event.part.toolName, link.kind) : null;
      if (link && detail) link.reportWork({ detail, stop: () => stopRef.current() });
    }
    if (aux?.type === "dashboard_activity") {
      activity({
        kind: "proposed", tool_call_id: aux.tool_call_id, dashboard_id: aux.dashboard_id,
        action: aux.action, widget_ids: aux.widget_ids, page_id: aux.page_id,
        state: "saving",
      });
    }
    if (event.type === "tool.status") {
      const toolCallId = toolParts.current.get(event.partId);
      const state: AstroState | null = event.status === "running" || event.status === "approved" ? "saving"
        : event.status === "failed" ? "failed"
        : event.status === "denied" || event.status === "cancelled" ? "stopped" : null;
      if (state && toolCallId) activity({ kind: "status", tool_call_id: toolCallId, state });
    }
    queueEvent(turnId, event);
  }, [queryClient, queueEvent]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const followOutputRef = useRef(true);
  useLayoutEffect(() => {
    const previous = prependScrollRef.current;
    const el = scrollRef.current;
    if (previous && el) {
      el.scrollTop = previous.top + el.scrollHeight - previous.height;
      prependScrollRef.current = null;
    }
  }, [turns]);

  const loadOlderMessages = async () => {
    if (!agent || !threadId || !olderCursor || loadingOlder || streaming) return;
    const request = historyRequestRef.current;
    const target = threadId;
    setLoadingOlder(true);
    try {
      const page = await agentsApi.getThread(agent.agent_id, target, olderCursor);
      if (request !== historyRequestRef.current || activeThreadIdRef.current !== target) return;
      const previousIds = new Set(replayThread(storedMessagesRef.current).map((turn) => turn.id));
      storedMessagesRef.current = [...new Map([...page.messages, ...storedMessagesRef.current].map((m) => [m.message_id, m])).values()];
      const restored = replayThread(storedMessagesRef.current);
      const el = scrollRef.current;
      if (el) prependScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
      followOutputRef.current = false;
      setTurns((current) => {
        const byId = new Map(current.map((turn) => [turn.id, turn]));
        return [...restored.map((turn) => byId.get(turn.id) ?? turn), ...current.filter((turn) => !previousIds.has(turn.id))];
      });
      setOlderCursor(page.next_cursor ?? null);
    } catch {
      if (request === historyRequestRef.current) toast.error("Could not load older messages. Try again.");
    } finally {
      if (request === historyRequestRef.current) setLoadingOlder(false);
    }
  };
  // New chat clears local state before the router necessarily removes the old
  // thread from the URL. Remember that one stale id so it cannot be reloaded.
  const staleThreadAfterNewChatRef = useRef<string | null>(null);
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  // Clear the previous agent's state before opening the selected conversation.
  useEffect(() => {
    abortRef.current?.abort();
    discardQueuedEvents();
    followOutputRef.current = true;
    setThreadId(null);
    setTurns([]);
    turnRequestsRef.current.clear();
    historyRequestRef.current += 1;
    storedMessagesRef.current = [];
    setOlderCursor(null);
    setLoadingOlder(false);
    if (!preserveDraft.current) {
      setInput("");
      setAttachments([]);
      setFileStates([]);
    }
    preserveDraft.current = false;
    setDeepenTarget(null);
  }, [agent?.agent_id, discardQueuedEvents]);

  /**
   * Load the thread the sidebar asked for.
   *
   * The transcript is rebuilt from the stored trace, so the reasoning and the
   * result blocks come back with the answers. Continuing the conversation then
   * appends to the same thread, because the loop replays its full history.
   */
  useEffect(() => {
    if (!activeThreadId) {
      staleThreadAfterNewChatRef.current = null;
      return;
    }
    if (activeThreadId === staleThreadAfterNewChatRef.current) return;
    staleThreadAfterNewChatRef.current = null;
    if (!agent || activeThreadId === threadId) return;
    let cancelled = false;
    historyRequestRef.current += 1;
    setLoadingOlder(false);
    setLoadingThread(true);
    abortRef.current?.abort();
    discardQueuedEvents();
    followOutputRef.current = true;
    agentsApi
      .getThread(agent.agent_id, activeThreadId)
      .then(async (detail) => {
        if (cancelled) return;
        const restored = replayThread(detail.messages);
        const unfinished = restored[restored.length - 1];
        const active = unfinished && !unfinished.messageId
          ? await Promise.resolve().then(() => agentsApi.activeRun(agent.agent_id, activeThreadId)).catch(() => null)
          : null;
        if (cancelled) return;
        setThreadId(activeThreadId);
        storedMessagesRef.current = detail.messages;
        setOlderCursor(detail.next_cursor ?? null);
        setTurns(restored);
        setAttachments([]);
        setFileStates([]);
        setDeepenTarget(null);
        if (active?.run_id && unfinished && !unfinished.messageId) {
          const controller = new AbortController();
          abortRef.current = controller;
          directRunRef.current = { agentId: agent.agent_id, threadId: activeThreadId, runId: active.run_id };
          stopRequestedRef.current = false;
          setStreaming(true);
          // The resumed stream replays the run from its first event into a fresh turn.
          setTurns((current) => patchTurn(current, unfinished.id, (turn) => syncTurn({ ...turn, run: emptyRunState(), protocolVersion: 2 })));
          void resumeAgentTurn(agent.agent_id, activeThreadId, active.run_id, {
            signal: controller.signal,
            onEvent: (event) => onTurnEvent(unfinished.id, event),
          }).catch((error) => {
            if (!controller.signal.aborted)
              setTurns((current) => patchTurn(current, unfinished.id, (turn) => settleTurn(turn, "error", (error as Error).message)));
          }).finally(() => {
            if (abortRef.current !== controller) return;
            flushEvents();
            setTurns((current) => settleStream(current, unfinished.id, stopRequestedRef.current));
            setStreaming(false);
            directRunRef.current = null;
            abortRef.current = null;
          });
        }
      })
      .catch(() => {
        // A thread that cannot be read leaves the current view untouched: a
        // failed open must not cost the conversation already in hand.
      })
      .finally(() => {
        // Cleared unconditionally. Guarding this on `cancelled` left the flag
        // stuck when an effect re-ran (StrictMode mounts twice in dev): the
        // first run's cleanup cancelled its own clear, and the second run
        // returned early without reaching this line, so the pane showed
        // "Opening the conversation" forever.
        setLoadingThread(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeThreadId, agent, discardQueuedEvents, threadId, abortRef, flushEvents, onTurnEvent]);

  // The sidebar's "New" control: drop to a fresh conversation.
  useEffect(() => {
    if (newChatNonce === 0) return;
    staleThreadAfterNewChatRef.current = activeThreadIdRef.current;
    abortRef.current?.abort();
    discardQueuedEvents();
    followOutputRef.current = true;
    setThreadId(null);
    setTurns([]);
    turnRequestsRef.current.clear();
    historyRequestRef.current += 1;
    storedMessagesRef.current = [];
    setOlderCursor(null);
    setLoadingOlder(false);
    setInput("");
    setAttachments([]);
    setFileStates([]);
    setDeepenTarget(null);
  }, [discardQueuedEvents, newChatNonce]);

  useEffect(() => {
    if (initialPrompt) {
      setInput(initialPrompt);
      textareaRef.current?.focus();
    }
  }, [initialPrompt, newChatNonce, agent?.agent_id]);

  // A News handoff: declared after the resets above (agent change, Mission
  // follow-up, new chat) so its prompt and Mission win in the handoff thread.
  useEffect(() => {
    if (!handoff || handoff.threadId !== activeThreadId) return;
    setFollowUpMissionId(handoff.missionId);
    setInput(handoff.prompt);
    textareaRef.current?.focus();
  }, [handoff, activeThreadId, agent?.agent_id, securityEpoch]);

  // Follow the newest content, but only while the user is already at the
  // bottom, so scrolling back to read an earlier step is not yanked away.
  const onTranscriptScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      followOutputRef.current =
        el.scrollHeight - el.scrollTop - el.clientHeight < 160;
      setBehind(!followOutputRef.current);
    },
    [],
  );
  /** The reader is away from the end of the conversation (M2 "Jump to latest"). */
  const [behind, setBehind] = useState(false);
  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    followOutputRef.current = true;
    setBehind(false);
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, []);
  // Pin to the newest content before the browser paints, so an opened thread
  // shows its end on the first frame instead of its top and then a jump.
  useLayoutEffect(() => {
    if (!followOutputRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns]);
  // Charts, tables and maps finish laying out after the turn renders. While the
  // reader follows the end, keep it pinned as they grow instead of leaving the
  // view short of the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    const content = transcriptRef.current;
    if (!el || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followOutputRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  // Grow the composer with its text. An empty composer keeps its CSS height:
  // measuring the placeholder before layout settles (a hidden tab, a pane
  // still sizing) left it clipped or several lines tall. Width changes
  // re-measure, since wrapping changes the height.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "";
      if (!el.value || el.clientWidth === 0) return;
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    };
    fit();
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [input]);

  const ensureThread = useCallback(
    async (title: string): Promise<string | null> => {
      if (!agent) return null;
      if (threadId) return threadId;
      // A thread the URL selected may still be loading. Sending into it must
      // continue that conversation, not silently start a second one.
      if (
        activeThreadId &&
        activeThreadId !== staleThreadAfterNewChatRef.current
      ) {
        return activeThreadId;
      }
      // The first question names the conversation, so the history list is
      // readable from the moment it appears. The backend keeps it in step on
      // the first turn; this only avoids a placeholder flashing first.
      const thread = await agentsApi.createThread(agent.agent_id, threadTitle(title));
      setThreadId(thread.thread_id);
      // Tell the sidebar, so the new conversation is the highlighted one and the
      // history list refreshes to include it.
      onThreadChange(thread.thread_id);
      void queryClient.invalidateQueries({ queryKey: ["agents", "threads"] });
      return thread.thread_id;
    },
    [activeThreadId, agent, onThreadChange, queryClient, threadId],
  );

  /** L3: files dragged over the chat (how many), or 0. */
  const [dragging, setDragging] = useState(0);
  /** L3b: files still being read, and files that were not added. */
  const [fileStates, setFileStates] = useState<FileInProgress[]>([]);
  const addFiles = useCallback(async (files: FileList | File[], source?: (file: File) => Partial<PendingAttachment> | undefined) => {
    setReadingFiles(true);
    // Each file joins as soon as it is read, so a slow file does not hold the others (L3b).
    const accept = (added: PendingAttachment[]) => {
      setAttachments((current) => {
        const next = [...current, ...added];
        if (next.length > MAX_FILES) {
          toast.error(`Attach at most ${MAX_FILES} files.`);
          return current;
        }
        if (next.reduce((total, item) => total + item.sizeBytes, 0) > MAX_TOTAL_BYTES) {
          toast.error("Attachments must be 4 MB or smaller in total.");
          return current;
        }
        if (next.filter((item) => item.mediaType === "text/plain")
          .reduce((total, item) => total + item.sizeBytes, 0) > MAX_TEXT_TOTAL_BYTES) {
          toast.error("Text attachments must be 64 KB or smaller in total.");
          return current;
        }
        if (new Set(next.map((item) => item.name)).size !== next.length) {
          toast.error("A file with that name is already attached.");
          return current;
        }
        return next;
      });
    };
    try {
      await Promise.all(Array.from(files, async (file) => {
        const id = crypto.randomUUID();
        const update = (next: FileInProgress | null) =>
          setFileStates((current) => (next ? [...current.filter((item) => item.id !== id), next] : current.filter((item) => item.id !== id)));
        update({ id, name: file.name, state: "reading", loaded: 0, total: file.size });
        try {
          const item = await readAttachment(file, (loaded) =>
            setFileStates((current) => current.map((entry) => (entry.id === id && entry.state === "reading" ? { ...entry, loaded } : entry))));
          update(null);
          accept([{ ...item, ...source?.(file) }]);
        } catch (error) {
          // A refused file stays in the composer as a red card that says why.
          const refused = error instanceof AttachmentRefused;
          update({
            id, name: file.name, state: "refused",
            meta: refused ? error.meta : "Could not be read · not added",
            message: (error as Error).message,
            ...(refused ? {} : { file }),
          });
        }
      }));
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setReadingFiles(false);
    }
  }, []);
  // Frame F4c: files from My files are read through the owner's download
  // route as the signed-in person, then sent like any other attachment.
  const attachMyFiles = useCallback(async (picked: MyFile[]) => {
    setReadingFiles(true);
    try {
      const held = new Map<File, string>();
      const files = await Promise.all(
        picked.map(async (file) => {
          const read = new File([await fileBlob(file.id)], file.name);
          held.set(read, myFileContents(file));
          return read;
        }),
      );
      setReadingFiles(false);
      await addFiles(files, (file) => (held.has(file) ? { fromMyFiles: held.get(file) } : undefined));
    } catch (error) {
      toast.error((error as Error).message);
      setReadingFiles(false);
    }
  }, [addFiles]);
  // Frames F4 and M3: files from a stage are read under the active role, then
  // sent like any other attachment. A file the stage refuses stays as a red
  // card that gives the reason.
  const attachStageFiles = useCallback(async (picks: StagePick[]) => {
    setReadingFiles(true);
    const stageOf = new Map<File, string>();
    const files: File[] = [];
    await Promise.all(picks.map(async (pick) => {
      const name = pick.path.split("/").pop() ?? pick.path;
      try {
        const read = new File([await stageFileBlob(pick)], name);
        stageOf.set(read, pick.stage.name);
        files.push(read);
      } catch (error) {
        setFileStates((current) => [...current, {
          id: crypto.randomUUID(), name, state: "refused", meta: `From @${pick.stage.name} · not added`,
          message: (error as Error).message,
        }]);
      }
    }));
    setReadingFiles(false);
    if (files.length) await addFiles(files, (file) => ({ fromStage: stageOf.get(file) }));
  }, [addFiles]);

  const openingConversation = loadingThread || Boolean(
    activeThreadId && activeThreadId !== threadId &&
    activeThreadId !== staleThreadAfterNewChatRef.current,
  );

  const send = useCallback(
    async (override?: string, retry?: TurnRequest) => {
      // A retry re-sends an earlier request and leaves the composer's draft alone.
      const content = (retry?.content ?? override ?? input).trim();
      const pending = retry ? retry.attachments : attachments;
      if (openingConversation || (!content && !pending.length) || streaming || readingFiles || abortRef.current || !agent) return;

      const controller = new AbortController();
      abortRef.current = controller;
      // Sending is a request to see the reply, wherever the reader had scrolled.
      followOutputRef.current = true;
      const turnId = nextTurnId();
      turnRequestsRef.current.set(turnId, { content, attachments: pending });
      setTurns((prev) => [
        ...prev,
        newTurn({
          id: turnId,
          question: content,
          questionCreatedAt: new Date().toISOString(),
          attachments: pending.map(({ name, sizeBytes, mediaType }) => ({ name, sizeBytes, mediaType })),
          model: model?.model ?? agent.model_name ?? undefined,
        }),
      ]);
      if (!retry) {
        setInput("");
        setAttachments([]);
        setFileStates([]);
      }
      setStreaming(true);
      stopRequestedRef.current = false;
      setDeepenTarget(null);
      if (variant !== "panel") rememberLastAgent(agent.agent_id);
      if (variant !== "panel") rememberRole(currentRole);

      let accepted = false;
      let submittedThread: string | null = null;
      try {
        const thread = await ensureThread(content || pending[0].name);
        if (!thread) throw new Error("Could not start the conversation");
        submittedThread = thread;
        // Stop pressed while the conversation was being created: send nothing.
        if (controller.signal.aborted || stopRequestedRef.current) return;
        await streamAgentTurn(agent.agent_id, thread, content, {
          dataviz: datavizContext?.() ?? null,
          artifact: artifactTurnInput(artifactLinkRef.current),
          signal: controller.signal,
          role: currentRole,
          model: model?.model,
          providerId: model?.providerId,
          continueMissionId: followUpMissionId,
          attachments: pending.map(({ name, content: fileContent, mediaType }) => ({
            name, content: fileContent, media_type: mediaType,
          })),
          onAccepted: () => {
            accepted = true;
            setFollowUpMissionId((current) => current === followUpMissionId ? undefined : current);
          },
          onRunId: (runId) => registerRun({ agentId: agent.agent_id, threadId: thread, runId }),
          onEvent: (event) => onTurnEvent(turnId, event),
        });
      } catch (error) {
        if ((error as Error).name !== "AbortError" && !controller.signal.aborted) {
          if (!accepted && !retry) {
            setInput((current) => current || content);
            setAttachments((current) => current.length ? current : pending);
          }
          setTurns((prev) =>
            patchTurn(prev, turnId, (turn) => settleTurn(turn, "error", (error as Error).message)),
          );
        }
      } finally {
        flushEvents();
        setTurns((prev) => settleStream(prev, turnId, stopRequestedRef.current));
        setStreaming(false);
        directRunRef.current = null;
        abortRef.current = null;
        queryClient.invalidateQueries({
          queryKey: ["agents", "threads"],
        });
        void queryClient.invalidateQueries({ queryKey: ["studio", "workflow"] });
        if (submittedThread && queryClient.getQueryData<{ missions: Mission[] }>(["studio", "workflow", useAuthStore.getState().securityEpoch, submittedThread])?.missions) {
          const target = submittedThread;
          const epoch = useAuthStore.getState().securityEpoch;
          void agentsApi.getThread(agent.agent_id, target).then((detail) => {
            if (activeThreadIdRef.current !== target || useAuthStore.getState().securityEpoch !== epoch) return;
            const persisted = replayThread(detail.messages);
            setTurns((current) => current.map((turn) => {
              const saved = persisted.find((item) => item.messageId && item.messageId === turn.messageId);
              return saved?.evidence ? { ...turn, evidence: saved.evidence } : turn;
            }));
          }).catch(() => {
            // A failed evidence refresh leaves the persisted replay available on reopen.
          });
        }
      }
    },
    [
      agent,
      attachments,
      currentRole,
      ensureThread,
      flushEvents,
      input,
      followUpMissionId,
      queryClient,
      queueEvent,
      onTurnEvent,
      readingFiles,
      openingConversation,
      registerRun,
      streaming,
      turns.length,
    ],
  );

  // Turns are memoized; hand them callbacks whose identity survives typing and
  // streaming, or every keystroke and streamed token re-renders every chart.
  const sendRef = useRef(send);
  useLayoutEffect(() => {
    sendRef.current = send;
  }, [send]);
  const askFollowUp = useCallback((question: string) => void sendRef.current(question), []);

  // Hand-offs from My files ("Attach to chat", "Ask in new chat") and from an
  // artifact's "Ask Astro about this…": files join the composer's attachments
  // and a question lands in the composer for the person to send.
  useEffect(() => {
    let live = true;
    const take = () => {
      for (const handoff of takeChatHandoffs()) {
        if (handoff.kind === "ask") {
          setInput(handoff.text);
          textareaRef.current?.focus();
          continue;
        }
        void Promise.all(handoff.files.map(async (file) => new File([await fileBlob(file.id)], file.name)))
          .then((files) => {
            if (!live) return;
            const list = new DataTransfer();
            for (const file of files) list.items.add(file);
            void addFiles(list.files);
          })
          .catch((error: unknown) => toast.error(errorText(error)));
      }
    };
    take();
    window.addEventListener(STUDIO_HANDOFF_EVENT, take);
    return () => {
      live = false;
      window.removeEventListener(STUDIO_HANDOFF_EVENT, take);
    };
  }, [addFiles]);

  // Every run (a sent message, a reconnected run, a reconsider pass) registers
  // its server run here, so Stop cancels whichever one is streaming. A run not
  // yet accepted is cancelled the moment its id arrives.
  const stop = useCallback(() => {
    stopRequestedRef.current = true;
    const run = directRunRef.current;
    if (run) cancelActiveRun(run);
  }, [cancelActiveRun]);
  useEffect(() => {
    stopRef.current = stop;
  }, [stop]);
  // Astro's work on the open artifact ends with the run.
  useEffect(() => {
    if (!streaming) artifactLink?.reportWork(null);
  }, [streaming, artifactLink]);

  /**
   * Answer a human-in-the-loop request (an approval, a question, a form or a
   * choice). The request settles from the server's `input.resolved` on the
   * still-open turn stream, so the card collapses when the run has the answer,
   * not when this request returns.
   */
  const answer = useCallback(
    async (turn: TranscriptTurn, part: HitlPart, body: HitlAnswerBody) => {
      const runId = turn.run.runId;
      if (!agent || !threadId || !runId) throw new Error("This request is no longer waiting.");
      const failure = await agentsApi
        .answerInput(agent.agent_id, threadId, runId, part.requestId, body)
        .then(() => null, (cause: unknown) => cause ?? new Error("The answer could not be sent. Try again."));
      if (failure === null) return;
      // A request the run no longer waits for (answered, expired or stopped).
      if ((failure as { status?: number }).status === 404) throw new Error("This request is no longer waiting.");
      throw failure instanceof Error ? failure : new Error("The answer could not be sent. Try again.");
    },
    [agent, threadId],
  );

  /**
   * Extended thinking, implemented honestly.
   *
   * The provider exposes no hidden reasoning channel, and LakeSpace will not
   * pretend one exists. This asks the agent a follow-up that pushes on the
   * answer it already gave, and streams the response into the same pane as a
   * deepening pass. It is LakeSpace's own re-run, and it is labelled as one.
   */
  const deepen = useCallback(
    async (turn: TranscriptTurn) => {
      if (!agent || !threadId || streaming) return;
      // A failed reconsider pass can be retried; otherwise there must be an answer to reconsider.
      if (turn.origin !== "reconsider" && !turn.answer) return;
      setDeepenTarget(turn.id);
      const prompt =
        "Reconsider your previous answer. Work through the reasoning step by step, " +
        "state any assumption you made, name any weakness in the numbers, and give a " +
        "revised conclusion. Do not repeat the original answer verbatim.";
      setStreaming(true);
      stopRequestedRef.current = false;
      const controller = new AbortController();
      abortRef.current = controller;
      const deepenTurnId = nextTurnId();
      setTurns((prev) => [
        ...prev,
        newTurn({
          id: deepenTurnId,
          question: "Reconsider the previous answer, step by step.",
          origin: "reconsider",
          model: agent.model_name ?? undefined,
        }),
      ]);
      try {
        await streamAgentTurn(agent.agent_id, threadId, prompt, {
          signal: controller.signal,
          role: currentRole,
          onRunId: (runId) => registerRun({ agentId: agent.agent_id, threadId, runId }),
          onEvent: (event) => onTurnEvent(deepenTurnId, event),
        });
      } catch (error) {
        if ((error as Error).name !== "AbortError" && !controller.signal.aborted) {
          setTurns((prev) =>
            patchTurn(prev, deepenTurnId, (t) => settleTurn(t, "error", (error as Error).message)),
          );
        }
      } finally {
        flushEvents();
        setTurns((prev) => settleStream(prev, deepenTurnId, stopRequestedRef.current));
        setStreaming(false);
        setDeepenTarget(null);
        directRunRef.current = null;
        abortRef.current = null;
      }
    },
    [agent, abortRef, currentRole, flushEvents, onTurnEvent, registerRun, streaming, threadId],
  );

  /** The request a failed or stopped turn can be sent again with, if it can be. */
  const retryRequest = (turn: TranscriptTurn): TurnRequest | null => {
    const saved = turnRequestsRef.current.get(turn.id);
    if (saved) return saved;
    // A reopened turn kept its text but not its files; without them it is not the same request.
    return turn.question && !turn.attachments?.length
      ? { content: turn.question, attachments: [] }
      : null;
  };
  const retry = useCallback((turn: TranscriptTurn) => {
    if (turn.origin === "reconsider") return void deepen(turn);
    const request = retryRequest(turn);
    if (request) void send(undefined, request);
  }, [deepen, send]);
  const retryRef = useRef(retry);
  useLayoutEffect(() => {
    retryRef.current = retry;
  }, [retry]);
  const retryFromTurn = useCallback((turn: TranscriptTurn) => retryRef.current(turn), []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };


  // Whether an answer offers a reconsider pass is a preference, not a
  // per-message control; it is set in Settings and read here.
  useEffect(() => {
    studioApi.settings().then(
      (settings) =>
        setExtended(Boolean(settings?.preferences?.extended_thinking)),
      () => undefined,
    );
  }, []);

  const saveFeedback = useCallback(async (turn: TranscriptTurn, feedback: AnswerFeedback) => {
    if (!agent || !threadId || !turn.messageId) throw new Error("Answer is not saved");
    const result = await agentsApi.setMessageFeedback(agent.agent_id, threadId, turn.messageId, feedback);
    setTurns((prev) => patchTurn(prev, turn.id, (current) => ({ ...current, feedback: result.feedback })));
  }, [agent, threadId]);

  // The chart draft open in the artifact panel, by turn and part.
  const [artifactOpen, setArtifactOpen] = useState<{ turnId: string; partId: string } | null>(null);
  const openArtifact = useCallback((turnId: string, partId: string) => setArtifactOpen({ turnId, partId }), []);
  const applyArtifactEvent = useCallback((turnId: string, record: ArtifactEventRecord) => {
    const event = parseStudioRecord(record.event, record.data);
    if (!event) return;
    // A later event of a finished turn: never applied at or below what the turn has seen.
    setTurns((current) => patchTurn(current, turnId, (turn) =>
      applyToTurn(turn, { ...event, seq: Math.max(event.seq, turn.run.lastSeq + 1) })));
  }, []);
  const artifactTurn = artifactOpen ? turns.find((turn) => turn.id === artifactOpen.turnId) : undefined;
  const artifactPart = artifactTurn?.run.parts.find(
    (part): part is ArtifactPart => part.id === artifactOpen?.partId && part.type === "artifact_preview",
  ) ?? null;
  const panelScope = useMemo(() => artifactScope(artifactTurn?.run.parts ?? [], {
    ready: true,
    open: (partId) => artifactTurn && openArtifact(artifactTurn.id, partId),
    apply: (record) => artifactTurn && applyArtifactEvent(artifactTurn.id, record),
  }), [artifactTurn, openArtifact, applyArtifactEvent]);

  const researchable = Boolean(
    agent && agent.agent_id !== SKILL_AUTHOR_ID && !streaming,
  );
  const startResearch = async (question: string) => {
    if (!agent) return;
    if (question.length < 3) {
      toast.error("Write the question after /deep-research.");
      return;
    }
    try {
      const started = await deepResearchApi.start(agent.agent_id, question);
      setResearch({ agentId: agent.agent_id, runId: started.run_id });
      setInput("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Deep research could not start.");
    }
  };

  // "/deep-research <question>" starts a research run; anything else is a message.
  const submit = () => {
    const question = variant === "full" && researchable ? researchQuestion(input) : null;
    if (question !== null) void startResearch(question);
    else void send();
  };

  const empty = turns.length === 0;
  const welcome = empty && (!agent || !loadingThread);
  const creatingSkill =
    agent?.agent_id === SKILL_AUTHOR_ID ||
    input.trimStart().startsWith(CREATE_SKILL_COMMAND) ||
    turns.some(
      (turn) => turn.question.trim().split(/\s+/)[0] === CREATE_SKILL_COMMAND,
    );

  const isMobile = useIsMobile();
  // Frame M1 pins the composer above the tab bar even on the welcome page.
  const phoneWelcome = isMobile && variant === "full";
  // Phones and tablets draw the mob_studio composer (frames M1, M6).
  const compactComposer = useMedia("(max-width: 1023px)") && variant === "full";
  // Only a brand-new chat shows suggestions, so only it asks for them.
  const suggestions = useSuggestedQuestions(
    variant === "full" && welcome && !activeThreadId ? agent?.agent_id ?? null : null,
    agent?.sample_questions ?? [],
  );
  // Also while the agent list loads and when there is no agent: a composer
  // pinned to the bottom under an empty page leaves a hole the height of the
  // screen between the greeting and the place to type.
  const inlineComposer =
    variant === "full" && !isMobile && (!agent || !loadingThread) && turns.length === 0 && !creatingSkill;
  // Sending the first message moves the composer from the welcome page to the
  // bottom; keep the caret in it.
  const wasInline = useRef(inlineComposer);
  useEffect(() => {
    if (wasInline.current && !inlineComposer && document.activeElement === document.body) textareaRef.current?.focus();
    wasInline.current = inlineComposer;
  }, [inlineComposer]);
  // The welcome page holds the composer under the greeting (frame L1); a
  // conversation pins it under the transcript.
  const composer = (
    <>
        {research ? (
          <div className="mx-auto mb-2 w-full max-w-[720px]">
            <DeepResearchCard
              agentId={research.agentId}
              runId={research.runId}
              onOpenReport={(threadId) => {
                setResearch(null);
                onThreadChange(threadId);
              }}
              onDismiss={() => setResearch(null)}
            />
          </div>
        ) : null}
        <Composer
            ref={textareaRef}
            value={input}
            onChange={setInput}
            onKeyDown={onKeyDown}
            onSend={submit}
          onStop={stop}
          readingFiles={readingFiles}
          attachments={attachments}
          onAddFiles={(files) => void addFiles(files)}
          onAttachMyFiles={variant === "full" ? (files) => void attachMyFiles(files) : undefined}
          onAttachStageFiles={variant === "full" ? (picks) => void attachStageFiles(picks) : undefined}
          model={model}
          onModel={variant === "full" ? setModel : undefined}
          onOpenMemory={variant === "full" ? onOpenMemory : undefined}
          onManageSkills={onManageSkills}
          threadId={activeThreadId}
          role={currentRole}
          onRemoveAttachment={(id) => setAttachments((current) => current.filter((item) => item.id !== id))}
          filesInProgress={fileStates}
          onDismissFile={(id) => setFileStates((current) => current.filter((item) => item.id !== id))}
          onRetryFile={(id) => {
            const entry = fileStates.find((item) => item.id === id);
            setFileStates((current) => current.filter((item) => item.id !== id));
            if (entry?.state === "refused" && entry.file) void addFiles([entry.file]);
          }}
            streaming={streaming}
            awaitingAnswer={awaitingAnswer}
            disabled={!agent}
            sendDisabled={openingConversation}
            agent={agent}
            agents={agents}
            onSelectAgent={(id) => void selectComposerAgent(id)}
            agentPicker={variant !== "panel"}
            note={inlineComposer ? null : artifactLink ? "Edits you ask for here appear in the open artifact." : undefined}
            placeholder={compactComposer ? "Ask Astro about your data" : artifactPlaceholder(artifactLink) ?? undefined}
            context={
              artifactLink?.region
                ? {
                    icon: regionIcon(artifactLink.region),
                    label: artifactLink.region.label,
                    detail: artifactLink.region.detail,
                    tone: "area",
                    onRemove: artifactLink.clearRegion,
                  }
                : artifactLink?.title && artifactLink.kind
                  ? { icon: KIND_LOOK[artifactLink.kind].icon, label: artifactLink.title, tone: "mention" }
                  : null
            }
          />
    </>
  );

  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
      )}
      onDragEnter={(event) => {
        if (!agent || !hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDragging(event.dataTransfer.items.length || 1);
      }}
      onDragOver={(event) => {
        if (!agent || !hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(0);
      }}
      onDrop={(event) => {
        if (!hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDragging(0);
        if (agent && event.dataTransfer.files.length) void addFiles(event.dataTransfer.files);
      }}
    >
      {dragging ? <DropOverlay count={dragging} /> : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
        )}
      >
        <div
          ref={scrollRef}
          className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto"
          onScroll={onTranscriptScroll}
        >
          <div
            ref={transcriptRef}
            className={cn(
              "mx-auto w-full",
              variant === "panel" ? "px-3 sm:px-4" : "max-w-[752px] px-4",
              variant === "panel"
                ? welcome ? "shrink-0 pt-6 pb-6" : "py-6"
                : welcome ? phoneWelcome ? "pt-3 pb-4" : "pt-10 pb-5 sm:pt-[72px]" : "pt-6 pb-3 max-lg:pt-4 max-sm:pt-3",
            )}
          >
            {agent && loadingThread && empty ? (
              <p className="pt-20 text-center type-body text-muted-foreground">
                Opening the conversation
              </p>
            ) : agent && empty && creatingSkill ? (
              <div className="flex flex-col items-center gap-1 py-12 text-center">
                <h1 className="type-title-document text-foreground">
                  Create a skill with Astro
                </h1>
                <p className="max-w-lg type-body text-muted-foreground">
                  Describe a task you repeat, what Astro should ask for, and how
                  the result should look. You can refine the draft here before
                  saving it to your skills.
                </p>
              </div>
            ) : !agent && noAgents ? (
              <div className="flex flex-col items-center gap-[18px]">
                <NoAgentState />
                {inlineComposer ? <div data-testid="studio-composer" className="w-full">{composer}</div> : null}
              </div>
            ) : variant === "panel" && (empty || !agent) ? (
              <DatavizGreeting
                displayName={displayName}
                dashboardTitle={dashboardTitle}
                onPick={agent ? (text) => void send(text) : undefined}
                recentChats={recentChats}
                onOpenThread={onOpenThread}
              />
            ) : phoneWelcome && (empty || !agent) ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1 pt-4 pb-1">
                  <h1 className="text-[24px] leading-[29px] font-medium tracking-[-0.5px] text-foreground">
                    <GreetingText displayName={displayName} />
                  </h1>
                  <p className="type-body text-muted-foreground">What would you like to work on?</p>
                </div>
                {!creatingSkill && agent && suggestions.length > 0 ? (
                  <PhoneSuggestedQuestions questions={suggestions} onPick={(text) => void send(text)} />
                ) : null}
              </div>
            ) : empty || !agent ? (
              <div className="flex flex-col items-center gap-[18px]">
                {agent && !creatingSkill ? <RoleSwitchNotice role={currentRole} /> : null}
                <Greeting displayName={displayName} />
                {inlineComposer ? <div data-testid="studio-composer" className="w-full">{composer}</div> : null}
                {!creatingSkill && agent && suggestions.length > 0 ? (
                  <SuggestedQuestions questions={suggestions} onPick={(text) => void send(text)} />
                ) : null}
                {!creatingSkill && agent && onOpenThread ? (
                  <ContinueWhereYouLeftOff threads={recentChats} onOpen={onOpenThread} />
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-[18px] max-lg:gap-2.5">
                {olderCursor ? (
                  <Button type="button" variant="ghost" size="sm" className="h-auto min-h-11 self-center py-3 sm:min-h-0 sm:py-2"
                    disabled={loadingOlder || streaming || loadingThread} onClick={() => void loadOlderMessages()}>
                    {loadingOlder ? "Loading…" : "Load older messages"}
                  </Button>
                ) : null}
                {turns.map((turn, index) => (
                  <TurnView
                    key={turn.id}
                    turn={turn}
                    datavizThreadId={threadId}
                    onAsk={index === turns.length - 1 && !streaming ? askFollowUp : undefined}
                    agent={agent}
                    deepenable={
                      extended && turn.state === "done" && Boolean(turn.answer)
                    }
                    deepening={deepenTarget === turn.id}
                    onDeepen={deepen}
                    reconsiderDisabled={streaming}
                    onRetry={
                      index === turns.length - 1 && !streaming &&
                      (turn.state === "error" || turn.state === "cancelled") &&
                      (turn.origin === "reconsider" || retryRequest(turn))
                        ? retryFromTurn
                        : undefined
                    }
                    onFeedback={saveFeedback}
                    onAnswer={answer}
                    onReviewSkill={creatingSkill ? setSkillDraft : undefined}
                    onArtifactEvent={applyArtifactEvent}
                    onOpenArtifact={openArtifact}
                    onStop={index === turns.length - 1 && turn.state === "streaming" ? stop : undefined}
                  />
                ))}
              </div>
            )}
          </div>
          {behind && !empty ? (
            // M2: the reader scrolled away from the end; one tap goes back to it.
            <div className="pointer-events-none sticky bottom-3 flex shrink-0 justify-center">
              <button
                type="button"
                aria-label="Jump to latest"
                title="Jump to latest"
                onClick={jumpToLatest}
                className="pointer-events-auto flex size-10 items-center justify-center rounded-full border border-[var(--border-strong)] bg-surface text-foreground hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <ArrowDown aria-hidden="true" className="size-[18px]" />
              </button>
            </div>
          ) : null}
        </div>

        <ArtifactSidePanel part={artifactPart} scope={panelScope} onClose={() => setArtifactOpen(null)} />
        {inlineComposer ? null : (
          <div data-testid="studio-composer" className="w-full shrink-0 px-4 pb-3 max-lg:pb-4">
            {composer}
          </div>
        )}
      </div>
      {skillDraft ? (
        <SkillEditor
          initialDocument={skillDraft}
          onClose={() => setSkillDraft(null)}
        />
      ) : null}
      </div>
    </div>
  );
}

/**
 * L9 "Stopped" bar: a stopped or failed run says so in one line, with the
 * action that picks it up again.
 */
function RunEndBar({
  text,
  failed = false,
  action,
}: {
  text: string;
  failed?: boolean;
  action?: { label: string; onClick: () => void };
}) {
  const Icon = failed ? CircleAlert : CirclePause;
  return (
    <div role={failed ? "alert" : "status"} className="lakespace-chat-item flex min-h-8 items-center gap-2 rounded-lg bg-subtle py-[3px] ps-2.5 pe-1.5">
      <Icon aria-hidden="true" className={cn("size-[13px] shrink-0", failed ? "text-status-danger" : "text-muted-foreground")} />
      <span className="min-w-0 flex-1 type-caption break-words text-ink-secondary">{text}</span>
      {action ? (
        <Button type="button" variant="ghost" size="sm" onClick={action.onClick}>
          {failed ? <RotateCcw aria-hidden="true" /> : <Play aria-hidden="true" />}
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Shown where the role changed mid-turn. Work done under the previous role is
 * withdrawn, and earlier messages stay hidden because they belong to it.
 */
function RoleChangeNotice({ role }: { role: string }) {
  return (
    <div role="status" className="lakespace-chat-item flex items-center gap-3 type-caption text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-divider" />
      <span className="max-w-[80%] text-center">
        Role changed to <span className="type-caption-medium text-foreground">{role}</span>. Earlier messages
        are hidden because they belong to the previous role.
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-divider" />
    </div>
  );
}

const TurnView = memo(function TurnView({
  turn,
  onAsk,
  agent,
  deepenable,
  deepening,
  onDeepen,
  reconsiderDisabled,
  onRetry,
  onFeedback,
  onAnswer,
  onReviewSkill,
  onArtifactEvent,
  onOpenArtifact,
  datavizThreadId,
  onStop,
}: {
  turn: TranscriptTurn;
  /** Stop the run; set only while this turn streams. */
  onStop?: () => void;
  /** Apply an event a chart edit or save returned to this turn. */
  onArtifactEvent: (turnId: string, record: ArtifactEventRecord) => void;
  /** Open a chart draft of this turn in the artifact panel. */
  onOpenArtifact: (turnId: string, partId: string) => void;
  /** Ask a follow-up; set only for the latest finished turn. */
  onAsk?: (question: string) => void;
  agent: Agent;
  deepenable: boolean;
  deepening: boolean;
  onDeepen: (turn: TranscriptTurn) => Promise<void>;
  reconsiderDisabled: boolean;
  /** Send the same request again as a new turn; set only for the latest failed or stopped turn. */
  onRetry?: (turn: TranscriptTurn) => void;
  onFeedback: (turn: TranscriptTurn, feedback: AnswerFeedback) => Promise<void>;
  onAnswer: (turn: TranscriptTurn, part: HitlPart, body: HitlAnswerBody) => Promise<void>;
  onReviewSkill?: (document: string) => void;
  /** The stored thread, so the turn's results can be added to Dataviz. */
  datavizThreadId?: string | null;
}) {
  const running = turn.state === "streaming";
  const segments = useMemo(() => turnSegments(turn.run.parts), [turn.run.parts]);
  const signedInRole = useAuthStore((state) => state.auth.user?.activeRole ?? null);
  const role = turn.run.roleChangedTo ?? turn.run.role ?? signedInRole;
  const waiting = turn.run.parts.some((part) => part.type === "hitl_request" && part.status === "pending");
  const { label: meta, ms: elapsedMs } = useRunMeta(turn.state, running && waiting, turn.elapsedMs);
  const firstWork = segments.findIndex((segment) => segment.kind === "work");
  const lastWork = segments.reduce((found, segment, index) => (segment.kind === "work" ? index : found), -1);
  const starting = running && segments.every((segment) => segment.kind === "role_change");
  const draft =
    onReviewSkill && turn.state === "done"
      ? extractSkillDraft(turn.answer)
      : null;
  const runContext = useMemo(
    () => ({ database: agent.database_name ?? undefined }),
    [agent.database_name],
  );
  // The tools the turn used and the sources they cited, shown under the answer.
  const used = useMemo(() => {
    const content = contentFromParts(turn.run.parts);
    return {
      steps: stepsFromParts(turn.run.parts),
      citations: content.flatMap((item) => (item.type === "citation" ? [item.block] : [])),
    };
  }, [turn.run.parts]);
  const followUps = useMemo(
    () => followUpQuestions(turn.suggestions, toolChips(used.steps).chips),
    [turn.suggestions, used.steps],
  );
  const stored = Boolean(turn.messageId) && turn.state === "done";
  const artifacts = useMemo(
    () => artifactScope(turn.run.parts, {
      ready: stored,
      open: (partId) => onOpenArtifact(turn.id, partId),
      apply: (record) => onArtifactEvent(turn.id, record),
    }),
    [turn.run.parts, turn.id, stored, onOpenArtifact, onArtifactEvent],
  );

  return (
    <div className="flex flex-col gap-3 max-lg:gap-2.5">
      {turn.origin === "reconsider" ? (
        <div className="lakespace-chat-item flex items-center gap-2 type-body text-muted-foreground">
          <RefreshCcw aria-hidden="true" className="size-3.5" />
          <span>Reconsidering the previous answer</span>
        </div>
      ) : (
        <div className="lakespace-chat-item group/user relative flex flex-col items-end gap-1">
          <div className="max-w-[520px] rounded-[14px] bg-muted px-3.5 py-[9px] type-body text-foreground max-lg:max-w-[268px] max-lg:rounded-[18px] max-lg:py-2.5 max-lg:text-[15px] max-lg:leading-[21px] max-sm:max-w-[85%]">
            {turn.attachments?.length ? (
              <div className="mb-2 flex flex-wrap gap-1.5" aria-label="Attached files">
                {turn.attachments.map((item, index) => (
                  <span key={`${item.name}-${index}`} className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-shell bg-surface px-2 py-1 type-caption">
                    {item.mediaType.startsWith("image/") ? (
                      <ImageIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    ) : (
                      <FileText aria-hidden="true" className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">{item.name}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {turn.question ? <p className="break-words whitespace-pre-wrap">{turn.question}</p> : null}
          </div>
          {/* L4/L5 draw the bubble alone: on a pointer device the time and Copy
              appear under it on hover or focus without taking room. */}
          <div className="[@media(hover:hover)]:absolute [@media(hover:hover)]:top-full [@media(hover:hover)]:right-0 [@media(hover:hover)]:z-10 [@media(hover:hover)]:pt-0.5 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:transition-opacity [@media(hover:hover)]:group-hover/user:opacity-100 [@media(hover:hover)]:group-focus-within/user:opacity-100">
            <UserMessageFooter message={turn.question} createdAt={turn.questionCreatedAt} />
          </div>
        </div>
      )}

      {/* SPEC "Agent" head: a lake icon tile, the agent's name and how the run stands. */}
      <div className="lakespace-chat-item mt-1.5 flex h-6 items-center gap-2">
        <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md bg-tile-lake-bg text-tile-lake">
          <BrainCircuit className="size-3.5" />
        </span>
        <span className="truncate type-body-medium text-foreground">{agent.name}</span>
        {meta ? <span className="shrink-0 type-caption tabular-nums text-muted-foreground" data-testid="agent-run-meta">{meta}</span> : null}
      </div>
      <ArtifactProvider value={artifacts}>
      {segments.map((segment, index) =>
        segment.kind === "save" ? (
          <SaveSuggestion key={segment.id} part={segment.part} scope={artifacts} />
        ) : segment.kind === "artifact" ? (
          <div key={segment.id} className="lakespace-chat-item max-w-[420px]">
            <ArtifactChatCard
              artifactId={segment.part.artifact.artifact_id}
              kind={segment.part.artifact.kind}
              title={segment.part.artifact.title}
              meta={artifactCardMeta(segment.part.artifact)}
            />
          </div>
        ) : segment.kind === "role_change" ? (
          <RoleChangeNotice key={segment.id} role={segment.activeRole} />
        ) : segment.kind === "hitl" ? (
          <HitlRequest
            key={segment.id}
            part={segment.part}
            live={running}
            onAnswer={(part, body) => onAnswer(turn, part, body)}
          />
        ) : segment.kind === "work" ? (
          <RunTrace
            key={segment.id}
            steps={stepsFromParts(segment.parts)}
            running={running && index === lastWork}
            waiting={waiting}
            stopped={turn.state === "cancelled" && index === lastWork}
            role={role}
            onStop={index === lastWork ? onStop : undefined}
            thoughtMs={index === firstWork ? turn.thoughtMs : undefined}
          />
        ) : (
          <TurnContent
            key={segment.id}
            turn={turn}
            content={contentFromParts(segment.parts)}
            runContext={runContext}
            running={running && !waiting}
            datavizThreadId={datavizThreadId ?? null}
          />
        ),
      )}
      </ArtifactProvider>
      {starting ? <RunTrace steps={[]} running role={role} /> : null}


      {draft ? (
        <div>
          <Button variant="outline" onClick={() => onReviewSkill?.(draft)}>
            Review and save skill
          </Button>
        </div>
      ) : null}

      {turn.error && turn.state !== "error" ? (
        <div
          role="alert"
          className="lakespace-chat-item flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <X aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{turn.error}</span>
        </div>
      ) : null}

      {turn.state === "cancelled" ? (
        <RunEndBar
          text="Stopped before the answer finished."
          action={onRetry ? { label: "Continue", onClick: () => onRetry(turn) } : undefined}
        />
      ) : turn.state === "error" ? (
        <RunEndBar
          failed
          text={turn.error ?? "The run did not finish. Review its activity before retrying."}
          action={onRetry ? { label: "Retry", onClick: () => onRetry(turn) } : undefined}
        />
      ) : null}

      {!running ? (
        <AnswerSources steps={used.steps} citations={used.citations} evidence={turn.evidence} />
      ) : null}

      {!running && onAsk && followUps.length ? (
        <nav aria-label="Suggested follow-up questions" className="lakespace-chat-item flex flex-wrap gap-2">
          {followUps.map((question) => (
            <button
              key={question}
              type="button"
              className="inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-start type-body text-ink-secondary transition-colors hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
              onClick={() => onAsk(question)}
            >
              <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 break-words">{question}</span>
            </button>
          ))}
        </nav>
      ) : null}

      {!running && (turn.answer || turn.content.length > 0) ? (
        <AnswerFooter
          answer={turn.answer}
          model={turn.model}
          tokens={turn.tokens}
          inputTokens={turn.inputTokens}
          outputTokens={turn.outputTokens}
          feedback={turn.feedback}
          onFeedback={turn.messageId ? (feedback) => onFeedback(turn, feedback) : undefined}
          onReconsider={deepenable || deepening ? () => void onDeepen(turn) : undefined}
          reconsidering={deepening}
          reconsiderDisabled={reconsiderDisabled}
          elapsedMs={elapsedMs}
          steps={used.steps.length || undefined}
        />
      ) : null}

    </div>
  );
});


/** The client's daypart, re-read each minute so an open tab crosses noon or 18:00 on time. */
/** A greeting uses the first word of the preferred name: "Dwicky F." is greeted as "Dwicky". */
function greetingName(displayName?: string | null): string {
  return displayName?.trim().split(/\s+/)[0] ?? "";
}

function GreetingText({ displayName }: { displayName?: string | null }) {
  const daypart = useClientDaypart();
  const name = greetingName(displayName);
  return (
    <>
      {GREETING[daypart]}
      {name ? `, ${name}` : ""}
    </>
  );
}

function Greeting({ displayName }: { displayName?: string | null }) {
  const daypart = useClientDaypart();
  const name = greetingName(displayName);
  return (
    <div className="flex flex-col items-center gap-1 pt-6 pb-1 text-center">
      <h1 className="type-title-document text-balance text-foreground">
        {GREETING[daypart]}
        {name ? `, ${name}` : ""}
      </h1>
      <p className="type-body text-muted-foreground">What would you like to work on?</p>
    </div>
  );
}

function NoAgentState() {
  return (
    <div className="flex flex-col items-center gap-1 pt-6 text-center" role="status">
      <h1 className="type-title-document text-foreground">
        You have no agent yet
      </h1>
      <p className="max-w-lg type-body text-muted-foreground">
        LakeStudio chats through an agent. Create one, or ask an admin to share one with your role.
      </p>
      <Button asChild className="mt-4">
        <Link to="/agents">Go to Agents</Link>
      </Button>
    </div>
  );
}

function SuggestedQuestions({
  questions,
  onPick,
}: {
  questions: SuggestedQuestion[];
  onPick: (text: string) => void;
}) {
  const [allOpen, setAllOpen] = useState(false);
  const pick = (question: string) => {
    setAllOpen(false);
    onPick(question);
  };

  return (
    <>
      <section aria-labelledby="suggested-questions" className="flex w-full flex-col gap-2">
        <div className="flex h-5 items-center">
          <h2 id="suggested-questions" className="flex-1 type-caption text-muted-foreground">Suggested questions</h2>
          {questions.length > 4 ? (
            <button
              type="button"
              onClick={() => setAllOpen(true)}
              className="rounded-xs type-caption-medium text-lake hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              See all ({questions.length})
            </button>
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-x-2 gap-y-2.5 sm:grid-cols-2">
          {questions.slice(0, 4).map((item) => {
            const Icon = suggestionIcon(item);
            const source = suggestionSource(item);
            return (
              <button
                key={item.question}
                type="button"
                title={item.question}
                onClick={() => pick(item.question)}
                className="flex min-h-16 items-start gap-2.5 rounded-lg border border-border bg-surface p-3 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <Icon aria-hidden="true" className="mt-px size-[15px] shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-col gap-[3px]">
                  <span className="line-clamp-2 type-body text-foreground">{item.question}</span>
                  {source ? <span className="truncate type-caption text-muted-foreground">{source}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      {questions.length > 4 ? (
        <Dialog open={allOpen} onOpenChange={setAllOpen}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>Suggested questions</DialogTitle>
              <DialogDescription>Choose a question to start a chat.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-2 sm:grid-cols-2">
              {questions.map((item) => (
                <button
                  key={item.question}
                  type="button"
                  onClick={() => pick(item.question)}
                  className="rounded-lg border border-border bg-surface p-3 text-start type-body text-foreground transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {item.question}
                </button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

/** "edited 1 h ago", "edited yesterday", "edited Dec 4": when an artifact last changed (frame L1). */
function editedAgo(iso: string): string {
  const updated = new Date(iso);
  if (Number.isNaN(updated.getTime())) return "";
  const now = new Date();
  const elapsed = now.getTime() - updated.getTime();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (elapsed < 60_000) return "edited just now";
  if (elapsed < 3_600_000) return `edited ${Math.floor(elapsed / 60_000)} min ago`;
  if (updated.getTime() >= startOfToday) return `edited ${Math.floor(elapsed / 3_600_000)} h ago`;
  if (updated.getTime() >= startOfToday - 86_400_000) return "edited yesterday";
  return `edited ${updated.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

type ContinueItem =
  | { kind: "chat"; id: string; title: string; meta: string; at: number; thread: AgentThread }
  | { kind: "artifact"; id: string; title: string; meta: string; at: number; artifact: ArtifactListItem };

const CONTINUE_CARD =
  "flex h-[52px] min-w-0 items-center gap-2.5 rounded-lg border border-border bg-surface px-3 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/**
 * The three newest chats and artifacts as compact cards on the welcome page
 * (frame L1), newest first. An artifact opens on its own page.
 */
function ContinueWhereYouLeftOff({
  threads,
  onOpen,
}: {
  threads: AgentThread[];
  onOpen: (threadId: string) => void;
}) {
  const navigate = useNavigate();
  const artifacts = useQuery({
    queryKey: artifactKeys.list,
    queryFn: async ({ signal }) => (await studioArtifactsApi.list(signal)) ?? { artifacts: [] },
    retry: false,
  });
  const items: ContinueItem[] = [
    ...threads.map((thread): ContinueItem => ({
      kind: "chat",
      id: thread.thread_id,
      title: thread.title || "Untitled",
      meta: `Chat · ${relativeUpdatedAt(thread.updated_at)}`,
      at: Date.parse(thread.updated_at) || 0,
      thread,
    })),
    ...(artifacts.data?.artifacts ?? []).map((artifact): ContinueItem => ({
      kind: "artifact",
      id: artifact.artifact_id,
      title: artifact.title || "Untitled",
      meta: `${KIND_LOOK[artifact.kind].label} · ${editedAgo(artifact.updated_at)}`,
      at: Date.parse(artifact.updated_at) || 0,
      artifact,
    })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 3);
  if (items.length === 0) return null;

  return (
    <section aria-labelledby="continue-chats" className="flex w-full flex-col gap-2">
      <h2 id="continue-chats" className="type-caption text-muted-foreground">Continue where you left off</h2>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {items.map((item) => (
          <button
            key={`${item.kind}-${item.id}`}
            type="button"
            title={item.title}
            onClick={() =>
              item.kind === "chat"
                ? onOpen(item.id)
                : void navigate({ to: "/studio", search: { view: "artifacts", artifact: item.id } })
            }
            className={CONTINUE_CARD}
          >
            {item.kind === "chat" ? (
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-tile-lake-bg text-tile-lake">
                <MessageSquare aria-hidden="true" className="size-4" />
              </span>
            ) : (
              <KindTile kind={item.artifact.kind} />
            )}
            <span className="flex min-w-0 flex-col">
              <span className="truncate type-body-medium text-foreground">{item.title}</span>
              <span className="truncate type-caption text-muted-foreground">{item.meta}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

const LAST_ROLE_KEY = "lakespace.studio.last-role";

function storedRole(): string | null {
  try {
    return window.localStorage.getItem(LAST_ROLE_KEY);
  } catch {
    return null;
  }
}

/** The role the person last acknowledged in Studio: by dismissing the notice or by asking in it. */
function rememberRole(role: string | null) {
  if (!role) return;
  try {
    window.localStorage.setItem(LAST_ROLE_KEY, role);
  } catch {
    // Storage is unavailable in this browser; the notice then follows live switches only.
  }
}

/**
 * L1: after a role switch, the welcome page says that answers and suggestions
 * now follow the new role's data, until the person dismisses it or asks a
 * question in the new role. The acknowledged role is a per-browser convenience.
 */
function RoleSwitchNotice({ role }: { role: string | null }) {
  const [switchedTo, setSwitchedTo] = useState<string | null>(() => {
    const previous = storedRole();
    return role && previous && previous !== role ? role : null;
  });
  const [seenRole, setSeenRole] = useState(role);
  if (role !== seenRole) {
    setSeenRole(role);
    // The role can arrive after the first render; compare it with the
    // acknowledged role, or with the one shown before a live switch.
    const previous = seenRole ?? storedRole();
    if (role && previous && previous !== role) setSwitchedTo(role);
  }
  useEffect(() => {
    // The first role seen in this browser needs no notice.
    if (role && storedRole() === null) rememberRole(role);
  }, [role]);
  if (!switchedTo || switchedTo !== role) return null;
  return (
    <div role="status" className="flex min-h-8 w-full items-center gap-2 rounded-[9px] bg-status-info-bg px-3 py-1.5">
      <Info aria-hidden="true" className="size-3.5 shrink-0 text-status-info" />
      <p className="flex-1 type-caption text-ink-secondary">
        You switched to {role}. Answers and suggestions now use the data {role} can see.
      </p>
      <button
        type="button"
        onClick={() => {
          rememberRole(role);
          setSwitchedTo(null);
        }}
        className="rounded-xs type-caption-medium text-ink-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        Dismiss
      </button>
    </div>
  );
}

/**
 * The composer. It carries the agent picker, so the conversation's agent is
 * chosen where the question is asked rather than in the rail.
 */

function hasFiles(transfer: DataTransfer | null): boolean {
  return Boolean(transfer && Array.from(transfer.types).includes("Files"));
}

/** L3: the drop target over the transcript while files are dragged in. */
function DropOverlay({ count }: { count: number }) {
  return (
    <div
      aria-hidden="true"
      data-testid="chat-drop-overlay"
      className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-3 rounded-[11px] border-[1.5px] border-dashed border-lake bg-lake/[0.06]"
    >
      <span className="flex size-11 items-center justify-center rounded-xl border border-border bg-surface text-lake shadow-sm">
        <FileUp className="size-[22px]" />
      </span>
      <div className="flex flex-col items-center gap-1 px-4 text-center">
        <p className="type-title-section text-foreground">Drop to add to this chat</p>
        <p className="type-caption text-muted-foreground">
          Text, CSV, PDF or image files · up to {MAX_FILES} at a time
        </p>
      </div>
      <span className="flex h-6 items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 type-caption-medium text-ink-secondary shadow-sm">
        <FileUp className="size-3 text-lake" />
        {count === 1 ? "1 file" : `${count} files`}
      </span>
    </div>
  );
}
