import { api, apiBase, authHeaders } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { parseAssistantEvent, readSseFrames } from "./events";
import type { AstroAppContext } from "./app-context";
import type {
  AssistantEvent,
  ConsentDecision,
  ConsentDecisionPayload,
} from "./types";

export type StreamTurnOptions = {
  signal?: AbortSignal;
  onEvent: (event: AssistantEvent) => void;
};

/** Active worksheet context the assistant reasons against for one turn. */
export type TurnContext = {
  database?: string | null;
  schema?: string | null;
  role?: string | null;
  /**
   * Model (and its provider) pinned for this turn by the panel's selector.
   * Omitted lets the backend use the provider's first active model.
   */
  model?: string | null;
  providerId?: string | null;
  /** Versioned, bounded application state for contextual references. */
  appContext?: AstroAppContext;
  /** Files the person attached: text as text, PDFs and images as base64. */
  files?: SentFile[];
  /** The chat's approval mode (A6c); the server asks before read-only queries unless it is "always_allow_read_only". */
  approvalMode?: "need_approval" | "always_allow_read_only";
};

/** A file sent with a message: uploaded beforehand (it has an id) or read in the browser. */
export type SentFile = { name: string; mediaType: string; content?: string; uploadId?: string };

/**
 * Opens one assistant turn and drives the caller's reducer with typed events.
 * Contract: docs/specs/nova-61-agentic-assistant-design.md §4.
 *
 * `fetch` + `ReadableStream` rather than `EventSource`, because LakeSpace's bearer
 * token lives in Zustand and `EventSource` cannot send an Authorization header.
 * No auto-reconnect: a replayed stream could duplicate a tool call.
 *
 * The backend stores the user message itself when the stream starts, so the
 * client renders it optimistically and must not send it a second time.
 */
export async function streamAssistantTurn(
  threadId: string,
  content: string,
  {
    signal,
    onEvent,
    database,
    schema,
    role,
    model,
    providerId,
    appContext,
    files,
    approvalMode,
  }: StreamTurnOptions & TurnContext,
): Promise<void> {
  const response = await fetch(
    `${apiBase()}/assistant/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: "POST",
      headers: authHeaders({
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      }),
      body: JSON.stringify({
        content,
        database,
        schema,
        role,
        model,
        provider_id: providerId,
        app_context: appContext,
        approval_mode: approvalMode ?? "need_approval",
        ...attachmentFields(files),
      }),
      signal,
    },
  );

  if (response.status === 401) {
    throw new Error("Session expired");
  }
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body: { detail?: string }) => body.detail)
      .catch(() => undefined);
    throw new Error(detail || "The assistant request failed");
  }
  if (!response.body) {
    throw new Error("The assistant returned an empty stream");
  }

  let activeRun: string | undefined;
  let lastSequence = -1n;
  for await (const frame of readSseFrames(response.body)) {
    const event = parseAssistantEvent(frame.event, frame.data);
    if (!event) continue;
    if (event.run_id && event.run_id !== activeRun) {
      activeRun = event.run_id;
      lastSequence = -1n;
    }
    if (event.sequence !== undefined) {
      if (BigInt(event.sequence) <= lastSequence) continue;
      lastSequence = BigInt(event.sequence);
    }
    if (event.type === "role_changed") {
      const auth = useAuthStore.getState().auth;
      if (auth.user)
        auth.setUser({ ...auth.user, activeRole: event.active_role, securityContextVersion: event.security_context_version });
    }
    onEvent(event);
  }
}

/** Maps the card's decision to the wire enum. Each approval covers one call. */
export function toConsentPayload(decision: ConsentDecision): ConsentDecisionPayload {
  return decision === "deny" ? "deny" : "allow_once";
}

export type ConsentDecisionResponse = {
  tool_call_id: string;
  status: string;
};

/**
 * Consent is a separate HTTP call, not a frame on the stream (§4, §6). The
 * still-open stream then emits `tool_status` once the decision is applied.
 *
 * The path is `tool-calls/{id}/decision`, scoped by call id only: no thread
 * segment. Read-only queries never wait here; only actions do, one at a time.
 */
export async function decideToolCall(
  toolCallId: string,
  decision: ConsentDecision,
  secureInput?: { password: string },
  uploadFile?: File,
  alwaysAllowReadOnly?: boolean,
  forChat?: boolean,
): Promise<ConsentDecisionResponse> {
  if (uploadFile && decision === "approve") {
    const form = new FormData();
    form.append("file", uploadFile);
    const response = await fetch(
      `${apiBase()}/assistant/tool-calls/${encodeURIComponent(toolCallId)}/upload-decision`,
      { method: "POST", headers: authHeaders(), body: form },
    );
    if (!response.ok) {
      const detail = await response
        .json()
        .then((body: { detail?: string }) => body.detail)
        .catch(() => undefined);
      throw new Error(detail || "The upload was not approved");
    }
    return response.json() as Promise<ConsentDecisionResponse>;
  }
  return api.post<ConsentDecisionResponse>(
    `/assistant/tool-calls/${encodeURIComponent(toolCallId)}/decision`,
    {
      decision: toConsentPayload(decision),
      ...(secureInput ? { secure_input: secureInput } : {}),
      ...(alwaysAllowReadOnly && decision === "approve" ? { always_allow_read_only: true } : {}),
      ...(forChat && decision === "approve" ? { scope: "chat" } : {}),
    },
  );
}

/** Uploaded files go by id; files read in the browser go inline. */
function attachmentFields(files: SentFile[] | undefined) {
  const uploaded = (files ?? []).flatMap((file) => (file.uploadId ? [file.uploadId] : []));
  const inline = (files ?? []).flatMap((file) =>
    !file.uploadId && file.content !== undefined
      ? [{ name: file.name, content: file.content, media_type: file.mediaType }]
      : [],
  );
  return {
    ...(inline.length ? { attachments: inline } : {}),
    ...(uploaded.length ? { attachment_ids: uploaded } : {}),
  };
}
