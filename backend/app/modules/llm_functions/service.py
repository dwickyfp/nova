"""LLM function aliases and the rendering of their ``AI_*`` SQL functions.

Aliases live in the PostgreSQL metadata store (``lakespace_meta.config_model_aliases``)
next to the AI registry. Every alias change goes through
``AIConfigurationService`` in one transaction. The LakeSpace gateway serves the
``AI_*`` functions itself and reads the selected alias for every batch, so no
engine function is installed and no function definition or registration job
is recorded (migration 0124 dropped the check that required one).

Flow:
  1. An administrator creates or changes an alias (function_type → provider + model).
  2. SQL users call AI_COMPLETE(), AI_SENTIMENT(), ... which reach the gateway.
  3. The gateway asks the app for each batch (``engine_api``) under the caller.
"""

import contextlib
import json
import logging
from typing import Any
from uuid import uuid4

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters
from app.common.metadata_actors import metadata_scope
from app.modules.access_control.security_context import SecurityContext
from app.modules.ai_ml.metadata_service import AIConfigurationService
from app.modules.ai_ml.repository import AIRegistryRepository
from app.modules.ai_ml.service import REGISTRY_READER
from app.modules.llm_functions.gateway import (
    llm_gateway,
)
from app.modules.llm_functions.registrations import FunctionRegistrationRepository
from app.modules.llm_functions.repository import AliasDefinition, ModelAliasRepository

logger = logging.getLogger(__name__)


# ── UDF Templates ─────────────────────────────────────────────
# Each template wraps ai_query() with a system prompt for the function type.
# The {config} placeholder is replaced with the resolved JSON config string.

UDF_TEMPLATES: dict[str, dict] = {
    "complete": {
        "function_name": "AI_COMPLETE",
        "params": ["prompt STRING"],
        "body": "ai_query(prompt, '{config}')",
        "system_prompt": "",
    },
    "sentiment": {
        "function_name": "AI_SENTIMENT",
        "params": ["txt STRING"],
        "body": (
            "ai_query(CONCAT('Analyze the sentiment of the following text. "
            'Reply with JSON: {"sentiment": '
            '"positive|negative|neutral|mixed", "confidence": '
            "0.0-1.0}\\n\\nText: ', txt), '{config}')"
        ),
        "system_prompt": (
            "Analyze the sentiment of the following text. Reply with JSON: "
            '{"sentiment": "positive|negative|neutral|mixed", "confidence": '
            "0.0-1.0}\n\nText: "
        ),
    },
    "classify": {
        "function_name": "AI_CLASSIFY",
        "params": ["txt STRING", "categories STRING"],
        "body": (
            "ai_query(CONCAT('Classify the following text into ONE of these "
            "categories: [', categories, ']. Reply with ONLY the category "
            "name, nothing else.\\n\\nText: ', txt), '{config}')"
        ),
        "system_prompt": (
            "Classify the following text into ONE of these categories: "
            "[{categories}]. Reply with ONLY the category name, nothing "
            "else.\n\nText: "
        ),
    },
    "summarize": {
        "function_name": "AI_SUMMARIZE",
        "params": ["txt STRING"],
        "body": (
            "ai_query(CONCAT('Summarize the following text concisely in 2-3 "
            "sentences:\\n\\n', txt), '{config}')"
        ),
        "system_prompt": "Summarize the following text concisely in 2-3 sentences:\n\n",
    },
    "extract": {
        "function_name": "AI_EXTRACT",
        "params": ["txt STRING", "json_schema STRING"],
        "body": (
            "ai_query(CONCAT('Extract structured information from the "
            "following text. Return as JSON matching this schema: ', "
            "json_schema, '. Reply with ONLY the JSON.\\n\\nText: ', txt), "
            "'{config}')"
        ),
        "system_prompt": (
            "Extract structured information from the following text. Return "
            "as JSON matching this schema: {json_schema}. Reply with ONLY the "
            "JSON.\n\nText: "
        ),
    },
    "translate": {
        "function_name": "AI_TRANSLATE",
        "params": ["txt STRING", "target_lang STRING"],
        "body": (
            "ai_query(CONCAT('Translate the following text to ', target_lang, "
            "'. Reply with ONLY the translation, no explanation.\\n\\nText: ', "
            "txt), '{config}')"
        ),
        "system_prompt": (
            "Translate the following text to {target_lang}. Reply with ONLY "
            "the translation, no explanation.\n\nText: "
        ),
    },
    "filter": {
        "function_name": "AI_FILTER",
        "params": ["txt STRING", "criteria STRING"],
        "body": (
            "ai_query(CONCAT('Does the following text match this criteria? "
            'Reply with ONLY "true" or "false".\\nCriteria: \', criteria, '
            "'\\n\\nText: ', txt), '{config}')"
        ),
        "system_prompt": (
            "Does the following text match this criteria? Reply with ONLY "
            '"true" or "false".\nCriteria: {criteria}\n\nText: '
        ),
    },
}


def _status_item(function_type: str, alias: dict | None, registered: bool) -> dict:
    return {
        "function_name": UDF_TEMPLATES[function_type]["function_name"],
        "function_type": function_type,
        "alias_name": alias.get("alias_name") if alias else None,
        "provider_name": alias.get("provider_name") if alias else None,
        "model_name": alias.get("model_name") if alias else None,
        "registered": registered,
        "error": None,
    }


class LLMFunctionService:
    """Alias configuration and the engine status of the ``AI_*`` functions."""

    # ── Alias reads ─────────────────────────────────────────────

    @classmethod
    async def _joined(
        cls, connection: Any, alias_id: str | None = None
    ) -> list[dict]:
        aliases_repo = ModelAliasRepository(connection)
        if alias_id is None:
            aliases = await aliases_repo.aliases()
        else:
            row = await aliases_repo.alias(alias_id)
            aliases = [row] if row and not row["is_deleted"] else []
        if not aliases:
            return []
        registry = AIRegistryRepository(connection)
        providers = {p["id"]: p for p in await registry.providers()}
        models = {m["id"]: m for m in await registry.models()}
        result = []
        for alias in aliases:
            provider = providers.get(alias["provider_id"]) or {}
            model = models.get(alias["model_id"]) if alias["model_id"] else None
            result.append(cls._deserialize_row({
                **{key: alias[key] for key in (
                    "id", "alias_name", "function_type", "provider_id", "model_id",
                    "system_prompt", "default_params", "is_default", "is_active",
                    "created_at", "updated_at", "created_by",
                )},
                "metadata_revision": alias["metadata_revision"],
                "provider_name": provider.get("name"),
                "model_name": model["name"] if model else None,
                "model_display_name": model["display_name"] if model else None,
            }))
        return result

    async def list_aliases(self, *, actor: SecurityContext | None = None) -> list[dict]:
        """Every live alias with its provider and model names."""
        async with metadata_scope(actor or REGISTRY_READER, read_only=True) as connection:
            return await self._joined(connection)

    async def get_alias(
        self, alias_id: str, *, actor: SecurityContext | None = None
    ) -> dict | None:
        async with metadata_scope(actor or REGISTRY_READER, read_only=True) as connection:
            rows = await self._joined(connection, alias_id)
        return rows[0] if rows else None

    # ── Alias commands ──────────────────────────────────────────

    @staticmethod
    def _definition(data: dict[str, Any]) -> AliasDefinition:
        params = data.get("default_params")
        return AliasDefinition(
            alias_name=data["alias_name"],
            function_type=data["function_type"],
            provider_id=data["provider_id"],
            model_id=data.get("model_id"),
            system_prompt=data.get("system_prompt"),
            default_params=json.dumps(params) if params else None,
            is_default=data.get("is_default") is not False,
            is_active=data.get("is_active") is not False,
        )

    async def create_alias(
        self, data: dict, created_by: str, *, actor: SecurityContext
    ) -> dict:
        """Create an alias in the caller's metadata transaction.

        ``created_by`` is recorded from the bound actor, which is the same user.
        """
        alias_id = str(uuid4())
        definition = self._definition({**data, "is_active": True})
        async with metadata_scope(actor) as connection:
            await AIConfigurationService(connection).create_alias(alias_id, definition)
            rows = await self._joined(connection, alias_id)
        if not rows:
            raise RuntimeError("Created function alias is unavailable")
        return rows[0]

    async def update_alias(
        self, alias_id: str, data: dict, *, actor: SecurityContext
    ) -> dict | None:
        """Merge the supplied fields into the live alias (revision-checked)."""
        llm_gateway.forget(alias_id)
        async with metadata_scope(actor) as connection:
            current = await self._joined(connection, alias_id)
            if not current:
                return None
            existing = current[0]
            merged = {**existing, **{k: v for k, v in data.items() if v is not None}}
            if "system_prompt" in data:
                merged["system_prompt"] = data["system_prompt"]
            if "model_id" in data:
                merged["model_id"] = data["model_id"]
            await AIConfigurationService(connection).replace_alias(
                alias_id,
                self._definition(merged),
                expected_revision=existing["metadata_revision"],
            )
            rows = await self._joined(connection, alias_id)
        return rows[0] if rows else None

    async def delete_alias(self, alias_id: str, *, actor: SecurityContext) -> bool:
        """Delete an alias; the next active alias of its type becomes the default."""
        llm_gateway.forget(alias_id)
        async with metadata_scope(actor) as connection:
            existing = await ModelAliasRepository(connection).alias(alias_id)
            if existing is None or existing["is_deleted"]:
                return False
            await AIConfigurationService(connection).delete_alias(
                alias_id, expected_revision=existing["metadata_revision"]
            )
        return True

    # ── Function registration ───────────────────────────────────

    async def register_all_udfs(self, *, actor: SecurityContext | None = None) -> dict:
        """Report the AI functions; the gateway serves them, so nothing is installed.

        This call never drops or creates an engine function. Without an administrator actor
        (process startup) nothing is written: a process start is not a
        configuration change.
        """
        if actor is not None:
            async with metadata_scope(actor) as connection:
                await ModelAliasRepository(connection).lock_mutations()
                jobs = await FunctionRegistrationRepository(connection).reconcile_changed()
            logger.info("Queued %d AI function registration(s)", len(jobs))
        details = await self.get_udf_status(actor=actor)
        registered = sum(1 for item in details if item["registered"])
        return {
            "success": True,
            "registered": registered,
            "failed": len(details) - registered,
            "details": details,
        }

    async def get_udf_status(self, *, actor: SecurityContext | None = None) -> list[dict]:
        """Which ``AI_*`` functions the engine currently has, per selected alias.

        On an engine that serves the functions itself (LakeSpace), a function
        is available when the gateway would answer it now: its selected alias,
        model and provider exist and are turned on. Otherwise ``error`` says
        why, as the SQL caller would be told. No engine is asked.
        """

        selected: dict[str, dict] = {}
        for alias in await self.list_aliases(actor=actor):
            function_type = alias["function_type"]
            if function_type not in selected or alias.get("is_default"):
                selected[function_type] = alias
        from app.modules.llm_functions.engine_api import selected_function_alias

        items = []
        for function_type in UDF_TEMPLATES:
            _, refusal = await selected_function_alias(function_type)
            item = _status_item(function_type, selected.get(function_type), refusal is None)
            item["error"] = refusal[1] if refusal else None
            items.append(item)
        return items

    @staticmethod
    def _deserialize_row(row: dict) -> dict:
        """Parse the stored JSON text of ``default_params``."""
        result = dict(row)
        if result.get("default_params") and isinstance(result["default_params"], str):
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                result["default_params"] = json.loads(result["default_params"])
        return result


# Singleton
llm_function_service = LLMFunctionService()
