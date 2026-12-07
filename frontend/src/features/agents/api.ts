import { api, apiBase, authHeaders } from "@/lib/api-client";
import type { HitlAnswerBody } from "@/features/studio/runtime/hitl/types";
import { useAuthStore } from "@/stores/auth-store";
import { readSseFrames } from "@/features/assistant/events";
import type { WorkflowProvenance } from "@/features/assistant/types";
import { parseStudioEvent, type StudioEvent } from "@/features/studio/runtime/protocol";
import { historyQuery } from "@/features/assistant/thread-client";

/** Agent Studio API client (Phase 12). Mirrors /api/v1/agents/*. */

export type Agent = {
  release_manifest_id?: string | null;
  release_status?: string;
  resource_bindings?: ResourceBindings;
  config_revision?: string | null;
  agent_id: string;
  owner_name: string;
  database_name: string | null;
  schema_name: string | null;
  name: string;
  description: string;
  avatar: string | null;
  color: string | null;
  model_provider_id: string | null;
  model_name: string | null;
  instructions_response: string;
  instructions_orchestration: string;
  response_style: string | null;
  sample_questions: string[];
  /** Questions you have asked this agent; absent when the count is unavailable. */
  question_count?: number | null;
  /** A paused agent stays configured but takes no new questions. */
  paused?: boolean;
  /** Draft: no data source yet, so it cannot answer. */
  lifecycle?: "active" | "paused" | "draft";
  /** How the agent is used, for agents you may open (counts only). */
  usage?: AgentUsage | null;
  budget_seconds: number | null;
  budget_tokens: number | null;
  tool_not_accessible: string;
  default_tools: string[];
  default_skills: string[];
  discoverable_skills?: string[];
  compiled_instructions?: Record<string, unknown>;
  harness_mode?: "auto" | "fast" | "guided" | "strict";
  /** Loop limits: "analyst" leaves room to drill down after the first result. */
  budget_profile?: "fast" | "analyst" | "deep";
  /** Data queries always run as the user's role without asking; only actions ask. */
  policy: "auto_read_only";
  semantic_model_id: string | null;
  /** Legacy bindings retained for responses created before Semantic Views. */
  semantic_model_ids: string[];
  /** Published Semantic Views available to this agent. */
  semantic_view_ids?: string[];
  visibility: "private" | "shared";
  /** Standing rules, tool guidance and declarative guards around the model. */
  harness_policy?: HarnessPolicy;
  created_at: string;
  updated_at: string;
};

/** Questions in the last 30 days (and the 30 before), ratings and median answer time. */
export type AgentUsage = {
  questions: number;
  questions_prior: number;
  rated: number;
  helpful: number;
  rated_prior: number;
  helpful_prior: number;
  p50_seconds: number | null;
  p50_seconds_prior: number | null;
};

export type HarnessGuardRule = {
  rule_id: string;
  stage: "before_tool" | "after_tool_error";
  tool: string;
  match_any: string[];
  message: string;
};

export type HarnessPolicy = {
  standing_rules: string[];
  tool_guidance: Record<string, string>;
  guards: HarnessGuardRule[];
};

export type TableBinding = { table: string; columns: string[] };
export type ResourceBindings = {
  search_indexes: { index: string; filters: Record<string, string | number | boolean> }[];
  feature_groups: string[];
  /** Tables the agent may query with SQL, and the columns it may use. */
  tables?: TableBinding[];
};
/** The agent's bound data as the viewer's active role reads it. */
export type AgentDataAccess = {
  role: string;
  views: { id: string; name: string; description: string; metrics: number; readable_metrics: number; available: boolean }[];
  tables: { table: string; columns: string[]; masked: string[] }[];
};
export type AgentVersion = {
  release_manifest?: import("./quality-api").ReleaseManifest | null;
  release_manifest_id?: string | null;
  release_status?: string;
  version_id: string;
  label: string;
  created_at: string;
  configuration: AgentCreateInput;
};
export const agentVersionsApi = {
  list: (id: string, offset = 0) => api.get<{
    versions: Omit<AgentVersion, "configuration">[];
    has_more: boolean;
    active_version_id: string;
    expected_revision: string | null;
  }>(`/agents/${encodeURIComponent(id)}/versions?offset=${offset}`),
  get: (id: string, version: string) => api.get<AgentVersion>(
    `/agents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`),
  save: (agent: Agent, configuration: AgentCreateInput) => api.post<AgentVersion>(
    `/agents/${encodeURIComponent(agent.agent_id)}/versions`, {
      configuration, expected_revision: agent.config_revision ?? null,
    }),
  publish: (id: string, version: string, revision: string | null) => api.post<Agent>(
    `/agents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/publish`, {
      expected_revision: revision,
    }),
};

export type AgentMemory = {
  knowledge?: KnowledgeRevision;
  memory_id: string;
  user_name: string;
  agent_id: string;
  role_name: string;
  fact_key: string;
  fact: string;
  source_quote: string;
  source_thread_id: string;
  created_at: string;
  updated_at: string;
};

export type KnowledgeRevision = {
  memory_id: string;
  revision: number;
  fact: string;
  state: 'HYPOTHESIS' | 'INFERRED' | 'VERIFIED' | 'CONFLICTED' | 'REJECTED' | 'SUPERSEDED';
  visibility: 'PRIVATE' | 'DOMAIN';
  authority: string;
  semantic?: { view_id: string; version: number; fingerprint: string } | null;
  alternatives: string[];
  evidence_ids: string[];
  reviewed_by?: string | null;
  review_note: string;
  needs_revalidation: boolean;
  recorded_at?: string | null;
  last_observed_at?: string | null;
  confidence?: {
    dimension: 'knowledge';
    method: string;
    value: number | null;
    label: string;
    evidence_ids: string[];
  };
};

export type RuleProposal = {
  proposal_id: string;
  agent_id: string;
  memory_id: string;
  semantic_model_id: string;
  metric_name: string;
  prior_expression: string;
  proposed_expression: string;
  status: "pending" | "approved" | "rejected";
  previewed_at: string | null;
  created_at: string;
};

export type RuleProposalPreview = {
  proposal_id: string;
  metric_name: string;
  prior_sql: string;
  proposed_sql: string;
  prior_value: string | null;
  proposed_value: string | null;
  model_fingerprint: string;
};

export type AgentCreateInput = Partial<
  Omit<
    Agent,
    | "agent_id"
    | "owner_name"
    | "created_at"
    | "updated_at"
    | "compiled_instructions"
  >
> & {
  name: string;
};

/** One agent's usage over 1–90 days; its owner or a security admin only. */
export type AgentUsageDetail = {
  days: number;
  questions: number;
  questions_prior: number;
  people: number;
  rated: number;
  helpful: number;
  avg_seconds: number | null;
  tokens: number;
  /** What the tokens cost at the prices an admin set; null when none is set. */
  cost: number | null;
  per_day: { date: string; answered: number; unanswered: number }[];
  by_role: { role: string; questions: number }[];
  most_asked: { question: string; times: number; rated: number; helpful: number; last_asked: string | null }[];
};

export type AgentThread = {
  thread_id: string;
  title: string;
  workspace_file_id: string | null;
  agent_id: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
};

export type AgentMessage = {
  message_id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  created_at: string;
  /**
   * The assistant turn's recorded trace, so a reopened conversation can rebuild
   * its process view. Redacted by the loop before it was stored.
   */
  steps?: TraceStep[];
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  model_name?: string | null;
  feedback?: "like" | "dislike" | null;
  attachments?: { name: string; size_bytes: number; media_type?: string }[];
  /** `2`: the turn carries its stream journal in `steps`; `1`: replay from steps. */
  protocol_version?: number;
};

export const agentsApi = {
  list: () => api.get<{ agents: Agent[]; count: number; usage_total?: AgentUsage | null }>("/agents"),
  dataAccess: (id: string) =>
    api.get<AgentDataAccess>(`/agents/${encodeURIComponent(id)}/data-access`),
  usageDetail: (id: string, days: number) =>
    api.get<AgentUsageDetail>(`/agents/${encodeURIComponent(id)}/usage?days=${days}`),
  listStudio: () =>
    api.get<{ agents: Agent[]; count: number; needs_access?: { agent_id: string; name: string }[] }>(
      "/agents?studio=true",
    ),
  get: (id: string) => api.get<Agent>(`/agents/${encodeURIComponent(id)}`),
  create: (body: AgentCreateInput) => api.post<Agent>("/agents", body),
  update: (id: string, body: Partial<AgentCreateInput>) =>
    api.put<Agent>(`/agents/${encodeURIComponent(id)}`, body),
  remove: (id: string) => api.delete<void>(`/agents/${encodeURIComponent(id)}`),
  /** Give the agent to a person whose roles already reach everything it uses. */
  transfer: (id: string, recipient: string) =>
    api.post<{ agent_id: string; owner_name: string; previous_owner: string }>(
      `/agents/${encodeURIComponent(id)}/transfer`,
      { recipient },
    ),
  listMemories: (agentId: string, offset = 0) =>
    api.get<{ memories: AgentMemory[]; count: number; next_offset: number | null }>(
      `/agents/${encodeURIComponent(agentId)}/memories?offset=${offset}&limit=100`,
    ),
  deleteMemory: (agentId: string, memoryId: string) =>
    api.delete<void>(
      `/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`,
    ),
  listRuleProposals: (modelId: string) =>
    api.get<{ proposals: RuleProposal[]; count: number }>(
      `/semantic-views/${encodeURIComponent(modelId)}/rule-proposals`,
    ),
  createRuleProposal: (modelId: string, body: {
    agent_id: string;
    memory_id: string;
    metric_name: string;
    proposed_expression: string;
  }) => api.post<RuleProposal>(
    `/semantic-views/${encodeURIComponent(modelId)}/rule-proposals`, body,
  ),
  previewRuleProposal: (modelId: string, proposalId: string) =>
    api.post<RuleProposalPreview>(
      `/semantic-views/${encodeURIComponent(modelId)}/rule-proposals/${encodeURIComponent(proposalId)}/preview`, {},
    ),
  approveRuleProposal: (modelId: string, proposalId: string) =>
    api.post<RuleProposal>(
      `/semantic-views/${encodeURIComponent(modelId)}/rule-proposals/${encodeURIComponent(proposalId)}/approve`, {},
    ),
  rejectRuleProposal: (modelId: string, proposalId: string) =>
    api.post<RuleProposal>(
      `/semantic-views/${encodeURIComponent(modelId)}/rule-proposals/${encodeURIComponent(proposalId)}/reject`, {},
    ),

  listThreads: (agentId?: string, cursor?: string) =>
    api.get<{ threads: AgentThread[]; count: number; next_cursor?: string | null }>(
      (agentId ? `/agents/${encodeURIComponent(agentId)}/threads` : "/agents/threads") + historyQuery(cursor),
    ),
  createThread: (agentId: string, title?: string) =>
    api.post<AgentThread>(`/agents/${encodeURIComponent(agentId)}/threads`, {
      title,
    }),
  getThread: (agentId: string, threadId: string, cursor?: string) =>
    api.get<{ thread: AgentThread; messages: AgentMessage[]; next_cursor?: string | null }>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}${historyQuery(cursor)}`,
    ),
  activeRun: (agentId: string, threadId: string) =>
    api.get<{ run_id: string | null }>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/active-run`,
    ),
  cancelRun: (agentId: string, threadId: string, runId: string) =>
    api.post(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/cancel`, {},
    ),
  deleteThread: (agentId: string, threadId: string) =>
    api.delete<void>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`,
    ),
  setMessageFeedback: (
    agentId: string,
    threadId: string,
    messageId: string,
    feedback: "like" | "dislike" | null,
  ) =>
    api.put<{ feedback: "like" | "dislike" | null }>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/feedback`,
      { feedback },
    ),
  renameThread: (agentId: string, threadId: string, title: string) =>
    api.put<AgentThread>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`,
      { title },
    ),
  /** Answer a human-in-the-loop request of a running turn (approval, question, form, choice). */
  answerInput: (
    agentId: string,
    threadId: string,
    runId: string,
    requestId: string,
    body: HitlAnswerBody,
  ) =>
    api.post<{ request_id: string; status: string }>(
      `/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/inputs/${encodeURIComponent(requestId)}`,
      body,
    ),
};

/** The Dataviz page a turn is asked from; the server verifies every field. */
export type DatavizTurnContext = {
  dashboard_id: number | null;
  native_filters_key: string | null;
  edit_state: "clean" | "dirty" | "unknown";
  path: string | null;
  /** The native dashboard open in Dataviz; Astro edits it through committed revisions. */
  native_dashboard?: {
    dashboard_id: string;
    revision: number;
    page_id: string | null;
    selected_widget_id: string | null;
    /** Filters and chart selections applied on screen, so answers match the page. */
    view_filters?: NativeViewFilter[];
  } | null;
};

export type NativeViewFilter = {
  source: "filter" | "selection";
  label: string;
  text: string;
  dataset_id: string | null;
  field_id: string | null;
  values: (string | number | boolean | null)[];
};

export type StreamAgentTurnOptions = {
  dataviz?: DatavizTurnContext | null;
  /** The Studio artifact open beside the chat and the area the person marked. */
  artifact?: { artifact_id: string; region?: { label: string; anchor: unknown } } | null;
  signal?: AbortSignal;
  /** Protocol v2 events of the run, deduplicated by `seq`. */
  onEvent: (event: StudioEvent) => void;
  role?: string | null;
  model?: string | null;
  providerId?: string | null;
  attachments?: { name: string; content: string; media_type: string }[];
  workIntent?: "ANSWER" | "ANALYZE" | "INVESTIGATE" | "PLAN" | "RESEARCH" | "ACT";
  newMission?: boolean;
  continueMissionId?: string;
  onAccepted?: () => void;
  onRunId?: (runId: string) => void;
  /** An unsaved skill to try on this turn (C2 "Try it"); it is not saved. */
  trialSkill?: { document: string; files: SkillFileUpload[] };
  /** The owner's unsaved instructions for this turn (Test agent); not saved. */
  trialAgent?: {
    instructions_response?: string | null;
    instructions_orchestration?: string | null;
    response_style?: string | null;
  };
};
/** A reference file kept beside SKILL.md. */
export type SkillFileUpload = { name: string; media_type: string; content: string };

/**
 * Opens one agent turn as an SSE stream. Same transport as the assistant turn
 * (fetch + ReadableStream, bearer token) against the agent-scoped endpoint.
 * A dropped connection replays journaled frames by run ID and sequence without
 * posting the user message or running a tool a second time.
 */
export async function streamAgentTurn(
  agentId: string,
  threadId: string,
  content: string,
  { signal, onEvent, role, model, providerId, attachments, workIntent, newMission, continueMissionId, onAccepted, onRunId, dataviz, artifact, trialSkill, trialAgent }: StreamAgentTurnOptions,
): Promise<void> {
  const response = await fetch(
    `${apiBase()}/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: "POST",
      headers: authHeaders({
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      }),
      body: JSON.stringify({ content, role, model, provider_id: providerId, attachments,
        work_intent: workIntent, new_mission: newMission, continue_mission_id: continueMissionId,
        ...(dataviz ? { dataviz } : {}), ...(artifact ? { artifact } : {}),
        ...(trialSkill ? { trial_skill: trialSkill } : {}),
        ...(trialAgent ? { trial_agent: trialAgent } : {}) }),
      signal,
    },
  );

  if (response.status === 401) throw new Error("Session expired");
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body: { detail?: string }) => body.detail)
      .catch(() => undefined);
    throw new Error(detail || "The agent request failed");
  }
  if (!response.body) throw new Error("The agent returned an empty stream");
  onAccepted?.();

  await consumeAgentRun(agentId, threadId, response, {
    signal, onEvent, onRunId,
  });
}

export async function resumeAgentTurn(
  agentId: string, threadId: string, runId: string,
  options: Pick<StreamAgentTurnOptions, "signal" | "onEvent" | "onRunId">,
): Promise<void> {
  const response = await fetch(
    `${apiBase()}/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}/events?after=-1`,
    { headers: authHeaders({ Accept: "text/event-stream" }), signal: options.signal },
  );
  if (!response.ok || !response.body) throw new Error("Could not reconnect to the agent run");
  await consumeAgentRun(agentId, threadId, response, options, runId);
}

async function consumeAgentRun(
  agentId: string, threadId: string, response: Response,
  { signal, onEvent, onRunId }: Pick<StreamAgentTurnOptions, "signal" | "onEvent" | "onRunId">,
  runId?: string,
) {
  let activeRun = runId || response.headers.get("X-LakeSpace-Run-ID") || undefined;
  if (activeRun) onRunId?.(activeRun);
  let lastSequence = -1;
  let finished = false;
  async function consume(body: ReadableStream<Uint8Array>) {
    for await (const frame of readSseFrames(body)) {
      const event = parseStudioEvent(frame.event, frame.data);
      if (!event) continue;
      if (event.run_id && event.run_id !== activeRun) {
        activeRun = event.run_id;
        lastSequence = -1;
      }
      // Resumed pages may repeat events already delivered: `seq` dedupes them.
      if (event.seq <= lastSequence) continue;
      lastSequence = event.seq;
      if (event.type === "role.changed") {
        const auth = useAuthStore.getState().auth;
        // The version is a private binding the stream does not carry; clearing
        // it starts a new security epoch until the session is read again.
        if (auth.user)
          auth.setUser({ ...auth.user, activeRole: event.activeRole, securityContextVersion: undefined });
      }
      if (event.type === "run.finished") finished = true;
      onEvent(event);
    }
  }
  try {
    if (response.body) await consume(response.body);
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  for (let retry = 0; !finished && !signal?.aborted && activeRun && retry < 3; retry++) {
    try {
      const replay = await fetch(
        `${apiBase()}/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(activeRun)}/events?after=${lastSequence}`,
        { headers: authHeaders({ Accept: "text/event-stream" }), signal },
      );
      if (!replay.ok || !replay.body) break;
      await consume(replay.body);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (retry === 2) break;
    }
  }
  if (!finished && !signal?.aborted) throw new Error("The agent run ended before completion");
}

// ── Tools Registry ─────────────────────────────────────────────

export type Tool = {
  tool_id: string;
  owner_name: string;
  name: string;
  description: string;
  source: string;
  input_schema: Record<string, unknown>;
  is_enabled: boolean;
  /** MCP only: the server's annotation hints from the last Discover (information only). */
  annotations?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type McpServer = {
  server_id: string;
  owner_name: string;
  name: string;
  description: string;
  transport: "http" | "sse" | "stdio";
  endpoint: string | null;
  command: string | null;
  args: string[];
  is_active: boolean;
  last_status: string | null;
  /** Names of the saved auth headers. Values are write-only and never returned. */
  auth_header_names?: string[];
  /** How the server is signed in to: nothing, one shared token, or each person's OAuth. */
  auth_mode?: McpAuthMode;
  /** Administrators only: the OAuth setup, never a secret. */
  oauth?: McpOAuthSetup | null;
  /** OAuth servers: whether the person reading has signed in. */
  signed_in?: boolean | null;
  created_at: string;
  updated_at: string;
};

export type McpAuthMode = "none" | "token" | "oauth";

export type McpOAuthSetup = {
  issuer: string | null;
  client_id: string | null;
  registration: "dynamic" | "manual" | null;
  scopes: string[];
  confidential: boolean;
};

export type McpSignInInput = {
  mode: McpAuthMode;
  /** Token: replaces the shared headers (write-only). */
  auth_headers?: Record<string, string>;
  /** OAuth: this page's callback address. */
  redirect_uri?: string;
  client_id?: string;
  /** Write-only. */
  client_secret?: string;
  scopes?: string[];
  authorization_endpoint?: string;
  token_endpoint?: string;
};

export type McpOAuthProbe = {
  ok: boolean;
  issuer: string | null;
  dynamic_registration: boolean;
  scopes_supported: string[];
  error: string | null;
};

export type McpDiscoverResult = {
  ok: boolean;
  status: string;
  tools_discovered: number;
  error: string | null;
};

// ── Studio ─────────────────────────────────────────────────────

export type StudioIdentity = {
  username: string;
  roles: string[];
  active_role: string | null;
  warehouses: string[];
  active_warehouse: string | null;
  /** Administrator-enabled access to Studio News; the server enforces it too. */
  news_enabled?: boolean;
};

export type StudioPreferences = {
  theme: "light" | "dark" | "system";
  language: string;
  preferred_name: string | null;
  role: string | null;
  warehouse: string | null;
  extended_thinking: boolean;
};

export type StudioSettings = {
  identity: StudioIdentity;
  preferences: StudioPreferences;
};

export type StudioFeatureCapability = {
  available: boolean;
  status: "AVAILABLE" | "BLOCKED_BY_INFRASTRUCTURE";
  reason_code: "READY" | "ISOLATED_EXECUTOR_UNAVAILABLE";
  executor_available?: boolean | null;
};

export type StudioRuntimeCapabilities = {
  business_workflow: StudioFeatureCapability;
  actions: StudioFeatureCapability;
  quality: StudioFeatureCapability;
  analysis_workspace: StudioFeatureCapability;
};

export type StudioCapabilities = {
  runtime?: StudioRuntimeCapabilities | null;
  connectors: {
    server_id: string;
    name: string;
    description: string;
    is_active: boolean;
    last_status: string | null;
  }[];
  agents: { name: string; description: string; agent_id: string }[];
  skills: { name: string; description: string; source: "builtin" | "user" }[];
  tools: {
    name: string;
    description: string;
    source: string;
    is_enabled: boolean;
  }[];
};

/** An admin's approval policy for one tool (0091). */
export type ToolPolicy = {
  tool_key: string;
  allowed: boolean;
  ask_mode: "every_time" | "once_per_chat" | "never";
  approver_roles: string[];
  updated_by?: string | null;
  updated_at?: string | null;
};
export type ToolPolicyList = {
  policies: ToolPolicy[];
  builtins: { name: string; description: string; effect: "read" | "write" }[];
  /** Security admins only: calls, errors and selecting agents over 7 days. */
  stats: { calls: { tool: string; calls: number; errors: number }[]; agents: { tool: string; agents: number }[] } | null;
};
export const toolPoliciesApi = {
  list: () => api.get<ToolPolicyList>("/agents/tool-policies"),
  set: (key: string, body: Pick<ToolPolicy, "allowed" | "ask_mode" | "approver_roles">) =>
    api.put<ToolPolicy>(`/agents/tool-policies/${encodeURIComponent(key)}`, body),
};

export const toolsApi = {
  list: () => api.get<{ tools: Tool[]; count: number }>("/agents/tools"),
  create: (body: { name: string; description?: string; source?: string }) =>
    api.post<Tool>("/agents/tools", body),
  toggle: (id: string, isEnabled: boolean) =>
    api.patch<Tool>(`/agents/tools/${encodeURIComponent(id)}`, {
      is_enabled: isEnabled,
    }),
  remove: (id: string) =>
    api.delete<void>(`/agents/tools/${encodeURIComponent(id)}`),
};

export const mcpApi = {
  list: () =>
    api.get<{ servers: McpServer[]; count: number }>("/agents/mcp-servers"),
  create: (body: {
    name: string;
    description?: string;
    transport: "http" | "sse" | "stdio";
    endpoint?: string | null;
    command?: string | null;
    args?: string[];
    is_active?: boolean;
    /** Write-only. */
    auth_headers?: Record<string, string>;
  }) => api.post<McpServer>("/agents/mcp-servers", body),
  update: (
    id: string,
    body: Partial<
      Omit<
        McpServer,
        "server_id" | "owner_name" | "created_at" | "updated_at" | "auth_header_names"
      >
    > & {
      /** Replaces every saved header; `{}` removes them. Omit to keep them. */
      auth_headers?: Record<string, string>;
    },
  ) =>
    api.patch<McpServer>(`/agents/mcp-servers/${encodeURIComponent(id)}`, body),
  remove: (id: string) =>
    api.delete<void>(`/agents/mcp-servers/${encodeURIComponent(id)}`),
  discover: (id: string) =>
    api.post<McpDiscoverResult>(
      `/agents/mcp-servers/${encodeURIComponent(id)}/discover`,
    ),
  /** Administrators: how the server is signed in to. */
  setSignIn: (id: string, body: McpSignInInput) =>
    api.put<McpServer>(`/agents/mcp-servers/${encodeURIComponent(id)}/sign-in`, body),
  probeOAuth: (endpoint: string) =>
    api.post<McpOAuthProbe>("/agents/mcp-servers/oauth/probe", { endpoint }),
  /** The caller's own sign-in: returns where the browser goes next. */
  startOAuth: (id: string) =>
    api.post<{ authorization_url: string }>(
      `/agents/mcp-servers/${encodeURIComponent(id)}/oauth/start`,
    ),
  finishOAuth: (body: { state: string; code: string; iss?: string }) =>
    api.post<{ server_id: string; name: string }>("/agents/mcp-servers/oauth/callback", body),
  signOut: (id: string) =>
    api.delete<void>(`/agents/mcp-servers/${encodeURIComponent(id)}/oauth`),
};

/** Where the authorization server sends the person back (served by this app). */
export const MCP_OAUTH_CALLBACK_PATH = "/agents/tools/oauth/callback";

export const studioApi = {
  skillAuthor: () => api.post<Agent>("/agents/studio/skill-author"),
  settings: () => api.get<StudioSettings>("/agents/studio/settings"),
  updateSettings: (body: Partial<StudioPreferences>) =>
    api.patch<StudioPreferences>("/agents/studio/settings", body),
  capabilities: () =>
    api.get<StudioCapabilities>("/agents/studio/capabilities"),
};

// ── Skill Registry ─────────────────────────────────────────────

export type Skill = {
  skill_id: string;
  owner_name: string;
  name: string;
  description: string;
  body: string;
  scope: "user" | "global";
  source: "builtin" | "user";
  read_only: boolean;
  /** False for platform skills that serve only the Console assistant. */
  for_agents?: boolean;
  /** Reference files kept beside SKILL.md: name, type and size. */
  files?: { name: string; media_type: string; size_bytes: number }[];
  /** Agents you can open that load it. */
  used_by?: number | null;
  /** Your chats that loaded it in the last 30 days. */
  uses_30d?: number | null;
  /** Numbered steps, else bulleted rules, in its body, and how many. */
  body_kind?: "steps" | "rules" | null;
  body_count?: number | null;
  /** Roles it is shared with (the owner sees them all). */
  shared_roles?: string[];
  /** How many times it was saved. */
  version?: number | null;
  created_at: string;
  updated_at: string;
};

export const skillsApi = {
  verify: (document: string) =>
    api.post<{ name: string; description: string }>(
      "/agents/studio/skills/verify",
      { document },
    ),
  personal: () =>
    api.get<{ skills: Skill[]; count: number }>("/agents/studio/skills"),
  upload: (document: string, files: SkillFileUpload[] = []) =>
    api.post<Skill>("/agents/studio/skills", { document, ...(files.length ? { files } : {}) }),
  update: (id: string, document: string) =>
    api.put<Skill>(`/agents/studio/skills/${encodeURIComponent(id)}`, {
      document,
    }),
  list: () => api.get<{ skills: Skill[]; count: number }>("/agents/skills"),
  create: (body: {
    name: string;
    description?: string;
    body?: string;
    scope?: "user" | "global";
    shared_roles?: string[];
  }) => api.post<Skill>("/agents/skills", body),
  /** Share with exactly these roles; the owner (roles they hold) or a security admin. */
  share: (id: string, roles: string[]) =>
    api.put<{ skill_id: string; roles: string[] }>(
      `/agents/skills/${encodeURIComponent(id)}/sharing`,
      { roles },
    ),
  remove: (id: string) =>
    api.delete<void>(`/agents/skills/${encodeURIComponent(id)}`),
};

// ── Agent access roles + Verify Access ─────────────────────────

export type AgentRole = {
  role_name: string;
  grant_type: string;
  verified: boolean;
  verified_at: string | null;
};

export type AccessCheckItem = {
  kind: string;
  name: string;
  granted: boolean;
  detail: string;
};

export type AccessCheckResult = {
  role_name: string;
  all_granted: boolean;
  items: AccessCheckItem[];
  checked_at: string;
};

// ── Custom tools ───────────────────────────────────────────────

export type CustomTool = {
  tool_id: string;
  owner_name: string;
  name: string;
  description: string;
  kind: "function" | "procedure";
  database_name: string | null;
  function_name: string | null;
  definition: {
    args?: string[];
    parameters?: {
      name: string;
      type: string;
      description?: string;
      required?: boolean;
    }[];
    statements?: string[];
    /** 'result' returns rows to the model; 'run' executes with no return. */
    output_mode?: "result" | "run";
  };
  created_at: string;
  updated_at: string;
};

// ── Observability ──────────────────────────────────────────────

export type UsageSummary = {
  total_sessions: number;
  total_tokens: number;
  total_active_users: number;
  series: { date: string; sessions: number; tokens: number }[];
};

export type SessionRow = {
  thread_id: string;
  title: string;
  user_name: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  total_tokens: number;
  first_input: string;
  /** The active role of the conversation's first question. */
  active_role?: string | null;
  /** Questions asked. */
  turns?: number;
  tool_calls?: number;
  /** Summed answer time; null while the conversation is running. */
  duration_ms?: number | null;
  attachments?: number;
  status?: "running" | "guard_refused" | "step_failed" | "completed";
  /** The model of the last answer. */
  model_name?: string | null;
};

/** One step in an assistant turn's trace, as recorded by the loop. */
/** One harness guard decision, recorded on the trace and streamed live. */
export type GuardDecision = {
  rule_id: string;
  stage: string;
  action: "blocked" | "hinted" | "flagged" | "redacted";
  tool_name: string;
  message: string;
  source: "platform" | "agent";
  tool_call_id?: string;
  locations?: { row?: number; column?: string; field?: string; snippet?: string }[];
};

export type TraceStep =
  | { kind: "memory"; action: "saved"; status: "done"; text: string }
  | {
      /** The protocol v2 events the turn streamed, in order (without the terminal event). */
      kind: "event_journal";
      protocol_version: number;
      events: { event: string; data: Record<string, unknown> }[];
    }
  | {
      kind: "reasoning";
      phase: string;
      text: string;
      status?: "running" | "done" | "failed";
      step_id?: string;
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      /** One provider request. It exposes timing and purpose, never hidden CoT. */
      kind: "provider";
      step_id?: string;
      purpose: "planning" | "response";
      status: "running" | "done" | "failed";
      started_offset_ms?: number;
      duration_ms?: number;
      error?: string;
      /** The model that answered this call. */
      model?: string;
      /** The tools this call picked, with redacted arguments. */
      tool_calls?: { name: string; arguments: Record<string, string> }[];
      /** This call's own token usage. */
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    }
  | {
      /** The files sent with the question, as the turn read them (name, type, size). */
      kind: "attachments";
      step_id?: string;
      files: { name: string; media_type: string; size_bytes: number }[];
      status?: "done";
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      /** What the agent said it would do before a tool call: figure-free and screened. */
      kind: "narration";
      step_id?: string;
      text: string;
      status?: "done";
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      kind: "tool";
      step_id?: string;
      tool_call_id?: string;
      run_id?: string;
      workflow?: WorkflowProvenance;
      workflow_provenance?: WorkflowProvenance;
      name: string;
      preview: string;
      arguments: Record<string, string>;
      status: "running" | "done" | "failed";
      error?: string;
      /** The table the active role could not read and the person's own roles that can. */
      access_denied?: { object: string; role?: string | null; roles_with_access?: string[] };
      /** What the tool did, for a reader who opens the step. Redacted. */
      detail?: string;
      stage?: string;
      status_text?: string;
      started_offset_ms?: number;
      duration_ms?: number;
      progress?: {
        stage: string;
        text: string;
        at_offset_ms?: number;
        duration_ms?: number;
      }[];
      /** Tool-specific, bounded, credential-free observability payload. */
      trace_detail?: Record<string, unknown>;
      /** Evidence accepted by LakeSpace's verifier for final composition. */
      evidence_id?: string;
    }
  | {
      kind: "runtime_decision";
      step_id?: string;
      intent: string;
      harness_mode: "fast" | "guided" | "strict";
      selected_tools: string[];
      selected_skills: string[];
      semantic_model_ids: string[];
      semantic_view_ids?: string[];
      prompt_telemetry: Record<string, number>;
      status: "done";
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      kind: "state";
      step_id?: string;
      state: string;
      status: "done";
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      kind: "active_state";
      step_id?: string;
      state: Record<string, unknown>;
      status: "done";
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      kind: "turn_outcome";
      finish_reason: string;
      /** What the turn ended as (schema version 1); absent on turns stored before it. */
      outcome?: unknown;
    }
  | ({ kind: "guard" } & GuardDecision)
  | {
      kind: "answer";
      step_id?: string;
      started_offset_ms?: number;
      duration_ms?: number;
    }
  | {
      kind: "text";
      content_index: number;
      content_id?: string;
      text: string;
    }
  /** A result grid the turn rendered, recorded so a reload can show it again. */
  | ({ kind: 'ui'; content_index: number; content_id: string } & import('../studio/runtime/components/block').UiBlock)
  | {
      kind: "table";
      semantic_provenance_ref?: string;
      content_index?: number;
      content_id?: string;
      tool_call_id?: string;
      title?: string;
      columns: string[];
      rows: (string | number | null)[][];
      truncated?: boolean;
    }
  /** A chart the turn rendered. `chart_spec` is Vega-Lite v5 JSON; the viz
   *  worksheet and its presentation model ride along when the viz core built it. */
  | {
      kind: "chart";
      content_index?: number;
      content_id?: string;
      tool_call_id: string;
      chart_spec: string;
      viz_spec?: Record<string, unknown> | null;
      presmodel?: import("../viz/types").PresModel | null;
      source_tool_call_id?: string;
    }
  /** A registry component the answer showed (native chart, KPI tiles, map). */
  | {
      kind: "component";
      content_index: number;
      content_id: string;
      tool_call_id?: string | null;
      component: string;
      version: number;
      props: Record<string, unknown>;
    }
  /** A dashboard artifact the turn created, replayable from Artifacts. */
  | ({ kind: "dashboard"; content_index: number; content_id: string } & import("../viz/types").DashboardArtifactBlock)
  /** Sources a semantic search cited. */
  | {
      kind: "citation";
      content_index?: number;
      content_id?: string;
      citations: { title?: string; source?: string; snippet?: string }[];
    }
  /** A context-management note (NOVA-124). */
  | {
      kind: "context";
      step_id?: string;
      dropped_turns?: number;
      cleared_tool_results?: number;
      started_offset_ms?: number;
      duration_ms?: number;
    };

export type ThreadTurn = {
  message_id: string;
  seq: number;
  role: string;
  content: string;
  model_name: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  created_at: string;
  /** The assistant turn's ordered trace; empty on user turns. */
  steps: TraceStep[];
  /** The system prompt sent to the model for this turn. */
  instructions: string | null;
  /** The role the question was asked under. */
  active_role?: string | null;
  /**
   * Files sent with a question: name, size, type and a table's row count,
   * never their content.
   */
  attachments?: { name: string; size_bytes: number; media_type: string; table_rows?: number; width_pixels?: number; height_pixels?: number }[];
};

export type ThreadTrace = {
  thread_id: string;
  title: string;
  user_name: string;
  agent_id: string | null;
  created_at: string;
  updated_at: string;
  total_tokens: number;
  turns: ThreadTurn[];
  /** Another person's conversation, opened by a security administrator: read-only and audited. */
  read_only?: boolean;
};

export const agentAccessApi = {
  list: (agentId: string) =>
    api.get<{ roles: AgentRole[]; count: number }>(
      `/agents/${encodeURIComponent(agentId)}/access`,
    ),
  add: (
    agentId: string,
    roleName: string,
    grantType: "USAGE" | "OWNERSHIP" = "USAGE",
  ) =>
    api.post<AgentRole>(`/agents/${encodeURIComponent(agentId)}/access`, {
      role_name: roleName,
      grant_type: grantType,
    }),
  remove: (agentId: string, roleName: string) =>
    api.delete<void>(
      `/agents/${encodeURIComponent(agentId)}/access/${encodeURIComponent(roleName)}`,
    ),
  verify: (agentId: string, roleName: string) =>
    api.post<AccessCheckResult>(
      `/agents/${encodeURIComponent(agentId)}/access/verify`,
      { role_name: roleName },
    ),
};

export const customToolsApi = {
  list: () =>
    api.get<{ tools: CustomTool[]; count: number }>("/agents/custom-tools"),
  create: (body: {
    name: string;
    description?: string;
    kind: "function" | "procedure";
    database_name?: string | null;
    function_name?: string | null;
    definition?: CustomTool["definition"];
  }) => api.post<CustomTool>("/agents/custom-tools", body),
  update: (id: string, body: Partial<CustomTool>) =>
    api.put<CustomTool>(`/agents/custom-tools/${encodeURIComponent(id)}`, body),
  remove: (id: string) =>
    api.delete<void>(`/agents/custom-tools/${encodeURIComponent(id)}`),
};

export const observabilityApi = {
  usage: (agentId: string, days = 7) =>
    api.get<UsageSummary>(
      `/agents/${encodeURIComponent(agentId)}/observability/usage?days=${days}`,
    ),
  sessions: (agentId: string, limit = 100) =>
    api.get<{ sessions: SessionRow[] }>(
      `/agents/${encodeURIComponent(agentId)}/observability/sessions?limit=${limit}`,
    ),
  trace: (agentId: string, threadId: string) =>
    api.get<ThreadTrace>(
      `/agents/${encodeURIComponent(agentId)}/observability/sessions/${encodeURIComponent(threadId)}`,
    ),
};

// ── Roles picker (Access dropdown) ─────────────────────────────

export const rolesApi = {
  list: () => api.get<{ roles: string[]; count: number }>("/agents/roles"),
};

// ── Custom tool parameters ─────────────────────────────────────

export type CustomToolParameter = {
  name: string;
  type: string;
  description: string;
  required: boolean;
};
