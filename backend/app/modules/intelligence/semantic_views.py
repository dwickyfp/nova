"""Schema-scoped Semantic View lifecycle over LakeSpace's existing Ossie IR/compiler."""

from __future__ import annotations

import asyncio
import builtins
import hashlib
import json
import re
import time
from typing import Annotated, Any, Literal, cast
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.common.audit import write_audit_log
from app.common.responses import SanitizingJSONResponse
from app.core.deps import get_current_user
from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from app.modules.agents.semantic.compiler import SemanticCompiler
from app.modules.agents.semantic.ir import FieldKind, SemanticModelIR
from app.modules.agents.semantic.ossie import SUPPORTED_VERSIONS, OssieParseError, parse_ossie
from app.modules.agents.semantic.planning import SemanticPlan, SemanticPlanError
from app.modules.agents.semantic.quality_lab import evaluate_verified_queries
from app.modules.agents.semantic.runtime import (
    lint_semantic_model,
    semantic_quality,
    validate_semantic_model_ir,
)
from app.modules.agents.semantic.time_ranges import ExecutionTimeContext
from app.modules.agents.semantic.verification import verify_as_caller
from app.modules.assistant.skills import contains_credential_shape
from app.modules.assistant.tools import policy
from app.modules.intelligence.access import can_manage
from app.modules.intelligence.entities import entity_registry
from app.modules.intelligence.metadata_repository import (
    intelligence_metadata,
    service_actor,
    user_actor,
)
from app.modules.intelligence.newsroom_contracts import NewsSettings
from app.modules.intelligence.semantic_regression import (
    MAX_RESULT_ROWS,
    MAX_VERIFIED_QUERIES,
    compare_semantic_versions,
)
from app.modules.query.service import query_service

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")


class SemanticViewCreate(BaseModel):
    name: str = Field(pattern=_IDENT.pattern)
    catalog: str = Field(default="default_catalog", pattern=_IDENT.pattern)
    database: str = Field(pattern=_IDENT.pattern)
    schema_name: str = Field(default="", max_length=128)
    definition: str = Field(min_length=1, max_length=1_000_000)


class SemanticViewVersionCreate(BaseModel):
    definition: str = Field(min_length=1, max_length=1_000_000)
    #: The saver's short line for the Versions list (frame 15d).
    change_note: str | None = Field(default=None, min_length=1, max_length=200)


class SemanticViewRestore(BaseModel):
    acknowledge_regressions: bool = False


class SemanticViewTime(BaseModel):
    """Period for a view query, in the semantic time-range grammar."""

    range: str | None = Field(default=None, max_length=64)
    grain: Literal["day", "week", "month", "quarter", "year"] | None = None
    compare: str | None = Field(default=None, max_length=32)
    dimension: str | None = Field(default=None, max_length=128)


class SemanticViewOrder(BaseModel):
    field: str = Field(min_length=1, max_length=128)
    direction: Literal["asc", "desc"] = "desc"


class SemanticViewQuery(BaseModel):
    metrics: builtins.list[str] = Field(default_factory=list, max_length=32)
    dimensions: builtins.list[str] = Field(default_factory=list, max_length=32)
    filters: dict[str, str | int | float | bool] = Field(default_factory=dict, max_length=32)
    named_filters: builtins.list[str] = Field(default_factory=list, max_length=16)
    time: SemanticViewTime | None = None
    order_by: builtins.list[SemanticViewOrder] = Field(default_factory=list, max_length=8)
    limit: int = Field(default=100, ge=1, le=1000)
    version: int | None = Field(default=None, ge=1)


class SemanticViewPublish(BaseModel):
    acknowledge_regressions: bool = False


class SemanticViewPreview(BaseModel):
    question: str = Field(min_length=1, max_length=4000)


class SemanticViewVerifiedQueryCreate(BaseModel):
    question: str = Field(min_length=1, max_length=4000)
    semantic_plan: dict
    verified_sql: str = Field(min_length=1, max_length=100_000)
    expected_result_signature: str | None = Field(default=None, max_length=256)
    tags: builtins.list[str] = Field(default_factory=list, max_length=32)


_VIEW_FIELDS = (
    "id", "catalog_name", "database_name", "schema_name", "name", "owner_name",
    "visibility", "active_version", "status", "created_at", "updated_at",
    "news_enabled", "news_config", "news_updated_by", "news_updated_at",
)
_VERSION_FIELDS = (
    "view_id", "version", "definition", "fingerprint", "status", "validation",
    "created_at", "validated_at", "activated_at", "created_by", "change_note", "restored_from",
)
#: Metadata reads made without a caller (scheduled News, agent pins, links).
_SERVICE_READER = "semantic-views"


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


def _reader(user: dict | None) -> SecurityContext:
    """Preserve the explicit session or the actor bound at the entrypoint."""
    from app.core.metadata_actor import current_actor

    return user_actor(user) if user is not None else current_actor()


def _writer(user: dict) -> SecurityContext:
    """The metadata actor of a change: always the caller's own session (403 otherwise)."""
    return user_actor(user)


def _view_row(row: dict) -> dict[str, Any]:
    """A PG view row in the service's shape, with its revision for the CAS."""
    view = {field: row.get(field) for field in _VIEW_FIELDS}
    view["created_at"] = str(view["created_at"])
    view["updated_at"] = str(view["updated_at"])
    view["news_enabled"] = bool(view.get("news_enabled"))
    view["news_config"] = _json(view["news_config"]) if view.get("news_config") else None
    view["news_updated_at"] = (
        str(view["news_updated_at"]) if view.get("news_updated_at") else None
    )
    view["metadata_revision"] = row.get("metadata_revision")
    return view


_IMPACT_VERSIONS = 100


def _metrics_by_name(definition: Any) -> dict[str, Any]:
    metrics = definition.get("metrics") if isinstance(definition, dict) else None
    return {
        str(item["name"]): item for item in metrics or []
        if isinstance(item, dict) and item.get("name")
    }


def _changed_metrics(before: Any, after: Any) -> list[str]:
    """Metrics the earlier definition had that the later one drops or redefines."""
    old, new = _metrics_by_name(before), _metrics_by_name(after)
    return sorted(name for name, item in old.items() if new.get(name) != item)


def _version_row(row: dict) -> dict[str, Any]:
    version = {field: row.get(field) for field in _VERSION_FIELDS}
    version["definition"] = _json(version["definition"])
    version["validation"] = _json(version["validation"]) if version["validation"] else None
    for field in ("created_at", "validated_at", "activated_at"):
        version[field] = str(version[field]) if version[field] else None
    return version


def _public_view(view: dict, user: dict) -> dict[str, Any]:
    """Only a manager sees how News is configured; everyone sees whether it is on."""
    hidden = {"metadata_revision"}
    if not can_manage(view["owner_name"], user):
        hidden |= {"news_config", "news_updated_by", "news_updated_at"}
    return {key: value for key, value in view.items() if key not in hidden}


def _require_owned(view: dict | None, user: dict) -> dict:
    if (
        not view
        or (view.get("visibility") == "PRIVATE" and view["owner_name"] != user.get("username"))
        or not can_manage(view["owner_name"], user)
    ):
        raise HTTPException(status_code=404, detail="Semantic View not found")
    return view


def _legacy_review_draft(view: dict, row: dict, user: dict) -> bool:
    migration = (row.get("validation") or {}).get("migration") or {}
    return (
        view.get("visibility") == "PRIVATE"
        and view.get("status") == "DRAFT"
        and view.get("owner_name") == user.get("username")
        and row.get("status") == "DRAFT"
        and migration.get("source") == "CONFIG_SEMANTIC_MODELS"
        and not (row.get("validation") or {}).get("valid")
    )


#: The catalog semantic views are kept under.
DEFAULT_CATALOG = "default_catalog"


def _flat_for_create(definition: dict) -> dict:
    """A stored definition as the flat document ``parse_ossie`` reads again:
    expressions in their dialect envelopes."""
    from app.modules.agents.semantic.serialize import to_ossie_document

    return to_ossie_document(definition)


#: Metric names a view listing carries for the Studio @ menu.
MAX_LISTED_METRICS = 50


class SemanticViewService:
    @staticmethod
    def _parse(text: str, name: str) -> tuple[dict, SemanticModelIR]:
        try:
            parsed = parse_ossie(text)
        except OssieParseError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        definition = parsed.as_dict()
        if definition["name"] != name:
            raise HTTPException(
                status_code=422, detail="Semantic definition name must match view name"
            )
        try:
            return definition, SemanticModelIR.from_ossie(definition)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @staticmethod
    async def _get(view_id: str, user: dict | None = None) -> dict | None:
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            row = await repo.get_view(view_id)
        return _view_row(row) if row else None

    @staticmethod
    async def news_views() -> builtins.list[dict]:
        """Views with News switched on; metadata only, the reader authorizes each."""
        async with intelligence_metadata(service_actor(_SERVICE_READER), read_only=True) as repo:
            rows = await repo.news_views()
        return [_view_row(row) for row in rows]

    @staticmethod
    async def save_news(
        view_id: str,
        *,
        enabled: bool,
        config: dict | None,
        user: dict,
        expected_revision: int | None = None,
    ) -> dict:
        """Store News settings as ``user``; PG records who changed them and when.

        ``expected_revision`` is the view revision the caller's decision was
        based on; a change since then is a 409. Without it the revision is
        read in the same transaction.
        """
        async with intelligence_metadata(_writer(user)) as repo:
            if expected_revision is None:
                current = await repo.get_view(view_id)
                if not current:
                    raise HTTPException(status_code=404, detail="Semantic View not found")
                expected_revision = int(current["metadata_revision"])
            row = await repo.save_news(
                view_id, enabled, config, expected_revision=expected_revision
            )
        return _view_row(row)

    @staticmethod
    async def _version(view_id: str, version: int, user: dict | None = None) -> dict | None:
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            row = await repo.get_version(view_id, version)
        return _version_row(row) if row else None

    @staticmethod
    async def _versions(view_id: str, user: dict | None = None) -> builtins.list[dict]:
        """Every version of one view, newest first."""
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            rows = await repo.list_versions(view_id)
        return [_version_row(row) for row in rows]

    @staticmethod
    async def _latest(view_id: str, user: dict | None = None) -> int:
        """The newest version number, 0 when the view has none."""
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            return await repo.latest_version(view_id)

    @staticmethod
    async def _source_access(definition: dict, user: dict) -> bool:
        if not user.get("username"):
            return False
        sources = list(
            dict.fromkeys(
                str(dataset.get("source") or "") for dataset in definition.get("datasets") or []
            )
        )
        for source in sources:
            if len(source.split(".")) not in (2, 3) or not all(
                _IDENT.fullmatch(part) for part in source.split(".")
            ):
                return False
        from app.modules.query.service import delegated_connection_for

        semaphore = asyncio.Semaphore(1 if delegated_connection_for(user["username"]) else 4)

        async def check_sources(batch):
            from app.modules.access_control import passed_checks
            from app.modules.access_control.service import access_control_service

            try:
                async with semaphore:
                    for source in batch:
                        # Parallel requests checking the same source, for the
                        # same caller and session, share one check in flight.
                        entry = await passed_checks.key("semantic-source", user, [source])

                        async def check(source: str = source) -> bool:
                            access = await access_control_service.effective_access(
                                principal=user["username"],
                                active_role=cast(str, user.get("active_role")),
                                resource=source,
                            )
                            if not {"SELECT", "ALL"}.intersection(access["object_access"]):
                                return False
                            result = await asyncio.wait_for(
                                query_service.execute(
                                    # Plan a real SELECT so FE authorization runs without
                                    # fetching data. LIMIT 0 can eliminate the protected scan.
                                    sql="EXPLAIN SELECT * FROM "
                                    + ".".join(f"`{part}`" for part in source.split("."))
                                    + " LIMIT 1",
                                    username=user["username"],
                                    encrypted_password=user["encrypted_password"],
                                    # The source's database: ``db.table`` or
                                    # ``db.schema.table`` (an Ossie source).
                                    database=source.split(".")[0],
                                    role=user.get("active_role"),
                                    session_id=user.get("session_id"),
                                    security_context_version=int(
                                        user.get("security_context_version") or 1
                                    ),
                                    max_rows=0,
                                ),
                                timeout=10,
                            )
                            return not result.error

                        if not await passed_checks.once(entry, check):
                            return False
                    return True
            except Exception:
                return False

        try:
            async with asyncio.timeout(120):
                return all(
                    await asyncio.gather(
                        *(
                            check_sources([source])
                            for source in sources
                        )
                    )
                )
        except TimeoutError:
            return False

    @staticmethod
    async def _entity_access(ir: SemanticModelIR, user: dict) -> bool:
        for entity_id in ir.entity_ids:
            try:
                entity = await entity_registry.get(entity_id, user)
            except Exception:
                return False
            if entity is None:
                return False
            matching = [dataset for dataset in ir.datasets if dataset.source == entity.relation]
            if not matching or not any(
                set(entity.key_columns).issubset({field.name for field in dataset.fields})
                and (not dataset.grain.keys or set(entity.key_columns) == set(dataset.grain.keys))
                for dataset in matching
            ):
                return False
        return True

    async def _visible(self, view_id: str, user: dict) -> dict:
        view = await self._get(view_id, user)
        if not view or view["status"] == "DEPRECATED":
            raise HTTPException(status_code=404, detail="Semantic View not found")
        if view.get("visibility") == "PRIVATE" and view["owner_name"] != user.get("username"):
            raise HTTPException(status_code=404, detail="Semantic View not found")
        version = view["active_version"]
        if version is None and can_manage(view["owner_name"], user):
            version = await self._latest(view_id, user) or None
        definition = await self._version(view_id, version, user) if version else None
        if not definition:
            raise HTTPException(status_code=404, detail="Semantic View not found")
        if _legacy_review_draft(view, definition, user):
            return view
        try:
            ir = SemanticModelIR.from_ossie(definition["definition"])
            accessible = (
                bool(ir.datasets)
                and await self._source_access(definition["definition"], user)
                and await self._entity_access(ir, user)
            )
        except (TypeError, ValueError, KeyError):
            accessible = False
        if not accessible:
            raise HTTPException(status_code=404, detail="Semantic View not found")
        # Home pin captions read "Semantic view · 22 metrics" (frame 01); the
        # Studio @ menu lists the metrics by name (frame L2). Names only, the
        # same ones describing the view shows this caller.
        # The list (frame 14) reads each view's description and how many
        # metrics, dimensions and tables it defines, from the same definition.
        return {
            **view,
            "description": ir.description,
            "metric_count": len(ir.metrics),
            "metric_names": [metric.name for metric in ir.metrics][:MAX_LISTED_METRICS],
            "dimension_count": sum(
                field.kind == FieldKind.DIMENSION
                for dataset in ir.datasets
                for field in dataset.fields
            ),
            "table_count": len({dataset.source for dataset in ir.datasets if dataset.source}),
        }

    async def is_visible(self, view_id: str, user: dict) -> bool:
        """Whether :meth:`list` would show this view to ``user``."""
        try:
            await self._visible(view_id, user)
        except HTTPException:
            return False
        return True

    async def list(self, user: dict) -> builtins.list[dict]:
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            rows = await repo.list_views()
        visible = []
        for row in rows:
            try:
                visible.append(_public_view(await self._visible(str(row["id"]), user), user))
            except HTTPException:
                continue
        if visible:
            # Everyone's semantic queries of each view over seven days, as a
            # count only (0095). Only the web process reads the counts; a run
            # of an agent lists the views without them.
            try:
                async with intelligence_metadata(_reader(user), read_only=True) as repo:
                    counts = await repo.view_query_counts([str(view["id"]) for view in visible])
            except MetadataPermissionDenied:
                counts = None
            if counts is not None:
                for view in visible:
                    view["queries_7d"] = counts.get(str(view["id"]), 0)
        return visible

    async def describe(self, view_id: str, user: dict) -> dict:
        view = await self._visible(view_id, user)
        versions: builtins.list[dict | None] = list(await self._versions(view_id, user))
        all_versions = list(versions)
        if not can_manage(view["owner_name"], user):
            accessible_versions: builtins.list[dict | None] = []
            for row in versions:
                if not row or row["status"] not in {"ACTIVE", "DEPRECATED"}:
                    continue
                try:
                    ir = SemanticModelIR.from_ossie(row["definition"])
                    if (
                        ir.datasets
                        and await self._source_access(row["definition"], user)
                        and await self._entity_access(ir, user)
                    ):
                        accessible_versions.append(row)
                except (TypeError, ValueError, KeyError):
                    continue
            versions = accessible_versions
        await self._attach_dashboard_impact(view_id, all_versions, versions, user)
        return {
            **_public_view(view, user),
            "versions": versions,
        }

    @staticmethod
    async def _attach_dashboard_impact(
        view_id: str,
        every: builtins.list[dict | None],
        shown: builtins.list[dict | None],
        user: dict,
    ) -> None:
        """Frame 15d: how many dashboards use the metrics each shown version changed.

        A metric is changed when the previous version had it and this one
        drops or redefines it; added metrics affect no one yet. The count is
        everyone's, from the reference index, and names no dashboard.
        """
        ordered = sorted((row for row in every if row), key=lambda row: int(row["version"]))
        previous: dict[int, dict] = {}
        for before, after in zip(ordered, ordered[1:], strict=False):
            previous[int(after["version"])] = before
        targets: builtins.list[tuple[dict, builtins.list[str]]] = []
        for row in shown[:_IMPACT_VERSIONS]:
            prior = previous.get(int(row["version"])) if row else None
            if not row or not prior:
                continue
            changed = _changed_metrics(prior.get("definition"), row.get("definition"))
            if changed:
                targets.append((row, changed))
        if not targets:
            return
        try:
            async with intelligence_metadata(_reader(user), read_only=True) as repo:
                counts = await repo.metric_dashboard_impact(
                    view_id, [names for _, names in targets])
        except MetadataPermissionDenied:
            return
        for (row, _), dashboards in zip(targets, counts, strict=True):
            if dashboards is not None:
                row["dashboards_affected"] = dashboards

    async def metric_usage(self, view_id: str, user: dict) -> dict[str, int]:
        """How many places use each metric of the view's live or latest version (frame 15)."""
        view = await self._visible(view_id, user)
        version = view["active_version"] or await self._latest(view_id, user)
        definition = await self._version(view_id, version, user) if version else None
        metrics = [
            str(item["name"]) for item in ((definition or {}).get("definition") or {}).get(
                "metrics", []) if isinstance(item, dict) and item.get("name")
        ]
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            return await repo.metric_reference_counts(view_id, metrics)

    async def metric_places(self, view_id: str, metric: str, user: dict) -> dict[str, Any]:
        """Where one metric is used (frame 15f): everyone's count, the caller's places."""
        await self._visible(view_id, user)
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            counts = await repo.metric_reference_counts(view_id, [metric])
            places = await repo.metric_places(view_id, metric, user)
        return {
            "metric": metric,
            "total": counts.get(metric, 0),
            "places": [
                {
                    "kind": row["place_kind"],
                    "id": row["place_id"],
                    "name": row["place_name"],
                    "owner": row["place_owner"],
                    "widgets": row["widgets"],
                }
                for row in places
            ],
        }

    @staticmethod
    async def _private_agent_access(view: dict, user: dict, agent_id: str | None) -> bool:
        if view.get("visibility") != "PRIVATE" or view["owner_name"] == user.get("username"):
            return True
        if not agent_id or not user.get("active_role"):
            return False
        from app.modules.agents.repository import agent_repository
        from app.modules.agents.semantic.access import bound_view_ids

        agent = await agent_repository.get_shared_agent(
            agent_id, role_name=str(user["active_role"])
        )
        if not agent or agent.get("owner_name") != view["owner_name"]:
            return False
        return view["id"] in bound_view_ids(agent)

    async def get_active_for_agent(
        self, view_id: str, user: dict, *, agent_id: str | None = None
    ) -> dict | None:
        """Resolve one published definition under the caller's current role."""
        try:
            view = await self._get(view_id, user)
            if not view or view["status"] != "ACTIVE" or not view["active_version"]:
                return None
            if not await self._private_agent_access(view, user, agent_id):
                return None
            row = await self._version(view_id, int(view["active_version"]), user)
            if not row or row["status"] != "ACTIVE":
                return None
            definition = row["definition"]
            ir = SemanticModelIR.from_ossie(definition)
            if not ir.datasets or row["fingerprint"] != ir.fingerprint:
                return None
            if not await self._source_access(definition, user):
                return None
            if not await self._entity_access(ir, user):
                return None
        except Exception:
            return None
        return {
            "id": view_id,
            "semantic_model_id": view_id,
            "name": view["name"],
            "owner_name": view["owner_name"],
            "visibility": view.get("visibility") or "PUBLIC",
            "status": "ACTIVE",
            "version": int(view["active_version"]),
            "definition": definition,
            "fingerprint": row["fingerprint"],
            "database_name": view["database_name"],
        }

    async def get_version_for_agent(
        self, view_id: str, version: int, expected_fingerprint: str, user: dict,
        *, agent_id: str | None = None,
    ) -> dict:
        view = await self._get(view_id, user)
        if (
            not view
            or view["status"] != "ACTIVE"
            or not await self._private_agent_access(view, user, agent_id)
        ):
            raise HTTPException(404, "Pinned Semantic View is unavailable or unauthorized")
        row = await self._version(view_id, version, user)
        if not row or row["status"] not in {"ACTIVE", "DEPRECATED"}:
            raise HTTPException(409, "Pinned semantic version is unavailable")
        ir = SemanticModelIR.from_ossie(row["definition"])
        if row["fingerprint"] != expected_fingerprint or ir.fingerprint != expected_fingerprint:
            raise HTTPException(409, "Pinned semantic definition has drifted")
        if (
            not ir.datasets
            or not await self._source_access(row["definition"], user)
            or not await self._entity_access(ir, user)
        ):
            raise HTTPException(404, "Pinned Semantic View is unavailable or unauthorized")
        return {"id": view_id, "semantic_model_id": view_id, "name": view["name"],
                "owner_name": view["owner_name"], "visibility": view.get("visibility") or "PUBLIC",
                "status": row["status"], "version": version, "definition": row["definition"],
                "fingerprint": expected_fingerprint, "database_name": view["database_name"]}

    async def list_active_for_agent(
        self, user: dict, *, agent_id: str | None = None
    ) -> builtins.list[dict]:
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            rows = await repo.list_views(active_only=True)
        # Each view's access is checked as the caller, a few at a time; the
        # list keeps the catalogue's name order.
        gate = asyncio.Semaphore(4)

        async def readable(view_id: str) -> dict | None:
            async with gate:
                return await self.get_active_for_agent(view_id, user, agent_id=agent_id)

        found = await asyncio.gather(*(readable(str(row["id"])) for row in rows))
        return [definition for definition in found if definition]

    async def _readable_version(self, view_id: str, version: int, user: dict) -> tuple[dict, dict]:
        view = await self._get(view_id, user)
        if not view or view["status"] == "DEPRECATED":
            raise HTTPException(status_code=404, detail="Semantic View not found")
        if view.get("visibility") == "PRIVATE" and view["owner_name"] != user.get("username"):
            raise HTTPException(status_code=404, detail="Semantic View not found")
        row = await self._version(view_id, version, user)
        if not row or (
            row["status"] not in {"ACTIVE", "DEPRECATED"}
            and not can_manage(view["owner_name"], user)
        ):
            raise HTTPException(status_code=404, detail="Semantic version not found")
        if _legacy_review_draft(view, row, user):
            return view, row
        try:
            ir = SemanticModelIR.from_ossie(row["definition"])
            allowed = bool(ir.datasets) and await self._source_access(row["definition"], user)
            entities_allowed = await self._entity_access(ir, user)
        except (TypeError, ValueError, KeyError):
            allowed = entities_allowed = False
        if not allowed or not entities_allowed:
            raise HTTPException(status_code=404, detail="Semantic version not found")
        return view, row

    async def preview(self, view_id: str, version: int, question: str, user: dict) -> dict:
        view, row = await self._readable_version(view_id, version, user)
        if str(row["definition"].get("version") or "") not in SUPPORTED_VERSIONS:
            raise HTTPException(
                status_code=422,
                detail="Replace this legacy draft with a supported Ossie 0.1.1 definition",
            )
        ir = SemanticModelIR.from_ossie(row["definition"])
        # The same model planner as Studio, so a preview in any language shows what
        # an agent would run.
        from types import SimpleNamespace

        from app.modules.agents.semantic.model_planner import generate_plan, planning_catalog
        from app.modules.assistant.provider import (
            AssistantProviderClient,
            AssistantProviderError,
        )

        try:
            plan = await generate_plan(
                AssistantProviderClient(),
                ir,
                await planning_catalog(ir, question),
                question,
                SimpleNamespace(usage=None, model_provider_id=None, model_name=None),
            )
        except AssistantProviderError as exc:
            raise HTTPException(
                status_code=503, detail="No AI provider is available to plan the question."
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        unresolved = [item.text for item in plan.unresolved_concepts if item.material]
        if unresolved:
            raise HTTPException(
                status_code=422,
                detail="The View does not cover: " + ", ".join(unresolved),
            )
        try:
            compiled = SemanticCompiler().compile(ir, plan)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        preview = {
            "view_id": view_id,
            "version": version,
            "model_fingerprint": row["fingerprint"],
            "semantic_plan": plan.as_dict(),
            "generated_sql": compiled.sql,
            "plan_source": "model_planner",
            "relationship_path": list(compiled.relationship_path),
            "warnings": list(compiled.warnings),
        }
        await self._audit("PREVIEW", view["name"], user)
        return preview

    async def quality(self, view_id: str, version: int, user: dict) -> dict:
        view, row = await self._readable_version(view_id, version, user)
        if str(row["definition"].get("version") or "") not in SUPPORTED_VERSIONS:
            migration = (row.get("validation") or {}).get("migration") or {}
            verified = migration.get("legacy_verified_queries") or []
            report = {
                "view_id": view_id,
                "version": version,
                "model_fingerprint": row["fingerprint"],
                "valid": False,
                "errors": (row.get("validation") or {}).get("errors") or [],
                "findings": [],
                "quality": {"verified_query_count": len(verified)},
                "verified_queries": verified,
                "quality_lab": {
                    "model_fingerprint": row["fingerprint"],
                    "total": 0,
                    "matched": 0,
                    "changed": 0,
                    "cases": [],
                    "unevaluated": len(verified),
                },
            }
            await self._audit("QUALITY", view["name"], user)
            return report
        ir = SemanticModelIR.from_ossie(row["definition"])
        validation = validate_semantic_model_ir(ir)
        verified = []
        for index, item in enumerate(row["definition"].get("verified_queries") or [], 1):
            if isinstance(item, dict):
                entry = dict(item)
                entry["verified_query_id"] = str(
                    item.get("verified_query_id") or f"{view_id}:v{version}:{index}"
                )
                entry["question"] = str(item.get("question") or "")
                entry["semantic_plan"] = item.get("semantic_plan") or {}
                entry["verified_sql"] = str(item.get("verified_sql") or "")
                verified.append(entry)
        quality_lab = await evaluate_verified_queries(row["definition"], verified, user=user,
                                                      database=view.get("database_name"))
        quality_lab["unevaluated"] = max(0, len(verified) - quality_lab["total"])
        report = {
            "view_id": view_id,
            "version": version,
            "model_fingerprint": row["fingerprint"],
            "valid": validation.valid,
            "errors": list(validation.errors),
            "findings": [item.__dict__ for item in lint_semantic_model(ir)],
            "quality": semantic_quality(ir, verified_query_count=len(verified)),
            "verified_queries": verified,
            "quality_lab": quality_lab,
        }
        await self._audit("QUALITY", view["name"], user)
        return report

    async def add_verified_query(
        self,
        view_id: str,
        base_version: int,
        body: SemanticViewVerifiedQueryCreate,
        user: dict,
    ) -> dict:
        view = await self._owned(view_id, user)
        _, base = await self._readable_version(view_id, base_version, user)
        latest_version = await self._latest(view_id, user)
        if latest_version != base_version:
            raise HTTPException(status_code=409, detail="A newer Semantic View version exists")
        definition = json.loads(json.dumps(base["definition"]))
        verified = definition.get("verified_queries") or []
        if len(verified) >= MAX_VERIFIED_QUERIES:
            raise HTTPException(
                status_code=422,
                detail=f"At most {MAX_VERIFIED_QUERIES} verified queries are supported",
            )
        if contains_credential_shape(body.model_dump_json()):
            raise HTTPException(status_code=422, detail="Verified query cannot contain credentials")
        if await policy.single_read_as_caller(
            body.verified_sql, user=user, database=view.get("database_name")
        ) is None:
            raise HTTPException(status_code=422, detail="Verified SQL must be one read-only query")
        try:
            ir = SemanticModelIR.from_ossie(definition)
            plan = SemanticPlan.from_dict(body.semantic_plan)
            compiled = SemanticCompiler().compile(ir, plan)
            await verify_as_caller(compiled.sql, body.verified_sql, user, view.get("database_name"))
        except (TypeError, KeyError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="Verified query is incompatible") from exc
        verified.append(
            {
                "verified_query_id": str(uuid4()),
                "question": body.question,
                "semantic_plan": plan.as_dict(),
                "verified_sql": body.verified_sql,
                "expected_result_signature": body.expected_result_signature,
                "tags": body.tags,
                "verified_by": user["username"],
            }
        )
        definition["verified_queries"] = verified
        new_ir = SemanticModelIR.from_ossie(definition)
        # The insert is a CAS on the latest version read: a concurrent version is a 409.
        created = await self._insert_version(
            view_id, latest_version + 1, definition, new_ir.fingerprint, user
        )
        await self._audit("ALTER", view["name"], user)
        return created

    async def adopt_verified_plan(
        self, view_id: str, *, question: str, semantic_plan: dict, user: dict
    ) -> dict:
        """Add a reviewed plan as a verified query on a new draft version.

        The SQL is compiled from the latest version's definition rather than
        taken from the answer that proposed it, so the verified SQL always
        matches the view it is stored in.
        """
        latest = await self._latest(view_id, user)
        if not latest:
            raise HTTPException(status_code=404, detail="Semantic View not found")
        _view, row = await self._readable_version(view_id, latest, user)
        try:
            ir = SemanticModelIR.from_ossie(row["definition"])
            plan = SemanticPlan.from_dict(semantic_plan)
            sql = SemanticCompiler().compile(ir, plan).sql
        except (TypeError, KeyError, ValueError) as exc:
            raise HTTPException(
                status_code=422, detail="The plan no longer fits the current Semantic View"
            ) from exc
        return await self.add_verified_query(
            view_id,
            latest,
            SemanticViewVerifiedQueryCreate(
                question=question,
                semantic_plan=plan.as_dict(),
                verified_sql=sql,
                tags=["from_feedback"],
            ),
            user,
        )

    async def create(self, body: SemanticViewCreate, user: dict) -> dict:
        definition, ir = self._parse(body.definition, body.name)
        if not await self._source_access(definition, user):
            raise HTTPException(status_code=403, detail="Semantic source is unavailable")
        if not await self._entity_access(ir, user):
            raise HTTPException(status_code=422, detail="Semantic entity reference is unavailable")
        view_id = str(uuid4())
        # The view starts as the caller's draft with its first version, in one
        # transaction; a scoped name taken concurrently is a 409 too.
        async with intelligence_metadata(_writer(user)) as repo:
            if await repo.find_view(body.catalog, body.database, body.schema_name, body.name):
                raise HTTPException(status_code=409, detail="Semantic View already exists")
            await repo.create_view(
                catalog=body.catalog, database=body.database, schema=body.schema_name,
                name=body.name, view_id=view_id, definition=definition,
                fingerprint=ir.fingerprint, visibility="PUBLIC",
            )
        await self._audit("CREATE", body.name, user)
        await _relink(view_id)
        return await self.describe(view_id, user)

    @staticmethod
    async def _insert_version(
        view_id: str, version: int, definition: dict, fingerprint: str, user: dict,
        *, change_note: str | None = None, restored_from: int | None = None,
    ) -> dict:
        """Add draft ``version``, only while ``version - 1`` is still the newest (else 409)."""
        async with intelligence_metadata(_writer(user)) as repo:
            row = await repo.add_version(
                view_id, definition, fingerprint, expected_latest=version - 1,
                change_note=change_note, restored_from=restored_from,
            )
        return _version_row(row)

    async def add_version(self, view_id: str, body: SemanticViewVersionCreate, user: dict):
        view = await self._owned(view_id, user)
        definition, ir = self._parse(body.definition, view["name"])
        if not await self._source_access(definition, user) or not await self._entity_access(
            ir, user
        ):
            raise HTTPException(status_code=403, detail="Semantic sources or entities unavailable")
        number = await self._latest(view_id, user) + 1
        note = body.change_note.strip() if body.change_note else None
        created = await self._insert_version(
            view_id, number, definition, ir.fingerprint, user, change_note=note or None,
        )
        await self._audit("ALTER", view["name"], user)
        await _relink(view_id)
        return created

    async def restore(
        self, view_id: str, version: int, user: dict, acknowledge_regressions: bool = False,
    ) -> dict:
        """Publish an earlier version's definition, unchanged, as the next version (15d).

        The copy is checked and published like any other version; if the check
        fails it stays a draft and the error says why.
        """
        view = await self._owned(view_id, user)
        source = await self._version(view_id, version, user)
        if not source or version == view["active_version"]:
            raise HTTPException(status_code=409, detail="Choose an earlier version to restore")
        definition = source["definition"]
        if str(definition.get("version") or "") not in SUPPORTED_VERSIONS:
            raise HTTPException(status_code=422, detail="This legacy version cannot be restored")
        if not await self._source_access(definition, user):
            raise HTTPException(status_code=403, detail="Semantic source is unavailable")
        ir = SemanticModelIR.from_ossie(definition)
        number = await self._latest(view_id, user) + 1
        await self._insert_version(
            view_id, number, definition, ir.fingerprint, user,
            change_note=f"Restored version {version}", restored_from=version,
        )
        await self._audit("ALTER", view["name"], user)
        report = await self.validate(view_id, number, user)
        if not report.get("valid"):
            raise HTTPException(
                status_code=409,
                detail=f"Version {number} was saved as a draft; its check found problems",
            )
        return await self.publish(view_id, number, user, acknowledge_regressions)

    async def _owned(self, view_id: str, user: dict) -> dict:
        return _require_owned(await self._get(view_id, user), user)

    @staticmethod
    async def _run_validation_query(sql: str, user: dict, database: str):
        result = await asyncio.wait_for(
            query_service.execute(
                sql=sql,
                username=user["username"],
                encrypted_password=user["encrypted_password"],
                database=database,
                role=user.get("active_role"),
                session_id=user.get("session_id"),
                max_rows=MAX_RESULT_ROWS,
                security_context_version=int(user.get("security_context_version") or 1),
            ),
            timeout=15,
        )
        if result.error:
            raise ValueError("Verified query execution failed")
        return result.columns, result.rows

    async def validate(self, view_id: str, version: int, user: dict) -> dict:
        view = await self._owned(view_id, user)
        row = await self._version(view_id, version, user)
        if not row or row["status"] not in {"DRAFT", "VALIDATED"}:
            raise HTTPException(status_code=409, detail="Semantic version cannot be validated")
        definition = row["definition"]
        if str(definition.get("version") or "") not in SUPPORTED_VERSIONS:
            raise HTTPException(
                status_code=422,
                detail="Replace this legacy draft with a supported Ossie 0.1.1 definition",
            )
        report = await self._report(view_id, view, definition, user)
        # PG stamps validated_at and refuses a version published meanwhile.
        async with intelligence_metadata(_writer(user)) as repo:
            stored = await repo.record_validation(view_id, version, report)
        if stored is None:
            raise HTTPException(status_code=409, detail="Semantic version cannot be validated")
        await self._audit("VALIDATE", view["name"], user)
        return report

    async def _report(self, view_id: str, view: dict, definition: dict, user: dict) -> dict:
        """The check report of ``definition`` as a version of ``view``: the
        model's own checks, the caller's access to its sources and entities,
        its verified queries run as the caller, and the regression against the
        view's active version, if it has one."""
        ir = SemanticModelIR.from_ossie(definition)
        validation = validate_semantic_model_ir(ir)
        errors = list(validation.errors)
        warnings = list(validation.warnings)
        if not await self._source_access(definition, user):
            errors.append("Source access is unavailable")
        if not await self._entity_access(ir, user):
            errors.append("Shared entity access is unavailable")
        verified = definition.get("verified_queries") or []
        if len(verified) > MAX_VERIFIED_QUERIES:
            errors.append(f"At most {MAX_VERIFIED_QUERIES} verified queries are supported")
        else:
            for item in verified:
                try:
                    plan = SemanticPlan.from_dict(item["semantic_plan"])
                    compiled = SemanticCompiler().compile(ir, plan)
                    await verify_as_caller(compiled.sql, item["verified_sql"], user,
                                           view["database_name"])
                    await self._run_validation_query(compiled.sql, user, view["database_name"])
                except Exception:
                    errors.append("Verified query could not be compiled or executed")
        regression = None
        if view["active_version"]:
            active = await self._version(view_id, view["active_version"], user)
            if active:
                active_queries = active["definition"].get("verified_queries") or []
                regression = await compare_semantic_versions(
                    definition,
                    active["definition"],
                    active_queries[:MAX_VERIFIED_QUERIES],
                    lambda sql: self._run_validation_query(sql, user, view["database_name"]),
                    user=user, database=view["database_name"],
                )
                excess = active_queries[MAX_VERIFIED_QUERIES:]
                if excess:
                    warnings.append(
                        f"{len(excess)} imported baseline verified queries exceed the "
                        "regression limit and require acknowledgement before publishing"
                    )
                    regression["cases"].extend(
                        {
                            "verified_query_id": str(item.get("verified_query_id") or ""),
                            "question": str(item.get("question") or ""),
                            "status": "not_evaluated",
                        }
                        for item in excess
                        if isinstance(item, dict)
                    )
                    regression["total"] = len(active_queries)
                    regression["changed"] += len(excess)
                if any(
                    case["status"] in {"execution_failed", "compile_failed"}
                    for case in regression["cases"]
                ):
                    errors.append("Active verified queries could not be evaluated")
        report = {
            "valid": not errors,
            "errors": errors,
            "warnings": warnings,
            "regression": regression,
            "fingerprint": ir.fingerprint,
            "baseline_version": view["active_version"],
        }
        return report

    async def publish(
        self,
        view_id: str,
        version: int,
        user: dict,
        acknowledge_regressions: bool = False,
    ) -> dict:
        view = await self._owned(view_id, user)
        row = await self._version(view_id, version, user)
        row = self._require_publishable(view, row, version, acknowledge_regressions)
        signature = self._publication_signature(row)
        if not await self._source_access(row["definition"], user):
            raise HTTPException(status_code=403, detail="Semantic source is unavailable")
        # Data probes can span a large catalog, so they run before the metadata
        # transaction; the publication is bound to the exact checked candidate.
        try:
            current = await asyncio.wait_for(
                query_service.execute(
                    sql="SELECT 1",
                    username=user["username"],
                    encrypted_password=user["encrypted_password"],
                    database=view["database_name"],
                    role=user.get("active_role"),
                    session_id=user.get("session_id"),
                    security_context_version=int(user.get("security_context_version") or 1),
                    max_rows=0,
                ),
                timeout=10,
            )
        except Exception as exc:
            raise HTTPException(
                status_code=403, detail="Publication execution context is unavailable"
            ) from exc
        if current.error:
            raise HTTPException(
                status_code=403, detail="Publication execution context is unavailable"
            )
        await self._commit_publication(
            view_id, version, user, acknowledge_regressions, preflight_signature=signature
        )
        return await self.describe(view_id, user)

    @staticmethod
    def _publication_signature(row: dict) -> str:
        checked = {key: row.get(key) for key in ("definition", "fingerprint", "validation")}
        return hashlib.sha256(
            json.dumps(checked, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()

    @staticmethod
    def _require_publishable(
        view: dict, row: dict | None, version: int, acknowledge_regressions: bool
    ) -> dict:
        if (
            not row
            or row["status"] not in {"VALIDATED", "ACTIVE"}
            or not (row.get("validation") or {}).get("valid")
        ):
            raise HTTPException(status_code=409, detail="Only validated versions may be published")
        recovering_published = row["status"] == "ACTIVE" and view["active_version"] == version
        if (
            not recovering_published
            and row["validation"].get("baseline_version") != view["active_version"]
        ):
            raise HTTPException(status_code=409, detail="Active version changed; validate again")
        regression = row["validation"].get("regression") or {}
        if regression.get("changed", 0) and not acknowledge_regressions:
            raise HTTPException(
                status_code=409,
                detail="Verified-query regressions require explicit acknowledgement",
            )
        return row

    async def _commit_publication(
        self,
        view_id: str,
        version: int,
        user: dict,
        acknowledge_regressions: bool,
        *,
        preflight_signature: str,
    ) -> dict:
        """Publish the checked candidate in one metadata transaction.

        The view and version are read again inside the transaction and must
        still match the preflight; the pointer then moves with a revision CAS
        and the expected active version, so a concurrent publication, News
        change or drop is a 409 and no partial state is ever visible.
        """
        if user.get("session_id"):
            from app.core.redis import session_store
            from app.modules.assistant.security import session_security

            session = await session_store.get(user["session_id"])
            if not session or session_security(
                {**session, "session_id": user["session_id"]}
            ) != session_security(user):
                raise HTTPException(
                    status_code=403, detail="Publication execution context is unavailable"
                )
        async with intelligence_metadata(_writer(user)) as repo:
            current = await repo.get_view(view_id)
            view = _require_owned(_view_row(current) if current else None, user)
            stored = await repo.get_version(view_id, version)
            row = self._require_publishable(
                view, _version_row(stored) if stored else None, version, acknowledge_regressions
            )
            if self._publication_signature(row) != preflight_signature:
                raise HTTPException(
                    status_code=409, detail="Publication inputs changed; review and validate again"
                )
            if not (row["status"] == "ACTIVE" and view["active_version"] == version):
                await repo.publish(
                    view_id,
                    version,
                    expected_revision=int(view["metadata_revision"]),
                    expected_active=view["active_version"],
                )
            await self._audit("PUBLISH", view["name"], user)
        await _relink(view_id)
        from app.modules.ontology.representations import refresh_after_publish

        await refresh_after_publish(view_id, user)
        return {**view, "active_version": version, "status": "ACTIVE"}

    async def deprecate(self, view_id: str, user: dict) -> None:
        async with intelligence_metadata(_writer(user)) as repo:
            current = await repo.get_view(view_id)
            view = _require_owned(_view_row(current) if current else None, user)
            await repo.deprecate(view_id, expected_revision=int(view["metadata_revision"]))
            await self._audit("DEPRECATE", view["name"], user)
        await _relink(view_id)

    async def drop(self, view_id: str, user: dict) -> None:
        # The view goes first, then its versions, in one transaction.
        async with intelligence_metadata(_writer(user)) as repo:
            current = await repo.get_view(view_id)
            view = _require_owned(_view_row(current) if current else None, user)
            await repo.drop(view_id, expected_revision=int(view["metadata_revision"]))
        await self._audit("DROP", view["name"], user)
        await _relink(view_id)

    async def query(
        self, view_id: str, body: SemanticViewQuery, user: dict, *, agent_id: str | None = None,
        expected_fingerprint: str | None = None,
    ) -> dict:
        if expected_fingerprint is not None:
            if not agent_id or body.version is None:
                raise HTTPException(409, "Pinned semantic execution requires an agent and version")
            await self.get_version_for_agent(
                view_id, body.version, expected_fingerprint, user, agent_id=agent_id
            )
            view = await self._get(view_id, user)
            assert view is not None
        elif agent_id:
            if not await self.get_active_for_agent(view_id, user, agent_id=agent_id):
                raise HTTPException(status_code=404, detail="Semantic View not found")
            view = await self._get(view_id, user)
            assert view is not None
        else:
            view = await self._visible(view_id, user)
        version = body.version or view["active_version"]
        if not version:
            raise HTTPException(status_code=409, detail="Semantic View has no active version")
        row = await self._version(view_id, version, user)
        if not row or row["status"] not in {"ACTIVE", "DEPRECATED"}:
            raise HTTPException(status_code=404, detail="Semantic version not found")
        if not await self._source_access(row["definition"], user):
            raise HTTPException(status_code=403, detail="Semantic source is unavailable")
        ir = SemanticModelIR.from_ossie(row["definition"])
        if not await self._entity_access(ir, user):
            raise HTTPException(status_code=403, detail="Semantic entity reference is unavailable")
        time = None
        if body.time is not None and (body.time.range or body.time.grain):
            default = next(
                (
                    metric.default_time_dimension
                    for metric in ir.metrics
                    if metric.name in body.metrics and metric.default_time_dimension
                ),
                None,
            )
            time = {
                "dimension": body.time.dimension or default,
                "range": body.time.range,
                "grain": body.time.grain,
                "compare": body.time.compare,
            }
            if not time["dimension"]:
                raise HTTPException(status_code=422, detail="The metric has no time dimension")
        plan = SemanticPlan.from_dict(
            {
                "metrics": body.metrics,
                "dimensions": body.dimensions,
                "filters": [
                    {"field": field, "operator": "=", "value": value}
                    for field, value in body.filters.items()
                ],
                "named_filters": body.named_filters,
                "time": time,
                "order_by": [item.model_dump() for item in body.order_by],
                "limit": body.limit,
            }
        )
        return await self._execute_plan(view, row, ir, plan, user, body.limit)

    async def execute_plan(
        self, view_id: str, version: int, plan: SemanticPlan, user: dict,
        *, time_context: ExecutionTimeContext | None = None,
    ) -> dict:
        """Execute a pinned plan through the same authorization and compiler as QUERY."""
        view, row = await self._readable_version(view_id, version, user)
        if row["status"] not in {"ACTIVE", "DEPRECATED"}:
            raise HTTPException(status_code=409, detail="A published definition is required")
        ir = SemanticModelIR.from_ossie(row["definition"])
        if ir.fingerprint != row["fingerprint"]:
            raise HTTPException(status_code=409, detail="Semantic fingerprint does not match")
        return await self._execute_plan(view, row, ir, plan, user, plan.limit or 1000,
                                        time_context=time_context)

    async def _execute_plan(
        self,
        view: dict,
        row: dict,
        ir: SemanticModelIR,
        plan: SemanticPlan,
        user: dict,
        limit: int,
        *, time_context: ExecutionTimeContext | None = None,
    ) -> dict:
        compiled = SemanticCompiler().compile(ir, plan, time_context=time_context)
        started = time.monotonic()
        result = await query_service.execute(
            sql=compiled.sql,
            username=user["username"],
            encrypted_password=user["encrypted_password"],
            database=view["database_name"],
            role=user.get("active_role"),
            session_id=user.get("session_id"),
            max_rows=limit,
            security_context_version=int(user.get("security_context_version") or 1),
        )
        if result.error:
            raise HTTPException(status_code=422, detail="Semantic query failed")
        await self._audit("QUERY", view["name"], user)
        return {
            "view_id": row["view_id"],
            "version": row["version"],
            "model_fingerprint": ir.fingerprint,
            "plan": plan.as_dict(),
            "sql": compiled.sql,
            "columns": result.columns,
            "rows": result.rows,
            "query_id": getattr(result, "query_id", None),
            "truncated": result.truncated,
            "warnings": list(compiled.warnings),
            "time_context": time_context.as_dict() if time_context else None,
            # Frame 15e "6 rows · 0.4 s": how long the governed query took.
            "elapsed_ms": round((time.monotonic() - started) * 1000),
        }

    # ── Apache Ossie interchange (grammar/ddl.md section 12) ──────────

    @staticmethod
    async def _authorize_create(database: str, schema: str, user: dict) -> str | None:
        """Why the caller may not create a semantic view in ``database.schema``,
        or ``None``: ``CREATE SEMANTIC VIEW`` on the schema, as the gateway's
        policy engine answers on the caller's own session."""
        from app.sql_frontend.engine import current_engine
        from app.sql_frontend.engine.lakespace import (
            LakeSpaceSession,
            SemanticViewCreationRefused,
        )

        identity = SecurityContext(
            user["username"], cast(str, user.get("active_role")),
            session_id=user.get("session_id"),
            security_context_version=int(user.get("security_context_version") or 1),
        )
        async with current_engine().connect_as_caller(
            user["username"], "", identity=identity,
        ) as session:
            if not isinstance(session, LakeSpaceSession):
                return "Semantic views are created on the LakeSpace engine"
            try:
                await session.authorize_create_semantic_view(database, schema)
            except SemanticViewCreationRefused:
                if not await _schema_listed(session, database, schema):
                    return (f"The schema {database}.{schema} does not exist, or the active role "
                            "cannot see it")
                return (f"The active role may not create a semantic view in {database}.{schema}; "
                        "it needs CREATE SEMANTIC VIEW on the schema")
            except Exception:
                return (f"The schema {database}.{schema} does not exist, or the active role "
                        "may not use it")
        return None

    async def import_ossie(
        self, schema: str, text: str, user: dict, *, validate_only: bool,
    ) -> dict[str, Any]:
        """Create a semantic view in ``schema`` from Ossie YAML, as ``user``.

        Every problem is returned with its YAML path; nothing is stored unless
        the document, the privilege and every source pass. With
        ``validate_only`` the same checks run and nothing is stored. A created
        view is checked and published at once, so it is queryable like one
        published from its page; the creator owns it.
        """
        from app.modules.agents.semantic.ossie_interchange import Problem, import_ossie_yaml

        def answer(result: Any, *, created: bool = False, published: bool = False,
                   status: str, view: dict | None = None) -> dict[str, Any]:
            return {
                **result.as_dict(), "valid": not result.errors, "created": created,
                "published": published, "status": status, "view": view,
            }

        parts = schema.split(".") if isinstance(schema, str) else []
        imported = import_ossie_yaml(text)
        if len(parts) != 2 or not all(_IDENT.fullmatch(part) for part in parts):
            imported.errors.insert(0, Problem(
                "", "The schema is written '<database>.<schema>', without quotes"))
            return answer(imported, status="The schema name is not valid")
        database, schema_name = (part.lower() for part in parts)
        if imported.errors or imported.definition is None:
            return answer(imported, status="The Ossie YAML has problems; nothing was created")
        definition = imported.definition
        name = str(definition["name"])
        full_name = f"{database}.{schema_name}.{name}"
        ir = SemanticModelIR.from_ossie(definition)
        checked = validate_semantic_model_ir(ir)
        imported.errors.extend(Problem("semantic_model[0]", e) for e in checked.errors)
        imported.warnings.extend(Problem("semantic_model[0]", w) for w in checked.warnings)
        refusal = await self._authorize_create(database, schema_name, user)
        if refusal:
            imported.errors.insert(0, Problem("", refusal))
            return answer(imported, status=refusal)
        if not imported.errors:
            for index, dataset in enumerate(definition.get("datasets") or []):
                if not await self._source_access({"datasets": [dataset]}, user):
                    imported.errors.append(Problem(
                        f"semantic_model[0].datasets[{index}].source",
                        f"The active role cannot read {dataset.get('source')}",
                    ))
            if not imported.errors and not await self._entity_access(ir, user):
                imported.errors.append(
                    Problem("semantic_model[0]", "A shared entity reference is unavailable"))
        if not imported.errors:
            async with intelligence_metadata(_reader(user), read_only=True) as repo:
                if await repo.find_view(DEFAULT_CATALOG, database, schema_name, name):
                    imported.errors.append(Problem(
                        "semantic_model[0].name",
                        f"A semantic view {full_name} already exists; drop it or add a "
                        "version from its page",
                    ))
        if imported.errors:
            await self._audit_import(full_name, user, validate_only, "ERROR")
            return answer(imported, status="The Ossie YAML has problems; nothing was created")
        if validate_only:
            await self._audit_import(full_name, user, validate_only, "SUCCESS")
            return answer(imported, status=(
                f"The Ossie YAML is valid for creating semantic view {full_name}. "
                "No object has been created yet."))
        stored, stored_ir = self._parse(json.dumps(_flat_for_create(definition)), name)
        view_id = str(uuid4())
        # Checked as a first version (no baseline), then created, checked and
        # published in one store call that also checks the privilege; the
        # query process that answers a worksheet's CALL writes nothing else.
        report = await self._report(
            view_id, {"database_name": database, "active_version": None}, stored, user,
        )
        try:
            async with intelligence_metadata(_writer(user)) as repo:
                status = await repo.create_from_import(
                    database=database, schema=schema_name, name=name, view_id=view_id,
                    definition=stored, fingerprint=stored_ir.fingerprint, validation=report,
                )
        except MetadataIntegrityViolation:
            imported.errors.append(Problem(
                "semantic_model[0].name",
                f"A semantic view {full_name} already exists; drop it or add a version from "
                "its page",
            ))
            return answer(imported, status="The semantic view was not created")
        except MetadataPermissionDenied:
            refusal = (f"The active role may not create a semantic view in {database}."
                       f"{schema_name}; it needs CREATE SEMANTIC VIEW on the schema")
            imported.errors.insert(0, Problem("", refusal))
            return answer(imported, status=refusal)
        await self._audit("CREATE", name, user)
        await self._audit("VALIDATE", name, user)
        await _relink(view_id)
        if status != "ACTIVE":
            imported.warnings.extend(Problem("", str(e)) for e in report.get("errors") or [])
            return answer(imported, created=True, view=await self.describe(view_id, user),
                          status=(f"Semantic view {full_name} was created from Ossie YAML as a "
                                  "draft; its check found problems, listed in the warnings"))
        await self._audit("PUBLISH", name, user)
        from app.modules.ontology.representations import refresh_after_publish

        await refresh_after_publish(view_id, user)
        return answer(imported, created=True, published=True,
                      view=await self.describe(view_id, user), status=(
                          f"Semantic view {full_name} was successfully created from Ossie YAML."))

    async def _audit_import(
        self, name: str, user: dict, validate_only: bool, status: str,
    ) -> None:
        await write_audit_log(
            event_type="SEMANTIC_VIEW", user_name=user["username"],
            action="VALIDATE_OSSIE" if validate_only else "IMPORT_OSSIE",
            object_type="SEMANTIC_VIEW", object_name=name, status=status,
            session_id=user.get("session_id"), active_role=user.get("active_role"),
            security_context_version=user.get("security_context_version"),
        )

    async def export_ossie(self, view_id: str, user: dict) -> dict[str, Any]:
        """The view's definition as Ossie 0.1.1 YAML, for a caller who can see it:
        the active version, or the newest draft for its manager."""
        from app.modules.agents.semantic.ossie_interchange import export_ossie_yaml

        view = await self._visible(view_id, user)
        version = view["active_version"]
        if version is None and can_manage(view["owner_name"], user):
            version = await self._latest(view_id, user) or None
        row = await self._version(view_id, version, user) if version else None
        if not row:
            raise HTTPException(status_code=404, detail="Semantic View not found")
        definition = row["definition"]
        if str(definition.get("version") or "") not in SUPPORTED_VERSIONS:
            raise HTTPException(
                status_code=422, detail="This legacy version cannot be exported as Ossie YAML")
        await self._audit("EXPORT_OSSIE", view["name"], user)
        return {
            "name": view["name"],
            "full_name": f"{view['database_name']}.{view['schema_name']}.{view['name']}",
            "version": version,
            "filename": f"{view['name']}.ossie.yaml",
            "yaml": export_ossie_yaml(definition),
        }

    async def export_ossie_by_name(self, full_name: str, user: dict) -> dict[str, Any]:
        """:meth:`export_ossie` for ``'<database>.<schema>.<view>'``."""
        parts = full_name.split(".") if isinstance(full_name, str) else []
        if len(parts) != 3 or not all(_IDENT.fullmatch(part) for part in parts):
            raise HTTPException(
                status_code=422,
                detail="The semantic view is written '<database>.<schema>.<view>', without quotes",
            )
        database, schema_name, name = (part.lower() for part in parts)
        async with intelligence_metadata(_reader(user), read_only=True) as repo:
            row = await repo.find_view(DEFAULT_CATALOG, database, schema_name, name)
        if not row:
            raise HTTPException(status_code=404, detail="Semantic View not found")
        return await self.export_ossie(str(row["id"]), user)

    @staticmethod
    async def _audit(action: str, name: str, user: dict) -> None:
        await write_audit_log(
            event_type="SEMANTIC_VIEW",
            user_name=user["username"],
            action=action,
            object_type="SEMANTIC_VIEW",
            object_name=name,
            status="SUCCESS",
            session_id=user.get("session_id"),
            active_role=user.get("active_role"),
            security_context_version=user.get("security_context_version"),
        )


async def _schema_listed(session: Any, database: str, schema: str) -> bool:
    """Whether ``SHOW SCHEMAS IN DATABASE`` lists ``schema`` to the session's
    role. The gateway refuses a missing schema as it refuses a schema without
    the privilege; this tells the two apart. A failed listing counts as
    listed, so the privilege message stands."""
    quoted = '"' + database.replace('"', '""') + '"'
    try:
        async with session.cursor(dicts=True) as cursor:
            await cursor.execute(f"SHOW SCHEMAS IN DATABASE {quoted}")
            rows = await cursor.fetchall()
    except Exception:  # noqa: BLE001 - the privilege message is the safe answer
        return True
    return any(str(row.get("name") or "").lower() == schema for row in rows)


async def _relink(view_id: str) -> None:
    """Point the catalog's securable links at this view's current datasets."""
    from app.modules.catalog.links import SEMANTIC_VIEW, refresh_owner_links

    await refresh_owner_links(SEMANTIC_VIEW, view_id)


semantic_view_service = SemanticViewService()


@router.get("", response_class=SanitizingJSONResponse)
async def list_semantic_views(user: CurrentUser):
    return await semantic_view_service.list(user)


@router.post("", status_code=201, response_class=SanitizingJSONResponse)
async def create_semantic_view(body: SemanticViewCreate, user: CurrentUser):
    return await semantic_view_service.create(body, user)


class OssieImport(BaseModel):
    """Ossie YAML for a new semantic view in ``schema`` (``<database>.<schema>``)."""

    schema_name: str = Field(min_length=1, max_length=257)
    yaml: str = Field(min_length=1, max_length=1_000_000)


@router.post("/ossie/validate", response_class=SanitizingJSONResponse)
async def validate_ossie_yaml(body: OssieImport, user: CurrentUser):
    return await semantic_view_service.import_ossie(
        body.schema_name, body.yaml, user, validate_only=True)


@router.post("/ossie/import", response_class=SanitizingJSONResponse)
async def import_ossie_yaml(body: OssieImport, user: CurrentUser):
    result = await semantic_view_service.import_ossie(
        body.schema_name, body.yaml, user, validate_only=False)
    if not result["created"]:
        return SanitizingJSONResponse(status_code=422, content=result)
    return SanitizingJSONResponse(status_code=201, content=result)


@router.get("/{view_id}/ossie", response_class=SanitizingJSONResponse)
async def export_ossie_yaml(view_id: str, user: CurrentUser):
    return await semantic_view_service.export_ossie(view_id, user)


@router.get("/{view_id}", response_class=SanitizingJSONResponse)
async def describe_semantic_view(view_id: str, user: CurrentUser):
    return await semantic_view_service.describe(view_id, user)


@router.get("/{view_id}/metric-usage", response_class=SanitizingJSONResponse)
async def semantic_view_metric_usage(view_id: str, user: CurrentUser):
    return await semantic_view_service.metric_usage(view_id, user)


@router.get("/{view_id}/metrics/{metric}/places", response_class=SanitizingJSONResponse)
async def semantic_view_metric_places(view_id: str, metric: str, user: CurrentUser):
    if not metric or len(metric) > 128:
        raise HTTPException(
            status_code=422, detail="A metric name of 1 to 128 characters is required",
        )
    return await semantic_view_service.metric_places(view_id, metric, user)


@router.post("/{view_id}/versions/{version}/preview", response_class=SanitizingJSONResponse)
async def preview_semantic_view(
    view_id: str, version: int, body: SemanticViewPreview, user: CurrentUser
):
    return await semantic_view_service.preview(view_id, version, body.question, user)


@router.get("/{view_id}/versions/{version}/quality", response_class=SanitizingJSONResponse)
async def quality_semantic_view(view_id: str, version: int, user: CurrentUser):
    return await semantic_view_service.quality(view_id, version, user)


@router.post(
    "/{view_id}/versions/{version}/verified-queries",
    status_code=201,
    response_class=SanitizingJSONResponse,
)
async def add_semantic_view_verified_query(
    view_id: str, version: int, body: SemanticViewVerifiedQueryCreate, user: CurrentUser
):
    return await semantic_view_service.add_verified_query(view_id, version, body, user)


@router.post("/{view_id}/versions", status_code=201, response_class=SanitizingJSONResponse)
async def add_semantic_version(view_id: str, body: SemanticViewVersionCreate, user: CurrentUser):
    return await semantic_view_service.add_version(view_id, body, user)


@router.post("/{view_id}/versions/{version}/validate", response_class=SanitizingJSONResponse)
async def validate_semantic_view(view_id: str, version: int, user: CurrentUser):
    return await semantic_view_service.validate(view_id, version, user)


@router.post("/{view_id}/versions/{version}/publish", response_class=SanitizingJSONResponse)
async def publish_semantic_view(
    view_id: str,
    version: int,
    user: CurrentUser,
    body: SemanticViewPublish | None = None,
):
    return await semantic_view_service.publish(
        view_id,
        version,
        user,
        acknowledge_regressions=body.acknowledge_regressions if body else False,
    )


@router.post("/{view_id}/versions/{version}/restore", response_class=SanitizingJSONResponse)
async def restore_semantic_view_version(
    view_id: str, version: int, user: CurrentUser, body: SemanticViewRestore | None = None,
):
    return await semantic_view_service.restore(
        view_id, version, user,
        acknowledge_regressions=body.acknowledge_regressions if body else False,
    )


@router.post("/{view_id}/query", response_class=SanitizingJSONResponse)
async def query_semantic_view(view_id: str, body: SemanticViewQuery, user: CurrentUser):
    try:
        return await semantic_view_service.query(view_id, body, user)
    except SemanticPlanError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{view_id}/news/defaults", response_class=SanitizingJSONResponse)
async def semantic_view_news_defaults(view_id: str, user: CurrentUser):
    from app.modules.intelligence.newsroom import newsroom_service

    return await newsroom_service.defaults(view_id, user)


@router.put("/{view_id}/news", response_class=SanitizingJSONResponse)
async def configure_semantic_view_news(view_id: str, body: NewsSettings, user: CurrentUser):
    from app.modules.intelligence.newsroom import newsroom_service

    return await newsroom_service.configure(view_id, body, user)


@router.post("/{view_id}/deprecate", status_code=204)
async def deprecate_semantic_view(view_id: str, user: CurrentUser):
    await semantic_view_service.deprecate(view_id, user)


@router.delete("/{view_id}", status_code=204)
async def drop_semantic_view(view_id: str, user: CurrentUser):
    await semantic_view_service.drop(view_id, user)


# Rule proposals are authored in Agent Studio, but their governed object is a
# Semantic View. Reuse the handlers so both URL families share one lifecycle.
from app.modules.agents.router import (  # noqa: E402
    approve_rule_proposal,
    create_rule_proposal,
    list_rule_proposals,
    preview_rule_proposal,
    reject_rule_proposal,
)
from app.modules.agents.schemas import (  # noqa: E402
    RuleProposalListResponse,
    RuleProposalPreviewResponse,
    RuleProposalView,
)

router.add_api_route(
    "/{model_id}/rule-proposals",
    create_rule_proposal,
    methods=["POST"],
    response_model=RuleProposalView,
    status_code=201,
)
router.add_api_route(
    "/{model_id}/rule-proposals",
    list_rule_proposals,
    methods=["GET"],
    response_model=RuleProposalListResponse,
)
router.add_api_route(
    "/{model_id}/rule-proposals/{proposal_id}/preview",
    preview_rule_proposal,
    methods=["POST"],
    response_model=RuleProposalPreviewResponse,
)
router.add_api_route(
    "/{model_id}/rule-proposals/{proposal_id}/approve",
    approve_rule_proposal,
    methods=["POST"],
    response_model=RuleProposalView,
)
router.add_api_route(
    "/{model_id}/rule-proposals/{proposal_id}/reject",
    reject_rule_proposal,
    methods=["POST"],
    response_model=RuleProposalView,
)
