/**
 * Client mirror of the frozen NOVA-61 T-A0 contract.
 * Sources: docs/specs/nova-61-agentic-assistant-design.md §2.1 and §4.
 * Keep these names in lockstep with the backend; the SSE parser and the UI
 * both depend on them.
 */

export type ToolCallStatus =
  /** Proposed with the call before it; it runs next (A3). */
  | "queued"
  | "pending"
  | "approved"
  | "denied"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export type ToolClassification =
  "read_only" | "session_change" | "destructive" | "denied";

export type ToolCallView = {
  tool_name: string;
  skill_name?: string | null;
  display_name?: string | null;
  /** Redacted SQL only. The backend guarantees this before the event is sent. */
  sql_preview: string;
  classification: ToolClassification;
  status: ToolCallStatus;
  /** Row count / affected / error text. Never rows. */
  result_summary?: string | null;
  error?: string | null;
  /** The model's short reason for the call ("gross and discounts"), redacted. */
  purpose?: string | null;
  /** What "Allow for this chat" would cover for this pending call (P9), when it is offered. */
  chat_sources?: string[] | null;
};

export type AssistantMessage = {
  message_id: string;
  /**
   * `activity` is a client-only role carrying the agentic trace (plan +
   * thinking steps). The backend never emits it.
   */
  role: "user" | "assistant" | "tool" | "activity";
  content: string;
  tool_call: ToolCallView | null;
  created_at: string;
};

/** The agentic phases a thinking frame can carry. */
export type ThinkingPhase = "plan" | "skill" | "act" | "observe" | "answer";

export type ThinkingStatus = "running" | "done";

export type PlanStep = {
  id: string;
  text: string;
  status: "pending" | "running" | "done";
};

/** A structured result grid emitted by a tool (Phase 12). Rows are redacted. */
export type TableBlock = {
  semantic_provenance_ref?: string;
  /** The query-producing tool, used to preserve artifact provenance. */
  tool_call_id?: string;
  title?: string;
  columns: string[];
  rows: (string | number | null)[][];
  /** True only when the engine stopped before the full result. */
  truncated?: boolean;
};

/** A chart block. `chart_spec` is a Vega-Lite v5 JSON string. */
export type ChartBlock = {
  tool_call_id: string;
  chart_spec: string;
  /** The viz-core worksheet and its computed presentation model, when the
   *  chart came from the viz engine; the Vega spec remains the fallback. */
  viz_spec?: Record<string, unknown> | null;
  presmodel?: import("../viz/types").PresModel | null;
  /** The query call whose result a separate chart tool drew. */
  source_tool_call_id?: string;
};

/** A source reference from semantic search. */
export type CitationBlock = {
  title?: string;
  source?: string;
  snippet?: string;
  /** A public web page; set only for web search sources (``source: "web"``). */
  url?: string;
};

export type ContentPosition = {
  /** Authored position in the final response, independent of arrival time. */
  content_index?: number;
  /** Stable identity for deltas belonging to the same content block. */
  content_id?: string;
};

export type WorkflowProvenance = {
  mission_id: string | null;
  run_id: string | null;
  root_run_id: string | null;
};

export type AssistantEvent = (
  | { type: "mission_updated"; mission: Record<string, unknown> }
  | {
      type: "mission_continuation";
      continuation: {
        mode: "continue" | "new" | "none";
        reason: string;
        mission_id?: string | null;
      };
    }
  | {
      type: "evidence_health" | "evidence_envelope";
      tool_call_id: string;
      tool_name?: string;
      payload: unknown;
      workflow?: WorkflowProvenance;
      workflow_provenance?: WorkflowProvenance;
    }
  | {
      type: "role_changed";
      active_role: string;
      security_context_version: number;
    }
  | ({ type: "text_delta"; text: string } & ContentPosition)
  | ({ type: "dashboard"; payload: import("../viz/types").DashboardArtifactBlock } & ContentPosition)
  | ({ type: "ui"; payload: Omit<import('../studio/runtime/components/block').UiBlock, 'program'> } & ContentPosition)
  | ({ type: "ui_delta"; text: string; replace?: true } & ContentPosition)
  | {
      type: "thinking";
      phase: ThinkingPhase;
      text: string;
      status: ThinkingStatus;
    }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "tool_call"; payload: ToolCallView & { tool_call_id: string } }
  | {
      type: "tool_progress";
      tool_call_id: string;
      stage: string;
      text: string;
      sql_preview?: string;
    }
  | { type: "tool_status"; tool_call_id: string; status: ToolCallStatus }
  | ({
      type: "table";
      payload: TableBlock & { tool_call_id?: string };
    } & ContentPosition)
  | ({ type: "chart"; payload: ChartBlock } & ContentPosition)
  /** A registry component: a native chart, KPI tiles or a map. */
  | ({
      type: "component";
      block: import("../studio/runtime/components/block").ComponentBlock;
    } & ContentPosition)
  | ({ type: "citation"; payload: CitationBlock } & ContentPosition)
  /** Catalog-bound follow-up questions offered after a Studio answer. */
  | { type: "suggestions"; suggestions: string[] }
  | {
      type: "content_block_done";
      content_index: number;
      content_id: string;
    }
  | ({ type: "guard" } & import("../agents/api").GuardDecision)
  | {
      type: "dashboard_changed";
      tool_call_id: string;
      dashboard_id: string;
      revision: number;
      created?: boolean;
      published?: boolean;
    }
  | {
      /**
       * A Studio artifact (sheet, doc, deck) the assistant made, or changed
       * with changes waiting for review. Shown as a card in the answer.
       */
      type: "studio_artifact";
      tool_call_id: string;
      artifact_id: string;
      kind: "sheet" | "doc" | "slides" | "canvas" | "whiteboard" | "chart";
      title: string;
      revision: number;
      pending_changes: number;
      action: "created" | "proposed";
      run_id?: string;
    }
  | {
      /** A native dashboard change Astro proposes; saved only on dashboard_changed. */
      type: "dashboard_activity";
      tool_call_id: string;
      dashboard_id: string;
      action: "add" | "change" | "move" | "remove" | "arrange" | "filter" | "data" | "publish";
      widget_ids: string[];
      page_id?: string;
    }
  | {
      /** A failed call ran again (A3b); the failed card says so. */
      type: "tool_retry";
      failed_tool_call_id: string;
      tool_call_id: string;
      purpose?: string;
    }
  | {
      /** The conversation got its summary title while the turn ran (A2). */
      type: "thread_title";
      thread_id: string;
      title: string;
    }
  | {
      type: "tool_detail";
      tool_call_id: string;
      /** What the tool did. Already redacted by the backend. */
      text: string;
    }
  | {
      type: "done";
      message_id: string;
      finish_reason: string;
      /** Total tokens the turn spent, when the provider reported any. */
      total_tokens?: number;
      prompt_tokens?: number;
      completion_tokens?: number;
      /** Where the answer's facts came from; absent for a general answer. */
      source?: AnswerSource;
      /** What the turn ended as, decided by LakeSpace from the turn's facts. */
      outcome?: TurnOutcome;
    }
  | { type: "error"; code: string; message: string }
  | { type: "ping" }
  | {
      type: "client_action";
      capability: string;
      args: Record<string, unknown>;
      correlation_id: string;
      surface_id?: string;
    }
) & {
  /** Stable identity shared by every event in one turn. */
  run_id?: string;
  /** Monotonic event position within the run, used for deduplication. */
  sequence?: number | string;
};

/** UI intent: what the user chose in the card, before the read-only gate. */
export type ConsentDecision = "approve" | "deny";

/** Wire enum frozen in spec §6.1. The backend rejects `approve`/`deny`. */
export type ConsentDecisionPayload = "allow_once" | "deny";

/** Outcome of a turn, so the transcript can mark a cancelled partial answer. */
export type TurnState = "streaming" | "done" | "cancelled" | "error";

/** The kind of source an answer was built from; only governed ones are trusted. */
export type AnswerSource = {
  kind: "semantic_view" | "glossary" | "query" | "catalog" | "guide";
  trusted: boolean;
};

const SOURCE_KINDS = new Set(["semantic_view", "glossary", "query", "catalog", "guide"]);

/**
 * What a turn ended as (`run.finished.outcome`, schema version 1). `finish_reason`
 * still says how the loop stopped; this says what the person got, with a reason
 * code. Mirrors `backend/app/modules/assistant/turn_outcome.py`.
 */
export type TurnOutcomeKind =
  | "answer"
  | "refuse"
  | "limitation"
  | "clarify"
  | "action_done"
  | "action_failed"
  | "error"
  | "cancelled";

export type TurnOutcome = {
  schema_version: 1;
  kind: TurnOutcomeKind;
  reason: string;
  /** `facts`: LakeSpace's state decided it; `model_label`: the model's checked label; `unverified`: nothing decided it. */
  basis: "facts" | "model_label" | "unverified";
  evidence_ids: string[];
  claims: {
    text: string;
    value: number | null;
    evidence_id: string | null;
    column: string | null;
    kind: "figure" | "derived" | "hypothesis";
    supported: boolean;
  }[];
  alternatives_shown: boolean;
  hitl: { kind: string; status: string }[];
  action_receipts: string[];
  finish_reason: string;
};

const OUTCOME_KINDS = new Set<string>([
  "answer", "refuse", "limitation", "clarify", "action_done", "action_failed", "error", "cancelled",
]);

/** A server outcome, or `undefined` for a turn without one (older servers and stored turns). */
export function turnOutcome(value: unknown): TurnOutcome | undefined {
  if (!value || typeof value !== "object") return undefined;
  const outcome = value as Partial<TurnOutcome>;
  return outcome.schema_version === 1 && typeof outcome.kind === "string" && OUTCOME_KINDS.has(outcome.kind)
    && typeof outcome.reason === "string" && typeof outcome.finish_reason === "string"
    ? (outcome as TurnOutcome)
    : undefined;
}

export function answerSource(value: unknown): AnswerSource | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kind, trusted } = value as { kind?: unknown; trusted?: unknown };
  return typeof kind === "string" && SOURCE_KINDS.has(kind)
    ? { kind: kind as AnswerSource["kind"], trusted: trusted === true }
    : undefined;
}
