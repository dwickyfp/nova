"""Agent Studio API schemas — request/response contracts.

Field names mirror the columns in ``repository.py`` so the service layer is a
straight pass-through. The contracts are frozen in
``docs/specs/nova-12-agent-studio-implementation-plan.md`` §4.

Nothing here can carry a credential: an agent is configuration (instructions,
tool names, skill names, a semantic-model id), a semantic model is parsed Ossie
metadata, and a skill is a Markdown playbook. All three are screened before
storage. Agents bind published Semantic Views by ID; legacy model ID fields are
read only after migration.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator

from app.modules.agents.harness import HarnessPolicy
from app.modules.agents.resources import ResourceBindings

#: Which tools an agent bundles. A tool not in this set is never registered for
#: the agent, so the model cannot call it.
AgentToolName = str

#: Consent policy, a single behaviour: read-only tools run without a prompt (the
#: caller's role governs what they read) and every other action asks. The former
#: ``ask_every_tool`` value is refused on write and read back as this one.
AgentPolicy = Literal["auto_read_only"]

#: Loop limits. ``analyst`` lets an agent drill down after its first result;
#: ``deep`` runs only as an asynchronous Deep Research run.
BudgetProfile = Literal["fast", "analyst", "deep"]

Visibility = Literal["private", "shared"]


def _as_utc(value: datetime) -> datetime:
    # Metadata stores naive UTC; without a zone the browser reads it as local time.
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


UtcDatetime = Annotated[datetime, AfterValidator(_as_utc)]


class AgentUsageDay(BaseModel):
    date: str
    answered: int = 0
    unanswered: int = 0


class AgentUsageRole(BaseModel):
    role: str
    questions: int = 0


class AgentAskedQuestion(BaseModel):
    question: str
    times: int = 0
    rated: int = 0
    helpful: int = 0
    last_asked: str | None = None


class AgentUsageDetail(BaseModel):
    """One agent's usage over a window, for its owner or a security admin."""

    days: int
    questions: int = 0
    questions_prior: int = 0
    people: int = 0
    rated: int = 0
    helpful: int = 0
    avg_seconds: float | None = None
    tokens: int = 0
    #: What the tokens cost at the prices an admin set; None when no price is set.
    cost: float | None = None
    per_day: list[AgentUsageDay] = Field(default_factory=list)
    by_role: list[AgentUsageRole] = Field(default_factory=list)
    most_asked: list[AgentAskedQuestion] = Field(default_factory=list)


class AgentViewAccess(BaseModel):
    id: str
    name: str
    description: str = ""
    metrics: int = 0
    readable_metrics: int = 0
    available: bool = True


class AgentTableAccess(BaseModel):
    table: str
    columns: list[str] = Field(default_factory=list)
    #: Bound columns the viewer's active role sees masked.
    masked: list[str] = Field(default_factory=list)


class AgentDataAccess(BaseModel):
    """An agent's bound data as the viewer's active role reads it (frame 11a)."""

    role: str
    views: list[AgentViewAccess] = Field(default_factory=list)
    tables: list[AgentTableAccess] = Field(default_factory=list)


class AgentUsage(BaseModel):
    """How an agent is used: counts only, never a question or a person."""

    questions: int = 0
    questions_prior: int = 0
    rated: int = 0
    helpful: int = 0
    rated_prior: int = 0
    helpful_prior: int = 0
    #: Median completed answer time in seconds, last 7 days and the 7 before.
    p50_seconds: float | None = None
    p50_seconds_prior: float | None = None


class AgentView(BaseModel):
    agent_id: str
    owner_name: str
    database_name: str | None = None
    schema_name: str | None = None
    name: str
    description: str = ""
    avatar: str | None = None
    color: str | None = None
    model_provider_id: str | None = None
    model_name: str | None = None
    instructions_response: str = ""
    instructions_orchestration: str = ""
    response_style: str | None = None
    sample_questions: list[str] = Field(default_factory=list)
    #: Questions the caller has asked this agent (their own runs; run rows are
    #: personal). Home pin captions read "Agent · 312 questions" (frame 01e).
    question_count: int | None = None
    #: A paused agent stays configured but takes no new questions.
    paused: bool = False
    #: Draft: no data source chosen yet, so it cannot answer (frame 10).
    lifecycle: Literal["active", "paused", "draft"] = "active"
    #: Counts for the Agents page, for agents the caller may open (frame 10).
    usage: AgentUsage | None = None
    budget_seconds: int | None = None
    budget_tokens: int | None = None
    tool_not_accessible: str = "accept"
    default_tools: list[str] = Field(default_factory=list)
    default_skills: list[str] = Field(default_factory=list)
    discoverable_skills: list[str] = Field(default_factory=list)
    compiled_instructions: dict = Field(default_factory=dict)
    harness_mode: Literal["auto", "fast", "guided", "strict"] = "auto"
    budget_profile: BudgetProfile = "analyst"
    policy: AgentPolicy = "auto_read_only"

    @field_validator("policy", mode="before")
    @classmethod
    def _one_policy(cls, _value: object) -> str:
        # Agents saved with the retired ``ask_every_tool`` behave like every other.
        return "auto_read_only"
    semantic_model_id: str | None = None
    semantic_model_ids: list[str] = Field(default_factory=list)
    semantic_view_ids: list[str] = Field(default_factory=list)
    visibility: Visibility = "private"
    created_at: UtcDatetime
    updated_at: UtcDatetime
    resource_bindings: ResourceBindings = Field(default_factory=ResourceBindings)
    config_revision: str | None = None
    release_manifest_id: str | None = None
    harness_policy: HarnessPolicy = Field(default_factory=HarnessPolicy)
    evaluation_status: str = "unevaluated"


class AgentAccessGap(BaseModel):
    agent_id: str
    name: str


class AgentListResponse(BaseModel):
    agents: list[AgentView]
    count: int
    #: The caller's own agents Studio leaves out until the active role's access is verified.
    needs_access: list[AgentAccessGap] = Field(default_factory=list)
    #: The listed agents' figures together (frame 10 metric cards).
    usage_total: AgentUsage | None = None


class AgentCreateRequest(BaseModel):
    resource_bindings: ResourceBindings = Field(default_factory=ResourceBindings)
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    database_name: str | None = None
    schema_name: str | None = None
    avatar: str | None = None
    color: str | None = None
    model_provider_id: str | None = None
    model_name: str | None = None
    instructions_response: str = ""
    instructions_orchestration: str = ""
    response_style: str | None = None
    sample_questions: list[str] = Field(default_factory=list)
    budget_seconds: int | None = Field(default=None, ge=1, le=3600)
    budget_tokens: int | None = Field(default=None, ge=1)
    tool_not_accessible: Literal["accept", "reject"] = "accept"
    default_tools: list[AgentToolName] = Field(default_factory=list)
    default_skills: list[str] = Field(default_factory=list)
    discoverable_skills: list[str] = Field(default_factory=list)
    harness_mode: Literal["auto", "fast", "guided", "strict"] = "auto"
    budget_profile: BudgetProfile = "analyst"
    policy: AgentPolicy = "auto_read_only"
    semantic_model_id: str | None = None
    semantic_model_ids: list[str] = Field(default_factory=list)
    semantic_view_ids: list[str] = Field(default_factory=list)
    visibility: Visibility = "private"
    harness_policy: HarnessPolicy = Field(default_factory=HarnessPolicy)


class AgentUpdateRequest(BaseModel):
    """Every field optional — a PATCH semantics update."""

    resource_bindings: ResourceBindings | None = None
    paused: bool | None = None

    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = None
    database_name: str | None = None
    schema_name: str | None = None
    avatar: str | None = None
    color: str | None = None
    model_provider_id: str | None = None
    model_name: str | None = None
    instructions_response: str | None = None
    instructions_orchestration: str | None = None
    response_style: str | None = None
    sample_questions: list[str] | None = None
    budget_seconds: int | None = Field(default=None, ge=1, le=3600)
    budget_tokens: int | None = Field(default=None, ge=1)
    tool_not_accessible: Literal["accept", "reject"] | None = None
    default_tools: list[AgentToolName] | None = None
    default_skills: list[str] | None = None
    discoverable_skills: list[str] | None = None
    harness_mode: Literal["auto", "fast", "guided", "strict"] | None = None
    budget_profile: BudgetProfile | None = None
    policy: AgentPolicy | None = None
    semantic_model_id: str | None = None
    semantic_model_ids: list[str] | None = None
    semantic_view_ids: list[str] | None = None
    visibility: Visibility | None = None
    harness_policy: HarnessPolicy | None = None


class SemanticModelView(BaseModel):
    semantic_model_id: str
    owner_name: str
    name: str
    description: str = ""
    database_name: str | None = None
    schema_name: str | None = None
    ossie_version: str
    definition: dict = Field(default_factory=dict)
    source_file_id: str | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime


class SemanticModelListResponse(BaseModel):
    models: list[SemanticModelView]
    count: int


class SemanticModelCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    database_name: str | None = None
    schema_name: str | None = None
    #: The Ossie document (YAML or JSON) as text. Parsed and version-pinned by
    #: the semantic parser before it is stored.
    definition: str
    source_file_id: str | None = None


class SemanticValidateRequest(BaseModel):
    definition: str


class SemanticValidateResponse(BaseModel):
    valid: bool
    ossie_version: str | None = None
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    #: Summary counts so the builder can render a preview without a second call.
    dataset_count: int = 0
    metric_count: int = 0
    relationship_count: int = 0


class SemanticPreviewRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)


class SemanticPreviewResponse(BaseModel):
    semantic_model_id: str
    model_fingerprint: str
    semantic_plan: dict
    generated_sql: str
    confidence: dict
    relationship_path: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class SemanticLintView(BaseModel):
    code: str
    severity: str
    message: str
    object_name: str | None = None


class SemanticLintResponse(BaseModel):
    semantic_model_id: str
    model_fingerprint: str
    valid: bool
    errors: list[str] = Field(default_factory=list)
    findings: list[SemanticLintView] = Field(default_factory=list)
    quality: dict = Field(default_factory=dict)


class VerifiedQueryCreateRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)
    semantic_plan: dict
    verified_sql: str = Field(min_length=1, max_length=100_000)
    expected_result_signature: str | None = Field(default=None, max_length=256)
    tags: list[str] = Field(default_factory=list)


class VerifiedQueryView(BaseModel):
    verified_query_id: str
    semantic_model_id: str
    model_fingerprint: str
    question: str
    semantic_plan: dict
    verified_sql: str
    expected_result_signature: str | None = None
    verified_by: str
    verified_at: UtcDatetime
    tags: list[str] = Field(default_factory=list)
    usage_count: int = 0
    success_count: int = 0


class VerifiedQueryListResponse(BaseModel):
    queries: list[VerifiedQueryView]
    count: int


class SemanticQualityCase(BaseModel):
    verified_query_id: str
    question: str
    status: Literal["matched", "changed"]


class SemanticQualityLabResponse(BaseModel):
    semantic_model_id: str
    model_fingerprint: str
    total: int
    matched: int
    changed: int
    cases: list[SemanticQualityCase]


class RuleProposalCreateRequest(BaseModel):
    agent_id: str = Field(min_length=1, max_length=64)
    memory_id: str = Field(min_length=1, max_length=64)
    metric_name: str = Field(min_length=1, max_length=160)
    proposed_expression: str = Field(min_length=1, max_length=4000)


class RuleProposalView(BaseModel):
    proposal_id: str
    owner_name: str
    agent_id: str
    role_name: str
    memory_id: str
    semantic_model_id: str
    metric_name: str
    prior_expression: str
    proposed_expression: str
    prior_fingerprint: str
    proposed_fingerprint: str
    proposal_kind: Literal["metric", "autopilot"] = "metric"
    details: dict | None = None
    status: Literal["pending", "approved", "rejected"]
    previewed_at: UtcDatetime | None = None
    reviewed_by: str | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime


class RuleProposalListResponse(BaseModel):
    proposals: list[RuleProposalView]
    count: int


class RuleProposalPreviewResponse(BaseModel):
    proposal_id: str
    prior_sql: str
    proposed_sql: str
    prior_value: str | None
    proposed_value: str | None
    metric_name: str
    model_fingerprint: str


class SkillFileView(BaseModel):
    name: str
    media_type: str
    size_bytes: int


class SkillView(BaseModel):
    skill_id: str
    owner_name: str
    name: str
    description: str = ""
    body: str = ""
    scope: str = "user"
    source: Literal["builtin", "user"] = "user"
    read_only: bool = False
    #: Whether Studio agents may select it; platform skills for the Console
    #: assistant only (SQL authoring, administration) are False.
    for_agents: bool = True
    #: Reference files kept beside SKILL.md: name, type and size, never content.
    files: list[SkillFileView] = Field(default_factory=list)
    #: Frame 12: agents you can open that load it, your uses in the last 30
    #: days, and how many numbered steps (or bulleted rules) its body has.
    used_by: int | None = None
    uses_30d: int | None = None
    body_kind: Literal["steps", "rules"] | None = None
    body_count: int | None = None
    #: Roles the skill is shared with (0085). The owner sees them all; someone
    #: it is shared with sees the role it reaches them through.
    shared_roles: list[str] = Field(default_factory=list)
    #: How many times it was saved; an import over it adds the next version.
    version: int | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime


class SkillListResponse(BaseModel):
    skills: list[SkillView]
    count: int


class SkillCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128, pattern=r"^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$")
    description: str = Field(default="", max_length=1024)
    body: str = Field(min_length=1, max_length=5 * 1024 * 1024)
    scope: Literal["user", "global"] = "user"
    #: Roles to share the new skill with; roles you hold (0085).
    shared_roles: list[str] = Field(default_factory=list, max_length=32)


class SkillSharingRequest(BaseModel):
    roles: list[str] = Field(default_factory=list, max_length=32)
    #: A security admin names the owner of someone else's skill.
    owner_name: str | None = Field(default=None, max_length=128)


class SkillSharingResponse(BaseModel):
    skill_id: str
    roles: list[str]


# ── MCP servers and tools (Tools Registry) ─────────────────────

McpTransport = Literal["http", "sse", "stdio"]
McpAuthMode = Literal["none", "token", "oauth"]


class McpOAuthView(BaseModel):
    issuer: str | None = None
    client_id: str | None = None
    #: ``dynamic`` (RFC 7591) or ``manual``.
    registration: str | None = None
    scopes: list[str] = Field(default_factory=list)
    #: A client secret is stored (write-only).
    confidential: bool = False


class McpSignInRequest(BaseModel):
    """How an MCP server is signed in to (administrators)."""

    model_config = ConfigDict(extra="forbid")

    mode: McpAuthMode
    #: For ``token``: replaces the shared auth headers (write-only).
    auth_headers: dict[str, str] | None = None
    #: For ``oauth``: this page's callback address on the administrator's origin.
    redirect_uri: str | None = Field(default=None, max_length=1024)
    client_id: str | None = Field(default=None, max_length=256)
    #: Write-only; stored encrypted.
    client_secret: str | None = Field(default=None, max_length=4096)
    scopes: list[str] = Field(default_factory=list, max_length=32)
    #: Only when the server publishes no OAuth metadata.
    authorization_endpoint: str | None = Field(default=None, max_length=1024)
    token_endpoint: str | None = Field(default=None, max_length=1024)


class McpOAuthProbeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: str = Field(min_length=1, max_length=1024)


class McpOAuthProbeResponse(BaseModel):
    ok: bool
    issuer: str | None = None
    #: LakeSpace can register itself, so no client ID is needed.
    dynamic_registration: bool = False
    scopes_supported: list[str] = Field(default_factory=list)
    error: str | None = None


class McpOAuthStartResponse(BaseModel):
    authorization_url: str


class McpOAuthCallbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    state: str = Field(min_length=32, max_length=128)
    code: str = Field(min_length=1, max_length=2048)
    iss: str | None = Field(default=None, max_length=1024)


class McpOAuthCallbackResponse(BaseModel):
    server_id: str
    name: str


class McpOAuthConnection(BaseModel):
    server_id: str
    expires_at: UtcDatetime | None = None
    #: The sign-in renews itself (a refresh token is stored).
    renews: bool = False


class McpServerView(BaseModel):
    server_id: str
    owner_name: str
    name: str
    description: str = ""
    transport: McpTransport = "http"
    endpoint: str | None = None
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    is_active: bool = True
    last_status: str | None = None
    #: Names of the auth headers that are set. Values are write-only.
    auth_header_names: list[str] = Field(default_factory=list)
    #: How the server is signed in to: nothing, one shared token, or each person's OAuth.
    auth_mode: McpAuthMode = "token"
    #: The OAuth setup an administrator sees (never a secret).
    oauth: McpOAuthView | None = None
    #: Whether the person reading has signed in (OAuth servers only).
    signed_in: bool | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime


class McpServerListResponse(BaseModel):
    servers: list[McpServerView]
    count: int


class McpServerCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    transport: McpTransport = "http"
    endpoint: str | None = Field(default=None, max_length=1024)
    command: str | None = Field(default=None, max_length=1024)
    args: list[str] = Field(default_factory=list)
    is_active: bool = True
    #: Write-only auth headers (for example ``Authorization``), stored encrypted.
    auth_headers: dict[str, str] | None = None


class McpServerUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = None
    transport: McpTransport | None = None
    endpoint: str | None = Field(default=None, max_length=1024)
    command: str | None = Field(default=None, max_length=1024)
    args: list[str] | None = None
    is_active: bool | None = None
    #: Replaces every saved auth header; ``{}`` removes them. Omit to keep them.
    auth_headers: dict[str, str] | None = None


class McpDiscoverResponse(BaseModel):
    """Result of one discovery attempt against an MCP server."""

    ok: bool
    status: str
    tools_discovered: int = 0
    error: str | None = None


class ToolView(BaseModel):
    tool_id: str
    owner_name: str
    name: str
    description: str = ""
    source: str
    input_schema: dict = Field(default_factory=dict)
    is_enabled: bool = True
    #: MCP only: the server's annotation hints from the last Discover. Shown
    #: as information; they do not change how a call runs.
    annotations: dict = Field(default_factory=dict)
    created_at: UtcDatetime
    updated_at: UtcDatetime


class ToolListResponse(BaseModel):
    tools: list[ToolView]
    count: int


class ToolCreateRequest(BaseModel):
    """Register one tool by hand (the builtin catalog is seeded, not created)."""

    name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=1024)
    source: str = Field(default="builtin", max_length=160)
    input_schema: dict = Field(default_factory=dict)
    is_enabled: bool = True


class ToolToggleRequest(BaseModel):
    is_enabled: bool


# ── Agent access roles ─────────────────────────────────────────


class AgentRoleView(BaseModel):
    role_name: str
    grant_type: str = "USAGE"
    verified: bool = False
    verified_at: UtcDatetime | None = None


class AgentRoleListResponse(BaseModel):
    roles: list[AgentRoleView]
    count: int


class AgentRoleAddRequest(BaseModel):
    role_name: str = Field(min_length=1, max_length=128)
    grant_type: Literal["USAGE", "OWNERSHIP"] = "USAGE"


class AccessCheckItem(BaseModel):
    """One thing the agent uses, and whether a role can reach it."""

    kind: str  # function | table | resource_group | agent
    name: str
    granted: bool
    detail: str = ""


class AccessCheckResponse(BaseModel):
    role_name: str
    all_granted: bool
    items: list[AccessCheckItem]
    checked_at: UtcDatetime


# ── Custom tools ───────────────────────────────────────────────

CustomToolKind = Literal["function", "procedure"]


class CustomToolView(BaseModel):
    tool_id: str
    owner_name: str
    name: str
    description: str = ""
    kind: CustomToolKind
    database_name: str | None = None
    function_name: str | None = None
    definition: dict = Field(default_factory=dict)
    created_at: UtcDatetime
    updated_at: UtcDatetime


class CustomToolListResponse(BaseModel):
    tools: list[CustomToolView]
    count: int


class CustomToolCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    kind: CustomToolKind
    database_name: str | None = Field(default=None, max_length=128)
    function_name: str | None = Field(default=None, max_length=256)
    #: For ``function``: ``{"args": [...]}``. For ``procedure``:
    #: ``{"parameters": [{name,type,description,required}], "statements": ["SELECT ..."]}``
    definition: dict = Field(default_factory=dict)


class CustomToolUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = None
    kind: CustomToolKind | None = None
    database_name: str | None = Field(default=None, max_length=128)
    function_name: str | None = Field(default=None, max_length=256)
    definition: dict | None = None
