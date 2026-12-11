"""Model grants in the ML API (decision B, 2026-12-11).

The ML API checks the caller's ownership of a model, or ``USAGE`` on it from
the policy store, before it lists, reads, scores, changes or deletes it
(``access_control.model_access``). The owner uses and manages their model under
any role; a role with ``USAGE`` on the model, or on ALL or FUTURE models of its
database or schema, directly or through the role hierarchy, may see and use it
but not change it; an active ``ACCOUNTADMIN`` sees every model and still needs
``USAGE`` to score with one. An unreadable store grants nothing, and every
refusal is audited. The store's own reach (the role hierarchy, the active role
only) is proven on PostgreSQL 17 in
``tests/integration/test_metadata_policy_model_grants.py``.
"""

from __future__ import annotations

from unittest.mock import AsyncMock
from uuid import UUID

import pyarrow as pa
import pytest
from fastapi import HTTPException

from app.modules.access_control import model_access
from app.modules.access_control.model_access import (
    ModelAccessDenied,
    ModelAccessUnavailable,
    ModelGrants,
)
from app.modules.access_control.policy_store import Snapshot, StoreGrant
from app.modules.access_control.security_context import SecurityContext
from app.modules.ml_engine import router as ml_router
from app.modules.ml_engine.registry.repository import ModelRegistryRepository
from app.modules.ml_engine.runtime.model_runtime import ModelRuntime
from app.modules.ml_engine.service import ml_engine_service

CHURN = "6f1c1d1e-0000-4000-8000-000000000001"
DEMAND = "6f1c1d1e-0000-4000-8000-000000000002"
LEGACY = "imported-7"
ANA = SecurityContext("ana", "analyst", session_id="s-ana")
BO = SecurityContext("bo", "analyst", session_id="s-bo")
ADMIN = SecurityContext("root_admin", "ACCOUNTADMIN", session_id="s-admin")


def model(model_id=CHURN, owner="ana", database="sales", schema="public", name="churn"):
    return {"model_id": model_id, "model_name": name, "created_by": owner,
            "database_name": database, "schema_name": schema, "tenant_name": "default"}


def grant(scope="object", *, model_id=None, database=None, schema=None, privilege="USAGE",
          role="analyst", kind="model"):
    return StoreGrant(scope=scope, privilege=privilege, grantee_role=role, grant_option=False,
                      object_id=UUID(model_id) if model_id else None, object_kind=kind,
                      database=database, schema=schema)


def grants(*rows):
    return ModelGrants.from_snapshot(Snapshot(revision=7, grants=tuple(rows)))


@pytest.fixture
def audit(monkeypatch):
    writer = AsyncMock()
    monkeypatch.setattr("app.common.audit.write_audit_log", writer)
    return writer


@pytest.fixture
def store(monkeypatch):
    """The policy store's answer for the caller: set ``.answer`` or ``.failure``."""
    state = type("Store", (), {"answer": grants(), "failure": None, "reads": 0})()

    async def read(actor):
        state.reads += 1
        if state.failure is not None:
            raise ModelAccessUnavailable()
        return state.answer

    monkeypatch.setattr(model_access, "read_grants", read)
    return state


# ── The rule ─────────────────────────────────────────────────────────────


def test_the_owner_uses_and_manages_under_any_role_without_a_grant():
    for role in ("analyst", "viewer", "ACCOUNTADMIN"):
        owner = SecurityContext("ana", role)
        for need in ("see", "use", "manage"):
            assert model_access.may(need, owner, model(), None)


def test_another_person_needs_usage_and_never_manages():
    assert not model_access.may("see", BO, model(), grants())
    assert not model_access.may("use", BO, model(), grants())
    shared = grants(grant(model_id=CHURN))
    assert model_access.may("see", BO, model(), shared)
    assert model_access.may("use", BO, model(), shared)
    assert not model_access.may("manage", BO, model(), shared)
    # USAGE on another model gives nothing on this one.
    assert not model_access.may("use", BO, model(), grants(grant(model_id=DEMAND)))


def test_all_counts_as_usage_and_other_privileges_or_kinds_do_not():
    assert model_access.may("use", BO, model(), grants(grant(model_id=CHURN, privilege="ALL")))
    assert not model_access.may("use", BO, model(), grants(
        grant(model_id=CHURN, privilege="MONITOR")))
    assert not model_access.may("use", BO, model(), grants(
        grant("all", database="sales", kind="table", privilege="USAGE")))


@pytest.mark.parametrize(("rows", "allowed"), [
    ([grant("all", database="sales", schema="public")], True),
    ([grant("future", database="sales", schema="public")], True),
    ([grant("future", database="sales")], True),            # the whole database
    ([grant("all", database="sales", schema="other")], False),
    ([grant("all", database="hr")], False),
    ([grant("all", database="Sales", schema="public")], False),  # names compare exactly
])
def test_all_and_future_models_in_a_database_or_schema(rows, allowed):
    assert model_access.may("use", BO, model(), grants(*rows)) is allowed


def test_a_model_without_schema_or_database_is_reached_only_as_it_is_scoped():
    no_schema = model(schema=None)
    assert not model_access.may("use", BO, no_schema, grants(
        grant("all", database="sales", schema="public")))
    assert model_access.may("use", BO, no_schema, grants(grant("all", database="sales")))
    nowhere = model(database=None, schema=None)
    assert not model_access.may("use", BO, nowhere, grants(grant("all", database="sales")))
    assert model_access.may("use", BO, nowhere, grants(grant(model_id=CHURN)))


def test_an_imported_model_without_a_uuid_is_its_owners_only():
    legacy = model(model_id=LEGACY)
    assert model_access.may("use", ANA, legacy, None)
    assert not model_access.may("use", BO, legacy, grants(grant(model_id=CHURN)))


def test_grants_reaching_through_the_hierarchy_count_as_the_active_roles():
    # The store returns only grants that reach the active role; one held by an
    # inherited role (reader) counts like one held by the active role.
    inherited = grants(grant(model_id=CHURN, role="reader"))
    assert model_access.may("use", BO, model(), inherited)


def test_accountadmin_sees_every_model_but_needs_usage_to_use_it():
    for role in ("ACCOUNTADMIN", "accountadmin", "AccountAdmin"):
        admin = SecurityContext("root_admin", role)
        assert model_access.may("see", admin, model(), grants())
        assert not model_access.may("use", admin, model(), grants())
        assert not model_access.may("manage", admin, model(), grants(grant(model_id=CHURN)))
    assert model_access.may("use", ADMIN, model(), grants(grant(model_id=CHURN)))
    # Another administrator role sees only what it is granted.
    assert not model_access.may("see", SecurityContext("sec", "securityadmin"), model(), grants())


# ── The check: store reads, refusals and audit ───────────────────────────


async def test_the_owner_is_answered_without_reading_the_store(store, audit):
    store.failure = True
    await model_access.require("use", ANA, model())
    await model_access.require("manage", ANA, model())
    assert store.reads == 0
    audit.assert_not_awaited()


async def test_an_unreadable_store_refuses_and_is_audited(store, audit):
    store.failure = True
    with pytest.raises(ModelAccessUnavailable):
        await model_access.require("use", BO, model())
    event = audit.await_args.kwargs
    assert (event["status"], event["decision"], event["deny_reason"]) == (
        "DENIED", "DENY", "policy_store_unavailable")
    # A non-owner is refused a change whatever the store says.
    with pytest.raises(ModelAccessDenied) as refused:
        await model_access.require("manage", BO, model())
    assert refused.value.status_code == 404


async def test_the_real_reader_fails_closed(monkeypatch):
    class Broken:
        def __init__(self, connection, actor):
            pass

        async def session_model_grants(self):
            raise RuntimeError("permission denied for function")

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def scope(actor, read_only=False):
        yield object()

    monkeypatch.setattr(model_access, "LakeSpacePolicyRepository", Broken)
    monkeypatch.setattr(model_access, "metadata_scope", scope)
    with pytest.raises(ModelAccessUnavailable) as refused:
        await model_access.read_grants(BO)
    assert "permission" not in str(refused.value)


async def test_refusals_hide_what_the_caller_cannot_see_and_are_audited(store, audit):
    with pytest.raises(ModelAccessDenied) as refused:
        await model_access.require("use", BO, model())
    assert (refused.value.status_code, str(refused.value)) == (404, model_access.NOT_FOUND)
    event = audit.await_args.kwargs
    assert (event["user_name"], event["active_role"], event["object_name"], event["action"],
            event["deny_reason"]) == ("bo", "analyst", CHURN, "MODEL_USE", "no_usage")

    store.answer = grants(grant(model_id=CHURN))
    await model_access.require("use", BO, model())
    with pytest.raises(ModelAccessDenied) as refused:
        await model_access.require("manage", BO, model())
    assert (refused.value.status_code, str(refused.value)) == (403, model_access.NOT_OWNER)
    assert audit.await_args.kwargs["deny_reason"] == "not_owner"

    store.answer = grants()
    with pytest.raises(ModelAccessDenied) as refused:
        await model_access.require("use", ADMIN, model())
    assert (refused.value.status_code, str(refused.value)) == (403, model_access.NO_USAGE)


async def test_a_failed_audit_write_does_not_turn_a_refusal_into_access(store, monkeypatch):
    monkeypatch.setattr("app.common.audit.write_audit_log",
                        AsyncMock(side_effect=RuntimeError("audit down")))
    with pytest.raises(ModelAccessDenied):
        await model_access.require("use", BO, model())


# ── Listing ──────────────────────────────────────────────────────────────


class Listing:
    """The registry's candidate query: returns every model it is given."""

    def __init__(self, rows):
        self.rows = rows
        self.asked = None

    async def list_candidate_models(self, **kwargs):
        self.asked = kwargs
        return [dict(row) for row in self.rows]


@pytest.fixture
def listing(monkeypatch):
    rows = [model(), model(DEMAND, owner="cy", name="demand"),
            model("6f1c1d1e-0000-4000-8000-000000000003", owner="cy", schema="ops", name="eta"),
            model(LEGACY, owner="cy", name="legacy")]
    repo = Listing(rows)
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def opened(self, actor, *, read_only=False):
        yield repo

    monkeypatch.setattr(ModelRegistryRepository, "_repository", opened)
    return repo


async def test_the_list_shows_owned_and_granted_models_with_how_they_are_reached(
    store, listing,
):
    store.answer = grants(grant(model_id=DEMAND), grant("all", database="sales", schema="ops"))
    seen = await ModelRegistryRepository().list_visible_models(
        actor=ANA, database_name=None)
    assert [(m["model_name"], m["access"]) for m in seen] == [
        ("churn", "owner"), ("demand", "usage"), ("eta", "usage")]
    assert listing.asked["model_ids"] == [DEMAND]
    assert listing.asked["databases"] == ["sales"] and listing.asked["everything"] is False


async def test_accountadmin_lists_every_model_and_a_stranger_only_their_own(store, listing):
    seen = await ModelRegistryRepository().list_visible_models(actor=ADMIN, database_name=None)
    assert {m["access"] for m in seen} == {"administrator"} and len(seen) == 4
    assert listing.asked["everything"] is True
    seen = await ModelRegistryRepository().list_visible_models(
        actor=SecurityContext("ana", "viewer"), database_name=None)
    assert [m["model_name"] for m in seen] == ["churn"]


async def test_the_list_fails_closed_when_the_store_is_unreadable(store, listing):
    store.failure = True
    with pytest.raises(ModelAccessUnavailable):
        await ModelRegistryRepository().list_visible_models(actor=ANA, database_name=None)
    assert listing.asked is None


# ── The API ──────────────────────────────────────────────────────────────

USER = {"username": "bo", "active_role": "analyst", "assigned_roles": ["analyst"],
        "security_context_version": 2, "tenant": "default", "session_id": "s-bo"}


async def test_the_model_list_answers_503_when_the_store_is_unreadable(monkeypatch):
    monkeypatch.setattr(ml_engine_service, "list_visible_models",
                        AsyncMock(side_effect=ModelAccessUnavailable()))
    with pytest.raises(HTTPException) as refused:
        await ml_router.list_models(database_name=None, user=USER)
    assert refused.value.status_code == 503


@pytest.mark.parametrize(("answer", "status"), [
    (grants(), 404), (grants(grant(model_id=CHURN)), 403),
])
async def test_only_the_owner_changes_or_deletes_a_model(monkeypatch, store, audit, answer,
                                                         status):
    store.answer = answer
    monkeypatch.setattr(ml_engine_service.repository, "model_row",
                        AsyncMock(return_value=model()))
    update = AsyncMock(return_value=True)
    monkeypatch.setattr(ml_engine_service.repository, "update_description", update)
    delete = AsyncMock()
    monkeypatch.setattr(ml_engine_service.repository, "delete_model", delete)
    body = ml_router.ModelDescriptionUpdate(description="x", expected_revision=1)
    with pytest.raises(HTTPException) as refused:
        await ml_router.update_model_description(CHURN, body, user=USER)
    assert refused.value.status_code == status
    with pytest.raises(HTTPException) as refused:
        await ml_router.delete_model(CHURN, database_name=None, user=USER)
    assert refused.value.status_code == status
    update.assert_not_awaited()
    delete.assert_not_awaited()


async def test_the_detail_is_refused_as_not_found_without_usage(monkeypatch, store, audit):
    monkeypatch.setattr(ml_engine_service.repository, "model_row",
                        AsyncMock(return_value=model()))
    with pytest.raises(HTTPException) as refused:
        await ml_router.get_model(CHURN, database_name=None, user=USER)
    assert refused.value.status_code == 404
    assert audit.await_args.kwargs["action"] == "MODEL_SEE"


# ── Scoring ──────────────────────────────────────────────────────────────


class SharedRegistry:
    """A registry where bo's lookup of his own version finds nothing, so the
    runtime asks for a shared one, which the access check guards."""

    def __init__(self, row):
        self.row = row

    async def get_version(self, *args, **kwargs):
        return None

    async def shared_version(self, model_id, version, *, database_name, tenant):
        await model_access.require("use", BO, {
            "model_id": self.row["model_id"], "created_by": self.row["model_owner"],
            "database_name": self.row["database_name"], "schema_name": self.row["schema_name"],
        })
        return self.row


async def test_scoring_another_persons_version_needs_usage(store, audit):
    row = {"model_id": CHURN, "version": 1, "model_name": "churn", "model_owner": "ana",
           "database_name": "sales", "schema_name": "public", "artifact_uri": "x"}
    runtime = ModelRuntime(repository=SharedRegistry(row))
    with pytest.raises(ModelAccessDenied) as refused:
        await runtime.predict_version(CHURN, 1, pa.table({"a": [1]}), owner_name="bo",
                                      database_name="sales")
    assert refused.value.status_code == 404
    # With USAGE the version resolves and goes on to load the artifact.
    store.answer = grants(grant(model_id=CHURN))
    runtime.load = AsyncMock(side_effect=RuntimeError("loaded"))
    with pytest.raises(RuntimeError, match="loaded"):
        await runtime.predict_version(CHURN, 1, pa.table({"a": [1]}), owner_name="bo",
                                      database_name="sales")


async def test_predicting_with_a_model_the_role_cannot_use_is_a_404_or_403(monkeypatch):
    for exc, status in ((ModelAccessDenied(model_access.NOT_FOUND, visible=False), 404),
                        (ModelAccessDenied(model_access.NO_USAGE, visible=True), 403),
                        (ModelAccessUnavailable(), 503)):
        monkeypatch.setattr(ml_engine_service, "predict_version", AsyncMock(side_effect=exc))
        request = ml_router.VersionPredictRequest(model_id=CHURN, version=1, features={"a": 1})
        with pytest.raises(HTTPException) as refused:
            await ml_router.predict_version(request, user=USER)
        assert refused.value.status_code == status


async def test_an_alias_to_a_shared_model_is_checked_at_each_use(monkeypatch, store, audit):
    from contextlib import asynccontextmanager

    row = {"model_id": CHURN, "version": 1, "model_name": "churn", "model_owner": "ana",
           "database_name": "sales", "schema_name": "public"}

    class Aliases:
        async def resolve_alias(self, *args, **kwargs):
            return row

    @asynccontextmanager
    async def opened(self, actor, *, read_only=False):
        yield Aliases()

    monkeypatch.setattr(ModelRegistryRepository, "_repository", opened)
    registry = ModelRegistryRepository()
    store.answer = grants(grant(model_id=CHURN))
    assert (await registry.resolve_alias(
        "scores", owner_name="bo", database_name="sales", actor=BO))["model_id"] == CHURN
    store.answer = grants()  # revoked
    with pytest.raises(ModelAccessDenied):
        await registry.resolve_alias("scores", owner_name="bo", database_name="sales", actor=BO)
