"""Agent Studio service — compose an agent into a runnable assistant loop.

This module is the seam between the Phase 12 configuration (agents, semantic
models, skills) and the bounded intelligence loop. It builds the structural tool
registry and compact compiled context from agent configuration; the loop then
applies per-turn routing and gating.

The semantic-model grounding is injected into the tools' context (later stages),
not into the prompt as free text, so the model reasons over structured metadata.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, replace
from typing import Any

from app.modules.agents.prompt import build_system_prompt
from app.modules.agents.registry import add_custom_tools, add_mcp_tools, build_registry
from app.modules.agents.repository import agent_repository
from app.modules.assistant.intelligence import SkillDefinition
from app.modules.assistant.skill_registry import skill_library
from app.modules.assistant.tools import ToolRegistry

logger = logging.getLogger(__name__)

#: Defaults when an agent leaves a budget unset. They mirror the loop's own
#: defaults (NOVA-61 §9) so an unconfigured agent is no less bounded.
DEFAULT_BUDGET_SECONDS = 60
MAX_BUDGET_SECONDS = 3600

#: Bounds for an agent's context token budget (NOVA-124). A token budget of zero
#: or less means "use the loop default"; it is clamped to a sane ceiling so a
#: misconfigured agent cannot ask for an unbounded request.
MIN_CONTEXT_TOKEN_BUDGET = 1_000
MAX_CONTEXT_TOKEN_BUDGET = 120_000


@dataclass(frozen=True)
class LoopLimits:
    """Iteration, wall-clock and per-tool caps for one agent turn."""

    max_iterations: int
    time_budget_seconds: int
    max_calls_per_tool: int
    #: Total model tokens one turn may spend; near it the loop composes its answer.
    spend_tokens: int


#: ``analyst`` (the default) leaves room to drill down after the first result.
#: ``deep`` is for asynchronous runs; an interactive turn asking for it gets ``analyst``.
BUDGET_PROFILES = {
    "fast": LoopLimits(
        max_iterations=8, time_budget_seconds=60, max_calls_per_tool=2, spend_tokens=120_000,
    ),
    "analyst": LoopLimits(
        max_iterations=16, time_budget_seconds=180, max_calls_per_tool=6, spend_tokens=320_000,
    ),
    "deep": LoopLimits(
        max_iterations=40, time_budget_seconds=1800, max_calls_per_tool=10, spend_tokens=1_000_000,
    ),
}


def loop_limits(agent: dict[str, Any], *, interactive: bool = True) -> LoopLimits:
    """The limits for one agent turn. An explicit ``budget_seconds`` still wins."""
    name = str(agent.get("budget_profile") or "analyst")
    if name not in BUDGET_PROFILES or (interactive and name == "deep"):
        name = "analyst"
    profile = BUDGET_PROFILES[name]
    seconds = agent.get("budget_seconds")
    if isinstance(seconds, int) and not isinstance(seconds, bool) and seconds > 0:
        return replace(profile, time_budget_seconds=min(seconds, MAX_BUDGET_SECONDS))
    return profile


class AgentNotFoundError(LookupError):
    """The agent does not exist or does not belong to the caller."""


class AgentService:
    """Loads an agent and assembles its loop inputs."""

    async def load(self, agent_id: str, *, owner_name: str) -> dict[str, Any]:
        agent = await agent_repository.get_agent(agent_id, owner_name=owner_name)
        if agent is None:
            raise AgentNotFoundError(agent_id)
        return agent

    async def build_loop_inputs(
        self,
        agent: dict[str, Any],
        *,
        disabled_skills: frozenset[str] = frozenset(),
        blocked_connectors: frozenset[str] = frozenset(),
        blocked_tools: frozenset[str] = frozenset(),
        trial: dict[str, Any] | None = None,
    ) -> tuple[ToolRegistry, str, int, int | None]:
        """Return ``(registry, system_prompt, time_budget_seconds, token_budget)``.

        Default skills are loaded into trusted task-procedure context here.
        Discoverable skills stay out of the prompt until the turn plan selects
        one for a turn. The global catalog is never dumped into model context.

        ``token_budget`` is the agent's context-window budget (NOVA-124), or
        ``None`` when the agent leaves it unset so the loop default applies. It
        is clamped to a sane range: a context budget below the skill prompt cost
        would make every turn overflow, and one above the model window defeats
        the purpose.

        ``disabled_skills``, ``blocked_connectors`` and ``blocked_tools`` are the
        caller's Capabilities switches: those skills, connectors and connector
        tools stay out of this turn. They only narrow what the agent offers.
        """
        from app.modules.agents.skill_author import SKILL_AUTHOR_ID

        if agent.get("agent_id") == SKILL_AUTHOR_ID:
            from app.modules.agents.personal_skills import SKILL_AUTHORING_PROMPT

            prompt = build_system_prompt({"name": "Nova Studio"}, actual_tools=[])
            return ToolRegistry(), prompt + "\n\n" + SKILL_AUTHORING_PROMPT, 60, 16000

        from app.modules.agents.releases import assert_tool_contracts, load_runtime_manifest

        manifest = await load_runtime_manifest(agent)
        if manifest:
            agent = {
                **agent,
                **manifest["dependencies"]["configuration"],
                "compiled_instructions": manifest["dependencies"].get("compiled_instructions", {}),
            }
        if trial:
            # Unsaved instructions (Test agent): recompiled from the trial text.
            agent = {**agent, **trial, "compiled_instructions": {}}
        registry = build_registry(agent)
        await add_custom_tools(registry, agent)
        await add_mcp_tools(
            registry, agent, blocked_servers=blocked_connectors, blocked_tools=blocked_tools
        )
        from app.modules.agents.tool_policy import apply_tool_policies

        # Tools an admin turned off leave the registry; the rest carry their
        # approval policy to the consent gate (0078).
        await apply_tool_policies(registry, agent)

        from app.modules.agents.tools.describe_agent import DescribeAgentTool

        registry.register(
            DescribeAgentTool(
                registry,
                name=str(agent.get("name") or ""),
                resources=agent.get("resource_bindings"),
            )
        )

        if manifest:
            assert_tool_contracts(manifest, registry)
            registry.release_manifest = manifest

        requested_skills = _agent_skills(agent.get("default_skills"), agent.get("agent_id"))
        discoverable_skills = _agent_skills(agent.get("discoverable_skills"), agent.get("agent_id"))
        # Every ML-capable agent gets the trusted ML procedure on demand. It is
        # discoverable rather than default, so non-ML turns pay no prompt cost.
        if (
            "ml_execute" in registry.names()
            and "native-ml" not in requested_skills
            and "native-ml" not in discoverable_skills
        ):
            discoverable_skills.append("native-ml")
        skill_bodies: list[str] = []
        owner_name = str(agent.get("owner_name") or "")
        stored_skills = (
            await agent_repository.list_skills(owner_name=owner_name) if owner_name else []
        )
        user_skills = {str(skill["name"]): skill for skill in stored_skills}
        # A skill shared with the asking person's active role (0077) loads only
        # when the agent names it; the owner's own skill of that name wins. It
        # is instructions only: every read and tool call below still runs
        # under the role of the person asking.
        named = {*requested_skills, *discoverable_skills} - set(user_skills)
        if any(skill_library.get(name) is None for name in named):
            try:
                for skill in await agent_repository.list_shared_skills():
                    if skill["name"] in named:
                        user_skills.setdefault(str(skill["name"]), skill)
            except Exception:  # noqa: BLE001 - a missing shared skill is reported below
                logger.warning("Shared skills unavailable for this run", exc_info=True)
        discoverable_skills = list(
            dict.fromkeys(
                [
                    *discoverable_skills,
                    *(
                        name
                        for name in user_skills
                        if name not in requested_skills and not skill_library.get(name)
                    ),
                ]
            )
        )
        configured_names = set(requested_skills) | set(discoverable_skills)
        for name in configured_names:
            platform = skill_library.get(name)
            if platform is not None:
                registry.skill_definitions[name] = SkillDefinition(
                    name=name,
                    summary=platform.summary,
                    triggers=platform.triggers,
                    body=platform.body,
                    trust_level="platform_skill",
                )
                continue
            user_skill = user_skills.get(name)
            if user_skill is not None:
                body = str(user_skill.get("body") or "")
                if user_skill.get("files"):
                    from app.modules.agents.personal_skills import with_references

                    body = with_references(
                        body,
                        await agent_repository.skill_file_contents(
                            str(user_skill["skill_id"]),
                            owner_name=str(user_skill.get("owner_name") or owner_name),
                        ),
                    )
                registry.skill_definitions[name] = SkillDefinition(
                    name=name,
                    summary=str(user_skill.get("description") or ""),
                    triggers=tuple(
                        word.lower() for word in str(user_skill.get("description") or name).split()
                    ),
                    body=body,
                    trust_level="user_skill",
                )
        if requested_skills:
            missing = [s for s in requested_skills if s not in registry.skill_definitions]
            if missing:
                logger.warning(
                    "Agent %s selects unknown skill(s): %s",
                    agent.get("agent_id"),
                    ", ".join(missing),
                )
            skill_bodies = [
                registry.skill_definitions[name].prompt_body()
                for name in requested_skills
                if name in registry.skill_definitions
            ]

        if manifest:
            dependencies = manifest["dependencies"]
            registry.skill_definitions = {
                item["name"]: SkillDefinition(**{**item, "triggers": tuple(item["triggers"])})
                for item in dependencies["skills"]
                if _agent_skills([item["name"]], agent.get("agent_id"))
            }
            requested_skills = _agent_skills(dependencies["default_skills"], agent.get("agent_id"))
            discoverable_skills = _agent_skills(
                dependencies["discoverable_skills"], agent.get("agent_id")
            )
            skill_bodies = [
                registry.skill_definitions[name].prompt_body() for name in requested_skills
            ]
        if disabled_skills:
            requested_skills = [name for name in requested_skills if name not in disabled_skills]
            discoverable_skills = [
                name for name in discoverable_skills if name not in disabled_skills
            ]
            skill_bodies = [
                registry.skill_definitions[name].prompt_body()
                for name in requested_skills
                if name in registry.skill_definitions
            ]
            registry.skill_definitions = {
                name: definition
                for name, definition in registry.skill_definitions.items()
                if name not in disabled_skills
            }
        registry.default_skills = tuple(requested_skills)
        registry.discoverable_skills = tuple(discoverable_skills)
        policy = agent.get("harness_policy")
        registry.harness_policy = dict(policy) if isinstance(policy, dict) else {}
        if registry.get("load_skill") is not None:
            from app.modules.agents.tools.load_personal_skill import PersonalSkillLoader

            registry.register(PersonalSkillLoader(owner_name, registry.skill_definitions))

        system_prompt = build_system_prompt(
            agent,
            skill_bodies=skill_bodies,
            actual_tools=registry.names(),
        )
        if manifest:
            system_prompt = manifest["dependencies"]["compiled_prompt"]
        budget = loop_limits(agent).time_budget_seconds
        token_budget = _clamp_token_budget(agent.get("budget_tokens"))
        return registry, system_prompt, budget, token_budget


def _agent_skills(names: Any, agent_id: Any) -> list[str]:
    """The configured skill names a Studio agent may load.

    Platform skills written for the Console assistant (SQL authoring, account
    and stage administration) never reach a Studio agent, even when an older
    configuration or release still names them. User skills pass through.
    """
    kept: list[str] = []
    for name in names or []:
        if not name:
            continue
        platform = skill_library.get(name)
        if platform is not None and not platform.for_agents:
            logger.info("Agent %s: skipping assistant-only skill %s", agent_id, name)
            continue
        kept.append(name)
    return kept


def _clamp_token_budget(tokens: Any) -> int | None:
    """Clamp an agent's context token budget, or ``None`` to use the default.

    An unset or non-positive value yields ``None`` (the loop's default), so an
    agent created before this field existed behaves exactly as before.
    """
    if not isinstance(tokens, int) or isinstance(tokens, bool) or tokens <= 0:
        return None
    return max(MIN_CONTEXT_TOKEN_BUDGET, min(tokens, MAX_CONTEXT_TOKEN_BUDGET))


#: Process-wide service.
agent_service = AgentService()
