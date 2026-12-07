import { useCallback, useState } from "react";
import type { AttachedQuery } from "./query-attach";
import type { UiBlock } from "@/features/studio/runtime/components/block";
import type {
  AssistantEvent,
  AssistantMessage,
  ChartBlock,
  CitationBlock,
  PlanStep,
  TableBlock,
  ThinkingPhase,
  ThinkingStatus,
  ToolCallView,
  TurnState,
} from "./types";
import { answerSource, type AnswerSource } from "./types";
import { parseComponentBlock, type ComponentBlock } from "../studio/runtime/components/block";

/** One observed agentic step, kept so the block renders the whole trace. */
export type ActivityStep = {
  key: string;
  phase: ThinkingPhase;
  text: string;
  status: ThinkingStatus;
  /** What the step did, when the backend sent a detail for it. */
  detail?: string;
};

export type TranscriptMessage = AssistantMessage & {
  turn_state?: TurnState;
  /** Client-side correlation for tool_status. Not part of the wire shape. */
  tool_call_id?: string;
  /**
   * Client-side only: the agentic trace for a turn (plan + thinking steps), on
   * a message with `role: 'activity'`. Never part of the wire contract.
   */
  activity_steps?: ActivityStep[];
  activity_plan?: PlanStep[];
  /**
   * Client-side only: queries attached to a user message. `content` carries the
   * serialized prompt the model received (attachment preamble + typed text);
   * these let the bubble render the attachments as cards and show only the text
   * the user actually typed. Absent on a transcript restored from the server,
   * where the wire text is all that is available.
   */
  attachments?: AttachedQuery[];
  /** The user's typed text without the attachment preamble. */
  display_text?: string;
  /** Names of files the person attached to this message. */
  file_names?: string[];
  /**
   * Structured content blocks (Phase 12): result grids and charts emitted by a
   * tool. Client-side only; the backend stores those events in the thread as
   * part of the assistant message, so a restored transcript shows the text.
   */
  blocks?: TranscriptBlock[];
  /** Follow-up questions offered after the answer. */
  suggestions?: string[];
  /** The caller's like or dislike of a stored answer (P8b). */
  feedback?: "like" | "dislike" | null;
  /** Where the answer came from, shown as a quiet label under it. */
  source?: AnswerSource;
  /**
   * Client-side clock (ms): a tool call from running to its end, and the
   * thinking block from its first step until a tool or the answer starts.
   * The panel shows these as "1.8 s" and "Thought for 12 s".
   */
  started_at?: number;
  ended_at?: number;
  /** The latest progress line of a running tool ("Scanning 1.2M of 3.1M rows"). */
  progress?: string;
  /** A failed call that Astro ran again (A3b): the new call's reason, when it gave one. */
  retried?: { purpose?: string };
};

/** A structured content block attached to an assistant message. */
export type TranscriptBlock =
  | { kind: "table"; block: TableBlock }
  | { kind: "chart"; block: ChartBlock }
  | { kind: "component"; block: ComponentBlock }
  | { kind: "citation"; block: CitationBlock }
  | {
      /** An interactive answer (Intelligence UI); its program streams in. */
      kind: "ui";
      id: string;
      block: UiBlock;
      complete: boolean;
    };

/**
 * A stored message as the panel shows it: its result tables, charts,
 * citations and interactive blocks come back from the recorded trace.
 */
export function restoredMessage(message: {
  message_id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  created_at: string;
  steps?: Record<string, unknown>[];
  attachments?: { name: string }[];
  feedback?: "like" | "dislike" | null;
}): TranscriptMessage {
  const blocks: TranscriptBlock[] = [];
  let source: AnswerSource | undefined;
  for (const step of message.role === "assistant" ? message.steps ?? [] : []) {
    if (step.kind === "answer") source = answerSource(step.source) ?? source;
    if (step.kind === "table" && Array.isArray(step.columns)) {
      blocks.push({ kind: "table", block: {
        tool_call_id: step.tool_call_id as string | undefined,
        title: step.title as string | undefined,
        columns: step.columns as string[],
        rows: (step.rows ?? []) as unknown[][],
        truncated: step.truncated === true || undefined,
      } as TableBlock });
    } else if (step.kind === "chart" && step.chart_spec) {
      blocks.push({ kind: "chart", block: {
        tool_call_id: step.tool_call_id,
        chart_spec: step.chart_spec,
        viz_spec: step.viz_spec ?? null,
        presmodel: step.presmodel ?? null,
        ...(typeof step.source_tool_call_id === "string" && step.source_tool_call_id
          ? { source_tool_call_id: step.source_tool_call_id }
          : {}),
      } as ChartBlock });
    } else if (step.kind === "component") {
      // A component the registry no longer draws is left out, not guessed.
      const block = parseComponentBlock(step);
      if (block) blocks.push({ kind: "component", block });
    } else if (step.kind === "citation" && Array.isArray(step.citations)) {
      for (const citation of step.citations as CitationBlock[]) {
        blocks.push({ kind: "citation", block: citation });
      }
    } else if (step.kind === "ui" && typeof step.content_id === "string") {
      blocks.push({
        kind: "ui", id: step.content_id, block: step as unknown as UiBlock, complete: true,
      });
    }
  }
  return {
    message_id: message.message_id,
    role: message.role,
    content: message.content,
    tool_call: null,
    created_at: message.created_at,
    turn_state: "done",
    ...(blocks.length ? { blocks } : {}),
    ...(source ? { source } : {}),
    ...(message.role === "assistant" && message.feedback ? { feedback: message.feedback } : {}),
    ...(message.role === "user" && message.attachments?.length
      ? { file_names: message.attachments.map((item) => item.name) }
      : {}),
  };
}

let localId = 0;
function nextLocalId(prefix: string) {
  localId += 1;
  return `${prefix}-${localId}`;
}

type Action =
  | {
      type: "user_message";
      content: string;
      attachments?: AttachedQuery[];
      displayText?: string;
      fileNames?: string[];
    }
  | { type: "event"; event: AssistantEvent }
  | { type: "cancelled" }
  | { type: "reset" };

function appendAssistantText(
  messages: TranscriptMessage[],
  text: string,
): TranscriptMessage[] {
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && last.turn_state === "streaming") {
    return [
      ...messages.slice(0, -1),
      { ...last, content: last.content + text },
    ];
  }
  return [
    ...messages,
    {
      message_id: nextLocalId("assistant"),
      role: "assistant",
      content: text,
      tool_call: null,
      created_at: new Date().toISOString(),
      turn_state: "streaming",
    },
  ];
}

/** Follow-ups belong to the answer they follow, whether it is still streaming or not. */
function attachSuggestions(
  messages: TranscriptMessage[],
  suggestions: string[],
): TranscriptMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") break;
    if (message.role === "assistant") {
      return [
        ...messages.slice(0, index),
        { ...message, suggestions },
        ...messages.slice(index + 1),
      ];
    }
  }
  return messages;
}

function appendBlock(
  messages: TranscriptMessage[],
  block: TranscriptBlock,
): TranscriptMessage[] {
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && last.turn_state === "streaming") {
    return [
      ...messages.slice(0, -1),
      { ...last, blocks: [...(last.blocks ?? []), block] },
    ];
  }
  return [
    ...messages,
    {
      message_id: nextLocalId("assistant"),
      role: "assistant",
      content: "",
      tool_call: null,
      created_at: new Date().toISOString(),
      turn_state: "streaming",
      blocks: [block],
    },
  ];
}

/** Change one streaming interactive block of the current answer. */
function updateUiBlock(
  messages: TranscriptMessage[],
  contentId: string | undefined,
  change: (item: Extract<TranscriptBlock, { kind: "ui" }>) => Extract<TranscriptBlock, { kind: "ui" }>,
): TranscriptMessage[] {
  if (!contentId) return messages;
  return messages.map((message) =>
    message.role === "assistant" && message.blocks?.some(
      (item) => item.kind === "ui" && item.id === contentId,
    )
      ? {
          ...message,
          blocks: message.blocks.map((item) =>
            item.kind === "ui" && item.id === contentId ? change(item) : item,
          ),
        }
      : message,
  );
}

function upsertToolCall(
  messages: TranscriptMessage[],
  toolCallId: string,
  view: ToolCallView,
): TranscriptMessage[] {
  const index = messages.findIndex(
    (message) => message.tool_call_id === toolCallId,
  );
  if (index === -1) {
    return [
      ...endThinking(messages),
      {
        message_id: `tool-${toolCallId}`,
        role: "tool",
        content: "",
        tool_call: view,
        tool_call_id: toolCallId,
        created_at: new Date().toISOString(),
        ...toolClock({}, view.status),
      },
    ];
  }
  return [
    ...messages.slice(0, index),
    { ...messages[index], tool_call: view, ...toolClock(messages[index], view.status) },
    ...messages.slice(index + 1),
  ];
}

const TOOL_END: ToolCallView["status"][] = ["done", "failed", "cancelled", "denied"];

/** A call's clock starts when it runs (not while it waits for approval) and stops at its end. */
function toolClock(
  message: Pick<TranscriptMessage, "started_at" | "ended_at">,
  status: ToolCallView["status"],
): Pick<TranscriptMessage, "started_at" | "ended_at"> {
  const now = Date.now();
  if (status === "running" || status === "approved")
    return { started_at: message.started_at ?? now, ended_at: undefined };
  if (TOOL_END.includes(status))
    return message.started_at !== undefined
      ? { started_at: message.started_at, ended_at: message.ended_at ?? now }
      : {};
  return {};
}

/** The thinking block folds to "Thought for N s" once a tool or the answer starts. */
function endThinking(messages: TranscriptMessage[]): TranscriptMessage[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "user") break;
    if (message.role === "activity") {
      if (message.ended_at !== undefined) return messages;
      return [
        ...messages.slice(0, i),
        { ...message, ended_at: Date.now() },
        ...messages.slice(i + 1),
      ];
    }
  }
  return messages;
}

function applyToolStatus(
  messages: TranscriptMessage[],
  toolCallId: string,
  status: ToolCallView["status"],
): TranscriptMessage[] {
  return messages.map((message) =>
    message.tool_call_id === toolCallId && message.tool_call
      ? { ...message, tool_call: { ...message.tool_call, status }, ...toolClock(message, status) }
      : message,
  );
}

// A new user message starts a new activity block; later frames update that block.
function upsertActivity(
  state: TranscriptMessage[],
  update: (
    steps: ActivityStep[],
    plan: PlanStep[],
  ) => Partial<TranscriptMessage>,
): TranscriptMessage[] {
  let index = -1;
  for (let i = state.length - 1; i >= 0; i -= 1) {
    if (state[i].role === "user") break;
    if (state[i].role === "activity") {
      index = i;
      break;
    }
  }
  if (index === -1) {
    const block: TranscriptMessage = {
      message_id: nextLocalId("activity"),
      role: "activity",
      content: "",
      tool_call: null,
      created_at: new Date().toISOString(),
      activity_steps: [],
      activity_plan: [],
      started_at: Date.now(),
      ...update([], []),
    };
    return [...state, block];
  }
  const current = state[index];
  return [
    ...state.slice(0, index),
    {
      ...current,
      ...update(current.activity_steps ?? [], current.activity_plan ?? []),
    },
    ...state.slice(index + 1),
  ];
}

function settleActivity(message: TranscriptMessage): TranscriptMessage {
  // A call still queued when the turn ends never ran.
  if (message.tool_call?.status === "queued")
    return { ...message, tool_call: { ...message.tool_call, status: "cancelled" } };
  if (message.role !== "activity") return message;
  return {
    ...message,
    ended_at: message.ended_at ?? Date.now(),
    activity_steps: message.activity_steps?.map((step) =>
      step.status === "running" ? { ...step, status: "done" } : step,
    ),
    activity_plan: message.activity_plan?.map((step) =>
      step.status === "pending" || step.status === "running"
        ? { ...step, status: "done" }
        : step,
    ),
  };
}

function applyEvent(
  state: TranscriptMessage[],
  event: AssistantEvent,
): TranscriptMessage[] {
  switch (event.type) {
    case "dashboard":
      return appendAssistantText(state, `\n[Open dashboard](/studio?view=artifacts&item=${event.payload.artifact_id})\n`);
    case "ui":
      if (!event.content_id) return state;
      return appendBlock(state, {
        kind: "ui",
        id: event.content_id,
        block: { ...event.payload, program: "" },
        complete: false,
      });
    case "ui_delta":
      return updateUiBlock(state, event.content_id, (item) => ({
        ...item,
        // ``replace`` empties a page that turned out not to be the answer.
        block: {
          ...item.block,
          program: ((event.replace ? "" : item.block.program) + event.text).slice(0, 64000),
        },
      }));
    case "mission_updated":
    case "mission_continuation":
    case "evidence_health":
    case "evidence_envelope":
    case "guard":
      // Guard decisions are shown in Studio's step rail and recorded on the trace.
      return state;
    case "role_changed":
      return [];
    case "text_delta":
      return appendAssistantText(endThinking(state), event.text);
    case "thinking":
      return upsertActivity(state, (steps) => ({
        activity_steps: [
          ...steps,
          {
            key: nextLocalId("step"),
            phase: event.phase,
            text: event.text,
            status: event.status,
          },
        ],
      }));
    case "plan":
      return upsertActivity(state, () => ({ activity_plan: event.steps }));
    case "tool_call":
      return upsertToolCall(state, event.payload.tool_call_id, {
        tool_name: event.payload.tool_name,
        sql_preview: event.payload.sql_preview,
        classification: event.payload.classification,
        status: event.payload.status,
        result_summary: event.payload.result_summary,
        error: event.payload.error,
        purpose: event.payload.purpose ?? null,
        ...(event.payload.chat_sources ? { chat_sources: event.payload.chat_sources } : {}),
      });
    case "tool_progress":
      return upsertToolCall(state, event.tool_call_id, {
        tool_name:
          state.find((message) => message.tool_call_id === event.tool_call_id)
            ?.tool_call?.tool_name ?? "tool",
        sql_preview:
          event.sql_preview ??
          state.find((message) => message.tool_call_id === event.tool_call_id)
            ?.tool_call?.sql_preview ??
          "",
        classification:
          state.find((message) => message.tool_call_id === event.tool_call_id)
            ?.tool_call?.classification ?? "read_only",
        status: event.stage.endsWith("completed") ? "done" : "running",
        result_summary: event.text,
        purpose:
          state.find((message) => message.tool_call_id === event.tool_call_id)
            ?.tool_call?.purpose ?? null,
      }).map((message) =>
        message.tool_call_id === event.tool_call_id ? { ...message, progress: event.text } : message,
      );
    case "tool_status":
      return applyToolStatus(state, event.tool_call_id, event.status);
    case "tool_retry":
      return state.map((message) =>
        message.tool_call_id === event.failed_tool_call_id
          ? { ...message, retried: event.purpose ? { purpose: event.purpose } : {} }
          : message,
      );
    case "thread_title":
      // The panel header reads the title from the thread list it refreshes.
      return state;
    case "table":
      return appendBlock(state, { kind: "table", block: event.payload });
    case "chart":
      return appendBlock(state, { kind: "chart", block: event.payload });
    case "component":
      return appendBlock(state, { kind: "component", block: event.block });
    case "citation":
      return appendBlock(state, { kind: "citation", block: event.payload });
    case "suggestions":
      return attachSuggestions(state, event.suggestions);
    case "tool_detail":
      // What a tool did, for the reader who opens its step. Recorded on the
      // matching tool activity step so the panel can show it.
      return upsertActivity(state, (steps) => ({
        activity_steps: steps.map((step) =>
          step.key === event.tool_call_id
            ? { ...step, detail: event.text }
            : step,
        ),
      }));
    case "content_block_done":
      return updateUiBlock(state, event.content_id, (item) => ({ ...item, complete: true }));
    case "done":
      return state.map((message) => {
        if (
          message.role === "assistant" &&
          message.turn_state === "streaming"
        ) {
          return {
            ...message,
            message_id: event.message_id,
            turn_state: "done",
            ...(event.source ? { source: event.source } : {}),
          };
        }
        return settleActivity(message);
      });
    case "error":
      return [
        ...state.map(settleActivity),
        {
          message_id: nextLocalId("error"),
          role: "assistant",
          content: event.message,
          tool_call: null,
          created_at: new Date().toISOString(),
          turn_state: "error",
        },
      ];
    // Dashboard changes and Astro's pointer are handled by the dashboard page.
    case "ping":
    case "client_action":
    case "dashboard_changed":
    case "dashboard_activity":
    case "studio_artifact":
      return state;
  }
}

export function transcriptReducer(
  state: TranscriptMessage[],
  action: Action,
): TranscriptMessage[] {
  switch (action.type) {
    case "user_message":
      return [
        ...state,
        {
          message_id: nextLocalId("user"),
          role: "user",
          content: action.content,
          tool_call: null,
          created_at: new Date().toISOString(),
          attachments: action.attachments,
          display_text: action.displayText,
          ...(action.fileNames?.length ? { file_names: action.fileNames } : {}),
        },
      ];
    case "event":
      return applyEvent(state, action.event);
    case "cancelled":
      return state.map((message) => {
        const settled = settleActivity(message);
        return settled.turn_state === "streaming"
          ? { ...settled, turn_state: "cancelled" }
          : settled;
      });
    case "reset":
      return [];
  }
}

export function useAssistantTranscript() {
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);

  const addUserMessage = useCallback(
    (
      content: string,
      attachments?: AttachedQuery[],
      displayText?: string,
      fileNames?: string[],
    ) =>
      setMessages((prev) =>
        transcriptReducer(prev, {
          type: "user_message",
          content,
          attachments,
          displayText,
          fileNames,
        }),
      ),
    [],
  );
  const applyEvent = useCallback(
    (event: AssistantEvent) =>
      setMessages((prev) => transcriptReducer(prev, { type: "event", event })),
    [],
  );
  const markCancelled = useCallback(
    () => setMessages((prev) => transcriptReducer(prev, { type: "cancelled" })),
    [],
  );
  const reset = useCallback(
    () => setMessages((prev) => transcriptReducer(prev, { type: "reset" })),
    [],
  );
  const replace = useCallback(
    (next: TranscriptMessage[]) => setMessages(next),
    [],
  );

  return {
    messages,
    addUserMessage,
    applyEvent,
    markCancelled,
    reset,
    replace,
  };
}
