"""Creating and reading semantic views through Ossie YAML as the caller:
the privilege, the source checks, validate-only, the procedure answers and
the analysis detail (grammar/ddl.md section 12)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.modules.access_control.security_context import SecurityContext
from app.modules.intelligence import ossie_procedures
from app.modules.intelligence import semantic_views as module
from app.modules.intelligence.semantic_views import SemanticViewService
from app.sql_frontend.engine.analysis import ProcedureCall, _detail

TPCDS = (Path(__file__).parents[1] / "fixtures" / "ossie" / "tpcds_semantic_model.yaml").read_text()


def _user() -> dict:
    return {
        "username": "alice", "active_role": "analyst", "roles": ["analyst"],
        "assigned_roles": ["analyst"], "session_id": "s-1",
        "security_context_version": 3, "encrypted_password": "",
    }


@pytest.fixture
def service(monkeypatch):
    # The gateway reads metric expressions; that check is covered by the
    # requires_gateway semantic tests and the engine-stack docs example.
    from app.modules.agents.semantic.runtime import SemanticValidation

    monkeypatch.setattr(module, "validate_semantic_model_ir",
                        lambda ir: SemanticValidation())
    svc = SemanticViewService()
    svc._authorize_create = AsyncMock(return_value=None)  # type: ignore[method-assign]
    svc._source_access = AsyncMock(return_value=True)  # type: ignore[method-assign]
    svc._entity_access = AsyncMock(return_value=True)  # type: ignore[method-assign]
    svc._report = AsyncMock(return_value={"valid": True, "errors": []})  # type: ignore[method-assign]
    svc.describe = AsyncMock(return_value={"id": "view-1"})  # type: ignore[method-assign]
    svc._audit = AsyncMock()  # type: ignore[method-assign]
    svc._audit_import = AsyncMock()  # type: ignore[method-assign]
    monkeypatch.setattr(module, "_relink", AsyncMock())
    published = AsyncMock()
    monkeypatch.setattr("app.modules.ontology.representations.refresh_after_publish", published)
    existing: dict = {"row": None, "created": [], "status": "ACTIVE", "error": None}

    class Repo:
        async def find_view(self, *args):
            existing.setdefault("asked", []).append(args)
            return existing["row"]

        async def create_from_import(self, **kwargs):
            if existing["error"]:
                raise existing["error"]
            existing["created"].append(kwargs)
            return existing["status"]

    @asynccontextmanager
    async def metadata(*args, **kwargs):
        yield Repo()

    monkeypatch.setattr(module, "intelligence_metadata", metadata)
    svc.existing = existing  # type: ignore[attr-defined]
    svc.published = published  # type: ignore[attr-defined]
    return svc


async def test_validate_only_checks_everything_and_creates_nothing(service):
    result = await service.import_ossie("TPCDS.Public", TPCDS, _user(), validate_only=True)
    assert result["valid"] and not result["created"]
    assert "No object has been created yet" in result["status"]
    assert "tpcds.public.tpcds_retail_model" in result["status"]
    service._authorize_create.assert_awaited_once_with("tpcds", "public", _user())
    assert service._source_access.await_count == 5
    assert service.existing["asked"] == [("default_catalog", "tpcds", "public",
                                          "tpcds_retail_model")]
    assert service.existing["created"] == []
    service._report.assert_not_awaited()


async def test_a_create_stores_checks_and_publishes_as_the_caller(service):
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert result["created"] and result["published"] and result["valid"]
    assert result["status"] == (
        "Semantic view tpcds.public.tpcds_retail_model was successfully created from Ossie YAML.")
    # One store call creates, records the check and publishes.
    [created] = service.existing["created"]
    assert (created["database"], created["schema"], created["name"]) == (
        "tpcds", "public", "tpcds_retail_model")
    assert created["validation"] == {"valid": True, "errors": []}
    assert created["definition"]["name"] == "tpcds_retail_model"
    view_id, view, definition, user = service._report.await_args.args
    assert view_id == created["view_id"] and view == {"database_name": "tpcds",
                                                      "active_version": None}
    assert definition == created["definition"] and user["username"] == "alice"
    assert [c.args[0] for c in service._audit.await_args_list] == [
        "CREATE", "VALIDATE", "PUBLISH"]
    service.published.assert_awaited_once_with(created["view_id"], _user())


async def test_a_role_without_create_semantic_view_is_refused_before_any_check(service):
    refusal = ("The active role may not create a semantic view in tpcds.public; "
               "it needs CREATE SEMANTIC VIEW on the schema")
    service._authorize_create.return_value = refusal
    for validate_only in (True, False):
        result = await service.import_ossie("tpcds.public", TPCDS, _user(),
                                            validate_only=validate_only)
        assert not result["valid"] and not result["created"]
        assert result["errors"][0] == {"path": "", "message": refusal}
    service._source_access.assert_not_awaited()
    assert service.existing["created"] == []


async def test_an_unreadable_source_is_named_by_its_dataset(service):
    async def readable(definition, user):
        return definition["datasets"][0]["name"] != "customer"

    service._source_access.side_effect = readable
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert not result["created"]
    assert [e["path"] for e in result["errors"]] == ["semantic_model[0].datasets[2].source"]
    assert "tpcds.public.customer" in result["errors"][0]["message"]
    assert service.existing["created"] == []


async def test_an_existing_view_of_the_name_is_not_replaced(service):
    service.existing["row"] = {"id": "old"}
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert [e["path"] for e in result["errors"]] == ["semantic_model[0].name"]
    assert service.existing["created"] == []


async def test_a_bad_schema_or_document_never_reaches_the_gateway(service):
    for schema in ("tpcds", "a.b.c", '"x".y', ""):
        result = await service.import_ossie(schema, TPCDS, _user(), validate_only=True)
        assert not result["valid"]
    result = await service.import_ossie("a.b", "version: 0.3.0.dev0\nsemantic_model: []",
                                        _user(), validate_only=True)
    assert [e["path"] for e in result["errors"]][0] == "version"
    service._authorize_create.assert_not_awaited()


async def test_a_view_whose_check_fails_stays_a_draft_and_says_so(service):
    service._report.return_value = {"valid": False, "errors": ["Source access is unavailable"]}
    service.existing["status"] = "DRAFT"
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert result["created"] and not result["published"]
    assert "as a draft; its check found problems" in result["status"]
    assert {"path": "", "message": "Source access is unavailable"} in result["warnings"]
    service.published.assert_not_awaited()


async def test_the_store_refusal_or_a_name_taken_meanwhile_creates_nothing(service):
    from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied

    service.existing["error"] = MetadataPermissionDenied()
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert not result["created"]
    assert "needs CREATE SEMANTIC VIEW on the schema" in result["errors"][0]["message"]
    service.existing["error"] = MetadataIntegrityViolation()
    result = await service.import_ossie("tpcds.public", TPCDS, _user(), validate_only=False)
    assert not result["created"]
    assert [e["path"] for e in result["errors"]] == ["semantic_model[0].name"]
    service._audit.assert_not_awaited()


async def test_the_create_procedure_answers_one_status_row(monkeypatch, service):
    monkeypatch.setattr(module, "semantic_view_service", service)
    security = SecurityContext("alice", "analyst", session_id="s-1",
                               security_context_version=3)
    call = ProcedureCall(ossie_procedures.CREATE, ("tpcds.public", TPCDS, True))
    columns, rows = await ossie_procedures.run_procedure(
        call, security=security, session_id="s-1")
    assert columns == ["status"] and "No object has been created yet" in rows[0][0]
    caller = service._authorize_create.await_args.args[2]
    assert (caller["username"], caller["active_role"], caller["session_id"],
            caller["security_context_version"]) == ("alice", "analyst", "s-1", 3)

    bad = ProcedureCall(ossie_procedures.CREATE, ("tpcds.public", "version: 0.2.0.dev0", False))
    with pytest.raises(ossie_procedures.ProcedureRefused, match=r"^version: Ossie 0.2.0.dev0"):
        await ossie_procedures.run_procedure(bad, security=security, session_id="s-1")


async def test_the_read_procedure_answers_the_yaml(monkeypatch, service):
    monkeypatch.setattr(module, "semantic_view_service", service)
    service.export_ossie_by_name = AsyncMock(  # type: ignore[method-assign]
        return_value={"yaml": "version: 0.1.1\n"})
    security = SecurityContext("alice", "analyst", session_id="s-1")
    call = ProcedureCall(ossie_procedures.READ, ("tpcds.public.tpcds_retail_model",))
    assert await ossie_procedures.run_procedure(call, security=security, session_id="s-1") == (
        ["ossie_yaml"], [["version: 0.1.1\n"]])
    service.export_ossie_by_name.side_effect = HTTPException(404, "Semantic View not found")
    with pytest.raises(ossie_procedures.ProcedureRefused, match="not found"):
        await ossie_procedures.run_procedure(call, security=security, session_id="s-1")


async def test_export_by_name_reads_only_a_view_the_caller_can_see(service):
    with pytest.raises(HTTPException) as missing:
        await service.export_ossie_by_name("tpcds.public.nothing", _user())
    assert missing.value.status_code == 404
    with pytest.raises(HTTPException) as malformed:
        await service.export_ossie_by_name("tpcds.nothing", _user())
    assert malformed.value.status_code == 422
    service.existing["row"] = {"id": "view-9"}
    service.export_ossie = AsyncMock(return_value={"yaml": "y"})  # type: ignore[method-assign]
    assert await service.export_ossie_by_name("TPCDS.public.v", _user()) == {"yaml": "y"}
    service.export_ossie.assert_awaited_once_with("view-9", _user())


def test_the_analysis_carries_the_procedure_detail():
    detail = _detail({"procedure": {
        "name": "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML",
        "arguments": ["a.b", "y", True],
    }})
    assert detail == {"procedure": ProcedureCall(
        "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML", ("a.b", "y", True))}
    from app.sql_frontend.engine.analysis import AnalysisFormatError

    with pytest.raises(AnalysisFormatError):
        _detail({"procedure": {"name": "x", "arguments": [1]}})


def test_a_sql_caller_sees_the_warnings_after_the_status():
    result = {"status": "Semantic view a.b.c was successfully created from Ossie YAML.",
              "warnings": [{"path": "semantic_model[0].custom_extensions[0]",
                            "message": "The SNOWFLAKE extension is kept but not used"}]}
    assert ossie_procedures._status(result) == (
        "Semantic view a.b.c was successfully created from Ossie YAML. Warnings: "
        "semantic_model[0].custom_extensions[0]: The SNOWFLAKE extension is kept but not used")
    assert ossie_procedures._status({"status": "Done.", "warnings": []}) == "Done."
    many = {"errors": [{"path": f"p{i}", "message": "m"} for i in range(23)]}
    refused = str(ossie_procedures._refusal(many))
    assert refused.startswith("p0: m; p1: m") and refused.endswith("p19: m; and 3 more")


@pytest.mark.parametrize(("source", "database"), [
    ("tpcds.public.store_sales", "tpcds"),  # an Ossie source: database.schema.table
    ("sales_db.orders", "sales_db"),
])
async def test_the_source_check_plans_the_read_in_the_sources_database(
    monkeypatch, source, database,
):
    from types import SimpleNamespace

    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(access_control_service, "effective_access",
                        AsyncMock(return_value={"object_access": {"SELECT"}}))
    planned = AsyncMock(return_value=SimpleNamespace(error=None))
    monkeypatch.setattr(module.query_service, "execute", planned)
    user = {**_user(), "session_id": f"s-{source}"}
    assert await SemanticViewService._source_access({"datasets": [{"source": source}]}, user)
    assert planned.await_args.kwargs["database"] == database
    quoted = ".".join(f"`{part}`" for part in source.split("."))
    assert planned.await_args.kwargs["sql"] == f"EXPLAIN SELECT * FROM {quoted} LIMIT 1"


async def test_a_missing_schema_is_named_as_missing(monkeypatch):
    """The gateway refuses a missing schema as it refuses one without the
    privilege; the listing tells them apart."""
    from app.sql_frontend.engine import lakespace

    class Cursor:
        def __init__(self, rows):
            self.rows = rows

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

        async def execute(self, sql):
            assert sql == 'SHOW SCHEMAS IN DATABASE "tpcds"'

        async def fetchall(self):
            return self.rows

    class Session(lakespace.LakeSpaceSession):
        def __init__(self, rows):  # noqa: D107 - no gateway behind it
            self.rows = rows

        async def authorize_create_semantic_view(self, database, schema):
            raise lakespace.SemanticViewCreationRefused("denied")

        def cursor(self, *, streaming=False, dicts=False):
            return Cursor(self.rows)

    for rows, says in (([{"name": "other"}], "does not exist, or the active role cannot see it"),
                       ([{"name": "public"}], "needs CREATE SEMANTIC VIEW on the schema")):
        @asynccontextmanager
        async def connect(*args, rows=rows, **kwargs):
            yield Session(rows)

        engine = type("Engine", (), {"connect_as_caller": staticmethod(connect)})()
        monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda engine=engine: engine)
        message = await SemanticViewService._authorize_create("tpcds", "public", _user())
        assert message is not None and says in message
