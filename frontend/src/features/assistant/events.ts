import type {
  ChartBlock,
  AssistantEvent,
  PlanStep,
  ThinkingPhase,
  ThinkingStatus,
  ToolCallStatus,
  ToolClassification,
  WorkflowProvenance,
} from "./types";
import { answerSource, turnOutcome } from "./types";
import { parseComponentBlock } from "../studio/runtime/components/block";

/**
 * Parses one SSE frame into a typed event. Returns null for frames the client
 * has no contract for, so an added server event cannot crash the transcript.
 * Contract: docs/specs/nova-61-agentic-assistant-design.md §4.
 */
export function parseAssistantEvent(
  eventName: string,
  data: string,
): AssistantEvent | null {
  let payload: unknown;
  try {
    payload = data ? JSON.parse(data) : {};
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const record = payload as Record<string, unknown>;
  const parsed = (() => {
    switch (eventName) {
      case "mission_updated": {
        const mission = record.mission;
        if (!mission || typeof mission !== "object" || Array.isArray(mission))
          return null;
        const value = mission as Record<string, unknown>;
        return typeof value.mission_id === "string" &&
          typeof value.thread_id === "string" &&
          Number.isInteger(value.revision)
          ? { type: "mission_updated", mission: value }
          : null;
      }
      case "evidence_health":
      case "evidence_envelope": {
        const workflow = record.workflow ?? record.workflow_provenance;
        const provenance = readWorkflowProvenance(workflow);
        if (workflow != null && !provenance) return null;
        return typeof record.tool_call_id === "string" &&
          record.payload &&
          typeof record.payload === "object" &&
          !Array.isArray(record.payload)
          ? {
              type: eventName,
              tool_call_id: record.tool_call_id,
              tool_name:
                typeof record.tool_name === "string"
                  ? record.tool_name
                  : undefined,
              payload: record.payload,
              ...(provenance ? { workflow: provenance } : {}),
            }
          : null;
      }
      case "role_changed":
        return typeof record.active_role === "string" &&
          typeof record.security_context_version === "number"
          ? {
              type: "role_changed",
              active_role: record.active_role,
              security_context_version: record.security_context_version,
            }
          : null;
      case "text_delta":
        return typeof record.text === "string"
          ? {
              type: "text_delta",
              text: record.text,
              ...contentPosition(record),
            }
          : null;
      case "dashboard": {
        const value = record.payload;
        if (
          !value || typeof value !== "object" || Array.isArray(value) ||
          typeof record.content_id !== "string" || !Number.isInteger(record.content_index)
        ) return null;
        const block = value as Record<string, unknown>;
        if (typeof block.artifact_id !== "string" || !Array.isArray(block.charts)) return null;
        return {
          type: "dashboard",
          payload: block as unknown as import("../viz/types").DashboardArtifactBlock,
          ...contentPosition(record),
        };
      }
      case "ui": {
        // A page answer opens with its payload; the program follows in deltas.
        const value = record.payload;
        const plain = (v: unknown): v is Record<string, unknown> =>
          !!v && typeof v === "object" && !Array.isArray(v);
        if (
          !plain(value) ||
          typeof value.catalog_version !== "string" ||
          typeof value.fallback !== "string" ||
          (value.state_defaults !== undefined && !plain(value.state_defaults)) ||
          (value.provenance !== undefined && !plain(value.provenance)) ||
          (value.charts !== undefined && !Array.isArray(value.charts)) ||
          JSON.stringify(value).length > 512000 ||
          typeof record.content_id !== "string" ||
          !Number.isInteger(record.content_index)
        )
          return null;
        return {
          type: "ui",
          payload: value as unknown as import("../studio/runtime/components/block").LayoutBlock,
          ...contentPosition(record),
        };
      }
      case "ui_delta":
        return typeof record.text === "string" &&
          record.text.length <= 64000 &&
          typeof record.content_id === "string" &&
          Number.isInteger(record.content_index)
          ? {
              type: "ui_delta",
              text: record.text,
              ...(record.replace === true ? { replace: true as const } : {}),
              ...contentPosition(record),
            }
          : null;
      case "thinking":
        return parseThinking(record);
      case "plan":
        return parsePlan(record);
      case "tool_call":
        return parseToolCall(record);
      case "tool_progress": {
        const id = record.tool_call_id;
        const stage = record.stage;
        const text = record.text;
        if (
          typeof id !== "string" ||
          typeof stage !== "string" ||
          typeof text !== "string"
        ) {
          return null;
        }
        return {
          type: "tool_progress",
          tool_call_id: id,
          stage,
          text,
          sql_preview:
            typeof record.sql_preview === "string"
              ? record.sql_preview
              : undefined,
        };
      }
      case "tool_status": {
        const id = record.tool_call_id;
        const status = record.status;
        if (typeof id !== "string" || !isToolCallStatus(status)) return null;
        return { type: "tool_status", tool_call_id: id, status };
      }
      case "table":
        return parseTable(record);
      case "chart":
        return parseChart(record);
      case "component": {
        const block = parseComponentBlock(record);
        return block ? { type: "component", block, ...contentPosition(record) } : null;
      }
      case "citation":
        return parseCitation(record);
      case "suggestions": {
        const items = Array.isArray(record.suggestions)
          ? record.suggestions
          : [];
        const suggestions = items
          .filter(
            (item): item is string =>
              typeof item === "string" && item.trim() !== "",
          )
          .slice(0, 5);
        return suggestions.length ? { type: "suggestions", suggestions } : null;
      }
      case "content_block_done": {
        const index = record.content_index;
        const id = record.content_id;
        return typeof index === "number" && typeof id === "string"
          ? { type: "content_block_done", content_index: index, content_id: id }
          : null;
      }
      case "guard": {
        const actions = ["blocked", "hinted", "flagged", "redacted"];
        if (
          typeof record.rule_id !== "string" ||
          typeof record.message !== "string" ||
          typeof record.action !== "string" ||
          !actions.includes(record.action)
        )
          return null;
        const locations = Array.isArray(record.locations)
          ? record.locations.filter(
              (item): item is Record<string, unknown> =>
                !!item && typeof item === "object" && !Array.isArray(item),
            ).map((item) => ({
              ...(typeof item.row === "number" ? { row: item.row } : {}),
              ...(typeof item.column === "string" ? { column: item.column } : {}),
              ...(typeof item.field === "string" ? { field: item.field } : {}),
            }))
          : undefined;
        return {
          type: "guard",
          rule_id: record.rule_id,
          stage: typeof record.stage === "string" ? record.stage : "",
          action: record.action as "blocked" | "hinted" | "flagged" | "redacted",
          tool_name: typeof record.tool_name === "string" ? record.tool_name : "",
          message: record.message,
          source: record.source === "agent" ? "agent" : "platform",
          ...(typeof record.tool_call_id === "string"
            ? { tool_call_id: record.tool_call_id }
            : {}),
          ...(locations?.length ? { locations } : {}),
        };
      }
      case "dashboard_changed": {
        const id = record.tool_call_id;
        if (typeof id !== "string" || typeof record.dashboard_id !== "string" ||
          typeof record.revision !== "number" || !Number.isInteger(record.revision)) return null;
        return {
          type: "dashboard_changed", tool_call_id: id, dashboard_id: record.dashboard_id,
          revision: record.revision,
          ...(record.created === true ? { created: true } : {}),
          ...(record.published === true ? { published: true } : {}),
        };
      }
      case "studio_artifact": {
        const kinds = ["sheet", "doc", "slides", "canvas", "whiteboard", "chart"] as const;
        const kind = kinds.find((item) => item === record.kind);
        if (typeof record.tool_call_id !== "string" || typeof record.artifact_id !== "string" ||
          !kind || typeof record.title !== "string" ||
          typeof record.revision !== "number" || !Number.isInteger(record.revision)) return null;
        return {
          type: "studio_artifact", tool_call_id: record.tool_call_id, artifact_id: record.artifact_id,
          kind, title: record.title.slice(0, 200), revision: record.revision,
          pending_changes: typeof record.pending_changes === "number" ? Math.max(0, Math.trunc(record.pending_changes)) : 0,
          action: record.action === "created" ? "created" : "proposed",
          ...(typeof record.run_id === "string" ? { run_id: record.run_id } : {}),
        };
      }
      case "dashboard_activity": {
        const actions = ["add", "change", "move", "remove", "arrange", "filter", "data", "publish"];
        const id = record.tool_call_id;
        if (typeof id !== "string" || typeof record.dashboard_id !== "string" ||
          typeof record.action !== "string" || !actions.includes(record.action)) return null;
        const widgets = Array.isArray(record.widget_ids)
          ? record.widget_ids.filter((item): item is string => typeof item === "string").slice(0, 12)
          : [];
        return {
          type: "dashboard_activity", tool_call_id: id, dashboard_id: record.dashboard_id,
          action: record.action as "add" | "change" | "move" | "remove" | "arrange" | "filter" | "data" | "publish",
          widget_ids: widgets,
          ...(typeof record.page_id === "string" ? { page_id: record.page_id } : {}),
        };
      }
      case "tool_retry": {
        const failed = record.failed_tool_call_id;
        const id = record.tool_call_id;
        if (typeof failed !== "string" || typeof id !== "string") return null;
        return {
          type: "tool_retry",
          failed_tool_call_id: failed,
          tool_call_id: id,
          ...(typeof record.purpose === "string" && record.purpose.trim() ? { purpose: record.purpose } : {}),
        };
      }
      case "thread_title": {
        const id = record.thread_id;
        const title = record.title;
        if (typeof id !== "string" || typeof title !== "string" || !title.trim()) return null;
        return { type: "thread_title", thread_id: id, title };
      }
      case "tool_detail": {
        const id = record.tool_call_id;
        const text = record.text;
        if (typeof id !== "string" || typeof text !== "string") return null;
        return { type: "tool_detail", tool_call_id: id, text };
      }
      case "done": {
        if (
          typeof record.message_id !== "string" ||
          typeof record.finish_reason !== "string"
        ) {
          return null;
        }
        // Usage is optional: a provider that reported none sends no field, and
        // the panel must show nothing rather than a zero it invented.
        const total = (record.usage as { total_tokens?: unknown } | undefined)
          ?.total_tokens;
        const usage = record.usage as
          { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
        return {
          type: "done",
          message_id: record.message_id,
          finish_reason: record.finish_reason,
          total_tokens: typeof total === "number" ? total : undefined,
          prompt_tokens:
            typeof usage?.prompt_tokens === "number"
              ? usage.prompt_tokens
              : undefined,
          completion_tokens:
            typeof usage?.completion_tokens === "number"
              ? usage.completion_tokens
              : undefined,
          source: answerSource(record.source),
          outcome: turnOutcome(record.outcome),
        };
      }
      case "error":
        return typeof record.code === "string" &&
          typeof record.message === "string"
          ? { type: "error", code: record.code, message: record.message }
          : null;
      case "ping":
        return { type: "ping" };
      case "client_action": {
        if (
          typeof record.capability !== "string" ||
          typeof record.correlation_id !== "string" ||
          !record.args ||
          typeof record.args !== "object" ||
          Array.isArray(record.args)
        )
          return null;
        return {
          type: "client_action",
          capability: record.capability,
          args: record.args as Record<string, unknown>,
          correlation_id: record.correlation_id,
          surface_id:
            typeof record.surface_id === "string"
              ? record.surface_id
              : undefined,
        };
      }
      default:
        return null;
    }
  })();
  if (!parsed) return null;
  return { ...parsed, ...eventMetadata(record) } as AssistantEvent;
}

export function readWorkflowProvenance(
  value: unknown,
): WorkflowProvenance | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const reference = (item: unknown): item is string | null =>
    item === null ||
    (typeof item === "string" && item.length > 0 && item.length <= 128);
  if (
    !reference(record.mission_id) ||
    !reference(record.run_id) ||
    !reference(record.root_run_id)
  )
    return null;
  return {
    mission_id: record.mission_id,
    run_id: record.run_id,
    root_run_id: record.root_run_id,
  };
}

function eventMetadata(record: Record<string, unknown>): {
  run_id?: string;
  sequence?: number | string;
} {
  const metadata: { run_id?: string; sequence?: number | string } = {};
  if (typeof record.run_id === "string") metadata.run_id = record.run_id;
  if (typeof record.sequence === "number" && Number.isSafeInteger(record.sequence))
    metadata.sequence = record.sequence;
  else if (typeof record.sequence === "string" && /^\d{1,24}$/.test(record.sequence))
    metadata.sequence = record.sequence;
  return metadata;
}

const STATUSES: ToolCallStatus[] = [
  "queued",
  "pending",
  "approved",
  "denied",
  "running",
  "done",
  "failed",
  "cancelled",
];

const CLASSIFICATIONS: ToolClassification[] = [
  "read_only",
  "session_change",
  "destructive",
  "denied",
];

export function isToolCallStatus(value: unknown): value is ToolCallStatus {
  return typeof value === "string" && (STATUSES as string[]).includes(value);
}

export function isToolClassification(
  value: unknown,
): value is ToolClassification {
  return (
    typeof value === "string" && (CLASSIFICATIONS as string[]).includes(value)
  );
}

const THINKING_PHASES: ThinkingPhase[] = [
  "plan",
  "skill",
  "act",
  "observe",
  "answer",
];
const THINKING_STATUSES: ThinkingStatus[] = ["running", "done"];

export function isThinkingPhase(value: unknown): value is ThinkingPhase {
  return (
    typeof value === "string" && (THINKING_PHASES as string[]).includes(value)
  );
}

function parseThinking(record: Record<string, unknown>): AssistantEvent | null {
  if (
    !isThinkingPhase(record.phase) ||
    typeof record.text !== "string" ||
    typeof record.status !== "string" ||
    !(THINKING_STATUSES as string[]).includes(record.status)
  ) {
    return null;
  }
  return {
    type: "thinking",
    phase: record.phase,
    text: record.text,
    status: record.status as ThinkingStatus,
  };
}

function parsePlan(record: Record<string, unknown>): AssistantEvent | null {
  const raw = record.steps;
  if (!Array.isArray(raw)) return null;
  const steps: PlanStep[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as PlanStep).id !== "string" ||
      typeof (entry as PlanStep).text !== "string" ||
      typeof (entry as PlanStep).status !== "string"
    ) {
      return null;
    }
    steps.push(entry as PlanStep);
  }
  return { type: "plan", steps };
}

function parseToolCall(record: Record<string, unknown>): AssistantEvent | null {
  const id = record.tool_call_id;
  const toolName = record.tool_name;
  const preview = record.sql_preview;
  const classification = record.classification;
  const status = record.status;
  if (
    typeof id !== "string" ||
    typeof toolName !== "string" ||
    typeof preview !== "string" ||
    !isToolClassification(classification) ||
    !isToolCallStatus(status)
  ) {
    return null;
  }
  const resultSummary =
    typeof record.result_summary === "string" ? record.result_summary : null;
  const error = typeof record.error === "string" ? record.error : null;
  const purpose = typeof record.purpose === "string" ? record.purpose : null;
  return {
    type: "tool_call",
    payload: {
      tool_call_id: id,
      tool_name: toolName,
      sql_preview: preview,
      classification,
      status,
      result_summary: resultSummary,
      error,
      purpose,
      ...(Array.isArray(record.chat_sources) && record.chat_sources.every((item) => typeof item === "string")
        ? { chat_sources: record.chat_sources as string[] }
        : {}),
    },
  };
}

function parseTable(record: Record<string, unknown>): AssistantEvent | null {
  const columns = record.columns;
  const rows = record.rows;
  if (!Array.isArray(columns) || !Array.isArray(rows)) return null;
  const title = typeof record.title === "string" ? record.title : undefined;
  return {
    type: "table",
    ...contentPosition(record),
    payload: {
      title,
      semantic_provenance_ref: typeof record.semantic_provenance_ref === "string" ? record.semantic_provenance_ref : undefined,
      columns: columns.map((c) => String(c)),
      rows: rows as (string | number | null)[][],
      truncated: record.truncated === true || undefined,
      tool_call_id:
        typeof record.tool_call_id === "string"
          ? record.tool_call_id
          : undefined,
    },
  };
}

function parseChart(record: Record<string, unknown>): AssistantEvent | null {
  const toolCallId = record.tool_call_id;
  const spec = record.chart_spec;
  if (typeof toolCallId !== "string" || typeof spec !== "string") return null;
  const plain = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  return {
    type: "chart",
    ...contentPosition(record),
    payload: {
      tool_call_id: toolCallId,
      chart_spec: spec,
      viz_spec: plain(record.viz_spec)
        ? (record.viz_spec as ChartBlock["viz_spec"])
        : null,
      presmodel: plain(record.presmodel)
        ? (record.presmodel as ChartBlock["presmodel"])
        : null,
      ...(typeof record.source_tool_call_id === "string" && record.source_tool_call_id
        ? { source_tool_call_id: record.source_tool_call_id }
        : {}),
    },
  };
}

function parseCitation(record: Record<string, unknown>): AssistantEvent | null {
  return {
    type: "citation",
    ...contentPosition(record),
    payload: {
      title: typeof record.title === "string" ? record.title : undefined,
      source: typeof record.source === "string" ? record.source : undefined,
      snippet: typeof record.snippet === "string" ? record.snippet : undefined,
      url: typeof record.url === "string" ? record.url : undefined,
    },
  };
}

function contentPosition(record: Record<string, unknown>): {
  content_index?: number;
  content_id?: string;
} {
  return {
    content_index:
      typeof record.content_index === "number"
        ? record.content_index
        : undefined,
    content_id:
      typeof record.content_id === "string" ? record.content_id : undefined,
  };
}

export type SseFrame = { event: string; data: string };

/**
 * Splits a byte stream into SSE frames. Handles the event/data field pair the
 * backend emits and flushes a trailing frame without a terminating blank line,
 * which is what a cancelled stream produces.
 */
export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const parseBlock = (block: string): SseFrame | null => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:"))
        dataLines.push(line.slice(5).trimStart());
    }
    return dataLines.length ? { event, data: dataLines.join("\n") } : null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator = buffer.indexOf("\n\n");
      while (separator !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const frame = parseBlock(block);
        if (frame) yield frame;
        separator = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      const frame = parseBlock(buffer);
      if (frame) yield frame;
    }
  } finally {
    reader.releaseLock();
  }
}
