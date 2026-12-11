import type { AccessRefusal } from "../access-denied-card";
/**
 * Studio stream protocol v2 (server → Studio chat).
 *
 * Every event carries the run's `run_id` and a monotonic `seq`. Parts open
 * with `part.start`, grow with `part.delta`, and seal with `part.end`; tools
 * report through `tool.status`. The server contract lives in
 * `backend/app/modules/assistant/events_v2.py`.
 *
 * Nested payloads (a tool call, a table, a chart, a guard decision, …) keep
 * the shapes the v1 parser already validates, so this parser delegates to it
 * rather than repeating those checks.
 */
import { parseAssistantEvent } from "@/features/assistant/events";
import type {
  AssistantEvent,
  ChartBlock,
  CitationBlock,
  TableBlock,
  ThinkingPhase,
  ToolCallStatus,
  ToolCallView,
  TurnOutcome,
} from "@/features/assistant/types";
import type { GuardDecision } from "@/features/agents/api";
import type { DashboardArtifactBlock } from "@/features/viz/types";
import type { UiBlock } from "./components/block";
import { hitlStatus, parseHitlRequest } from "./hitl/parse";
import { parseCapability, parseDraft, parseSaved } from "./artifacts/parse";
import type { ArtifactDraft, ArtifactSaved, SaveCapability } from "./artifacts/types";
import { parseComponentBlock, type ComponentBlock } from "./components/block";
import type { HitlKind, HitlRequestSpec, HitlStatus } from "./hitl/types";

export const PROTOCOL_VERSION = 2;

type Envelope = { run_id?: string; seq: number };

/**
 * Who wrote a reasoning part: `lakespace` = LakeSpace's own phase label, `model` = the
 * provider's reasoning summary (streams while the model call runs),
 * `narration` = what the model said before calling a tool.
 */
export type ReasoningSource = "lakespace" | "model" | "narration";

/** The answer text was sent after its figures were checked (`adjusted`: some were removed). */
export type TextVerification = "verified" | "adjusted";

const SOURCES = new Set<ReasoningSource>(["lakespace", "model", "narration"]);

export type PartStartFields =
  | { type: "reasoning"; source: ReasoningSource; phase?: ThinkingPhase; text: string; planSteps?: number }
  | { type: "text"; contentIndex?: number; contentId?: string; verification?: TextVerification }
  | {
      type: "tool";
      toolCallId: string;
      toolName: string;
      /** The Mission run that made the call, when it is not this run. */
      originRunId?: string;
      skillName?: string;
      /** A plain label for a tool whose identifier is opaque (an MCP tool). */
      displayName?: string;
      classification?: ToolCallView["classification"];
    }
  | { type: "guard"; decision: GuardDecision }
  | {
      type: "hitl_request";
      /** The server's id for the request; answers are posted to it. */
      requestId: string;
      kind: HitlKind;
      /** The tool part an approval decides. */
      toolPartId?: string;
    }
  | { type: "table"; block: TableBlock & { tool_call_id?: string }; contentIndex?: number; contentId?: string }
  | { type: "chart"; block: ChartBlock; contentIndex?: number; contentId?: string }
  | { type: "component"; block: ComponentBlock; contentIndex?: number; contentId?: string }
  | { type: "citation"; block: CitationBlock; contentIndex?: number; contentId?: string }
  | { type: "dashboard"; block: DashboardArtifactBlock; contentIndex?: number; contentId?: string }
  | { type: "ui"; block: Omit<UiBlock, "program">; contentIndex?: number; contentId?: string };

export type PartEndState = "done" | "error" | "cancelled";

export type StudioEvent = Envelope &
  (
    | { type: "run.started"; role: string; protocolVersion: number }
    | ({ type: "part.start"; partId: string } & { part: PartStartFields })
    | { type: "part.delta"; partId: string; text: string; replace: boolean }
    | { type: "part.end"; partId: string; state: PartEndState; final?: string }
    | {
        type: "tool.status";
        partId: string;
        status: ToolCallStatus;
        preview?: string;
        progress?: { stage: string; text: string };
        detail?: string;
        /** Why a failed call failed: one short, redacted line. */
        reason?: string;
        /** The table the active role could not read (L9 access card). */
        access?: AccessRefusal;
        evidence?: Record<string, unknown>;
        /** How long the call ran, sent with its terminal status. */
        durationMs?: number;
      }
    | {
        type: "tool.evidence";
        partId: string;
        event: Extract<AssistantEvent, { type: "evidence_health" | "evidence_envelope" }>;
      }
    | {
        type: "input.required";
        partId: string;
        requestId: string;
        request: HitlRequestSpec;
        /** ISO time after which the server stops waiting. */
        expiresAt?: string;
      }
    | {
        type: "input.resolved";
        partId: string;
        status: Exclude<HitlStatus, "pending">;
        summary: string;
        answer?: Record<string, unknown>;
      }
    /** A chart draft the person may edit or save; a later one on the same part is a new revision. */
    | { type: "artifact.draft"; partId: string; draft: ArtifactDraft }
    /** The turn's one suggestion to save its chart drafts, or why the active role cannot. */
    | {
        type: "save.suggested";
        partId: string;
        draftRefs: string[];
        capability: SaveCapability;
        reasonCode: string;
        message: string;
      }
    /** A draft was saved to a dashboard (after the turn, by the person). */
    | { type: "artifact.saved"; partId: string; draftRef: string; saved: ArtifactSaved; suggestionPartId?: string }
    | { type: "role.changed"; activeRole: string }
    | {
        type: "run.finished";
        messageId: string;
        finishReason: string;
        totalTokens?: number;
        promptTokens?: number;
        completionTokens?: number;
        /** What the turn ended as; absent from servers and stored turns before it. */
        outcome?: TurnOutcome;
      }
    | { type: "run.error"; code: string; message: string }
    | { type: "ping" }
    /** A side-effect event with its established v1 payload (suggestions, Missions, dashboards). */
    | { type: "aux"; event: AssistantEvent }
  );

const AUX = new Set([
  "suggestions",
  "mission_updated",
  "mission_continuation",
  "dashboard_changed",
  "dashboard_activity",
  "studio_artifact",
  "client_action",
]);

const PART_TYPES = new Set([
  "reasoning", "text", "tool", "guard", "hitl_request", "table", "chart", "component", "citation", "dashboard", "ui",
]);
const HITL_KINDS = new Set(["approval", "question", "form", "choice"]);

const END_STATES = new Set(["done", "error", "cancelled"]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function position(data: Record<string, unknown>): { contentIndex?: number; contentId?: string } {
  return {
    ...(Number.isInteger(data.content_index) ? { contentIndex: data.content_index as number } : {}),
    ...(typeof data.content_id === "string" ? { contentId: data.content_id } : {}),
  };
}

function nested<T extends AssistantEvent["type"]>(
  name: T,
  payload: unknown,
): Extract<AssistantEvent, { type: T }> | null {
  const event = parseAssistantEvent(name, JSON.stringify(payload ?? {}));
  return event && event.type === name ? (event as Extract<AssistantEvent, { type: T }>) : null;
}

function partStart(data: Record<string, unknown>): PartStartFields | null {
  const type = data.type;
  if (typeof type !== "string" || !PART_TYPES.has(type)) return null;
  switch (type) {
    case "reasoning":
      return typeof data.text === "string"
        ? {
            type,
            source: SOURCES.has(data.source as ReasoningSource) ? (data.source as ReasoningSource) : "lakespace",
            text: data.text,
            ...(typeof data.phase === "string" ? { phase: data.phase as ThinkingPhase } : {}),
            ...(typeof data.plan_steps === "number" ? { planSteps: data.plan_steps } : {}),
          }
        : null;
    case "text":
      return {
        type,
        ...position(data),
        ...(data.verification === "verified" || data.verification === "adjusted"
          ? { verification: data.verification }
          : {}),
      };
    case "tool":
      return typeof data.tool_call_id === "string" && typeof data.tool_name === "string"
        ? {
            type,
            toolCallId: data.tool_call_id,
            toolName: data.tool_name,
            ...(typeof data.origin_run_id === "string" ? { originRunId: data.origin_run_id } : {}),
            ...(typeof data.skill_name === "string" ? { skillName: data.skill_name } : {}),
            ...(typeof data.display_name === "string" && data.display_name.trim()
              ? { displayName: data.display_name.trim() }
              : {}),
            ...(typeof data.classification === "string"
              ? { classification: data.classification as ToolCallView["classification"] }
              : {}),
          }
        : null;
    case "hitl_request":
      return typeof data.request_id === "string" && typeof data.kind === "string" && HITL_KINDS.has(data.kind)
        ? {
            type,
            requestId: data.request_id,
            kind: data.kind as HitlKind,
            ...(typeof data.tool_part_id === "string" ? { toolPartId: data.tool_part_id } : {}),
          }
        : null;
    case "guard": {
      const guard = nested("guard", data.decision);
      if (!guard) return null;
      const { type: _type, run_id: _run, sequence: _seq, ...decision } = guard;
      return { type, decision };
    }
    case "table": {
      const table = nested("table", data.block);
      return table ? { type, block: table.payload, ...position(data) } : null;
    }
    case "chart": {
      const chart = nested("chart", data.block);
      return chart ? { type, block: chart.payload, ...position(data) } : null;
    }
    case "component": {
      // Checked against the registry schemas the server validated it with.
      const block = parseComponentBlock(data.block);
      return block ? { type, block, ...position(data) } : null;
    }
    case "citation": {
      const citation = nested("citation", data.block);
      return citation ? { type, block: citation.payload, ...position(data) } : null;
    }
    case "dashboard": {
      const dashboard = nested("dashboard", {
        payload: data.block,
        content_id: data.content_id ?? "",
        content_index: data.content_index ?? 0,
      });
      return dashboard ? { type, block: dashboard.payload, ...position(data) } : null;
    }
    case "ui": {
      const ui = nested("ui", {
        payload: data.block,
        content_id: data.content_id ?? "",
        content_index: data.content_index ?? 0,
      });
      return ui ? { type, block: ui.payload, ...position(data) } : null;
    }
    default:
      return null;
  }
}

/**
 * Parse one v2 SSE frame. Returns null for a frame without a valid envelope or
 * payload, so an added server event cannot crash the transcript.
 */
export function parseStudioEvent(name: string, raw: string): StudioEvent | null {
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
  const data = record(parsed);
  if (!data) return null;
  return parseStudioRecord(name, data);
}

/** Parse one stored journal entry or decoded frame payload. */
export function parseStudioRecord(name: string, data: Record<string, unknown>): StudioEvent | null {
  const seq = data.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  const envelope: Envelope = {
    seq,
    ...(typeof data.run_id === "string" ? { run_id: data.run_id } : {}),
  };
  const partId = typeof data.part_id === "string" ? data.part_id : null;
  switch (name) {
    case "run.started":
      return {
        ...envelope,
        type: name,
        role: typeof data.role === "string" ? data.role : "",
        protocolVersion: typeof data.protocol_version === "number" ? data.protocol_version : PROTOCOL_VERSION,
      };
    case "part.start": {
      const part = partStart(data);
      return part && partId ? { ...envelope, type: name, partId, part } : null;
    }
    case "part.delta":
      return partId && typeof data.text === "string"
        ? { ...envelope, type: name, partId, text: data.text, replace: data.replace === true }
        : null;
    case "part.end":
      return partId && typeof data.state === "string" && END_STATES.has(data.state)
        ? {
            ...envelope,
            type: name,
            partId,
            state: data.state as PartEndState,
            ...(typeof data.final === "string" ? { final: data.final } : {}),
          }
        : null;
    case "tool.status": {
      const status = nested("tool_status", { tool_call_id: "x", status: data.status });
      if (!partId || !status) return null;
      const progress = record(data.progress);
      const evidence = record(data.evidence);
      return {
        ...envelope,
        type: name,
        partId,
        status: status.status,
        ...(typeof data.preview === "string" && data.preview ? { preview: data.preview } : {}),
        ...(progress && typeof progress.stage === "string" && typeof progress.text === "string"
          ? { progress: { stage: progress.stage, text: progress.text } }
          : {}),
        ...(typeof data.detail === "string" ? { detail: data.detail } : {}),
        ...(status.status === "failed" && typeof data.reason === "string" && data.reason.trim()
          ? { reason: data.reason.trim() }
          : {}),
        ...(status.status === "failed" ? accessRefusal(data.access_denied) : {}),
        ...(evidence ? { evidence } : {}),
        ...(typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms) && data.duration_ms >= 0
          ? { durationMs: data.duration_ms }
          : {}),
      };
    }
    case "tool.evidence": {
      const kind = data.kind === "envelope" ? "evidence_envelope" : data.kind === "health" ? "evidence_health" : null;
      const event = kind ? nested(kind, data) : null;
      return partId && event ? { ...envelope, type: name, partId, event } : null;
    }
    case "input.required": {
      const request = parseHitlRequest(data.request);
      return partId && request && typeof data.request_id === "string"
        ? {
            ...envelope,
            type: name,
            partId,
            requestId: data.request_id,
            request,
            ...(typeof data.expires_at === "string" && data.expires_at ? { expiresAt: data.expires_at } : {}),
          }
        : null;
    }
    case "input.resolved": {
      const status = hitlStatus(data.status);
      const answer = record(data.answer);
      return partId && status && status !== "pending"
        ? {
            ...envelope,
            type: name,
            partId,
            status,
            summary: typeof data.summary === "string" ? data.summary : "",
            ...(answer ? { answer } : {}),
          }
        : null;
    }
    case "artifact.draft": {
      const draft = parseDraft(data.draft);
      return partId && draft ? { ...envelope, type: name, partId, draft } : null;
    }
    case "save.suggested": {
      const capability = parseCapability(data.capability);
      const refs = Array.isArray(data.draft_refs)
        ? data.draft_refs.filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
        : [];
      return partId && capability && refs.length
        ? {
            ...envelope,
            type: name,
            partId,
            draftRefs: refs,
            capability,
            reasonCode: typeof data.reason_code === "string" ? data.reason_code : "",
            message: typeof data.message === "string" ? data.message : "",
          }
        : null;
    }
    case "artifact.saved": {
      const saved = parseSaved(data.saved);
      return partId && saved && typeof data.draft_ref === "string"
        ? {
            ...envelope,
            type: name,
            partId,
            draftRef: data.draft_ref,
            saved,
            ...(typeof data.suggestion_part_id === "string" ? { suggestionPartId: data.suggestion_part_id } : {}),
          }
        : null;
    }
    case "role.changed":
      return typeof data.active_role === "string"
        ? { ...envelope, type: name, activeRole: data.active_role }
        : null;
    case "run.finished": {
      const done = nested("done", data);
      return done
        ? {
            ...envelope,
            type: name,
            messageId: done.message_id,
            finishReason: done.finish_reason,
            ...(done.total_tokens !== undefined ? { totalTokens: done.total_tokens } : {}),
            ...(done.prompt_tokens !== undefined ? { promptTokens: done.prompt_tokens } : {}),
            ...(done.completion_tokens !== undefined ? { completionTokens: done.completion_tokens } : {}),
            ...(done.outcome ? { outcome: done.outcome } : {}),
          }
        : null;
    }
    case "run.error":
      return typeof data.code === "string" && typeof data.message === "string"
        ? { ...envelope, type: name, code: data.code, message: data.message }
        : null;
    case "ping":
      return { ...envelope, type: "ping" };
    default: {
      if (!AUX.has(name)) return null;
      const event = parseAssistantEvent(name, JSON.stringify(data));
      return event ? { ...envelope, type: "aux", event } : null;
    }
  }
}

/** A tool status's refused table, kept only when it names one. */
function accessRefusal(value: unknown): { access?: AccessRefusal } {
  const refusal = record(value);
  if (!refusal || typeof refusal.object !== "string" || !refusal.object) return {};
  const roles = Array.isArray(refusal.roles_with_access)
    ? refusal.roles_with_access.filter((role): role is string => typeof role === "string")
    : [];
  return { access: { object: refusal.object, role: typeof refusal.role === "string" ? refusal.role : null, roles } };
}
