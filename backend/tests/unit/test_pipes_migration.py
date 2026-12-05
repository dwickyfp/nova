"""Moving app pipes to gateway pipes at the W5 cutover (W5 R8, Migrated pipes)."""

from __future__ import annotations

import json
import stat
from pathlib import Path
from typing import Any

import pytest

from app.modules.pipes import migration as m
from app.modules.pipes.gateway import GatewayPipeError

STAGES = {"sales.raw.landing": {"stage": "sales.public.landing"}}


def _pipe(**changes: Any) -> dict[str, Any]:
    pipe: dict[str, Any] = {
        "id": "7d9c2f8e-0000-4000-8000-000000000001",
        "database_name": "sales",
        "name": "orders_pipe",
        "target_table": "sales.orders",
        "definition": "INSERT INTO sales.orders SELECT * FROM @landing/orders/*.parquet",
        "source": {
            "form": "stage", "stage_name": "landing", "format": "parquet", "options": [],
            "stage_label": "@sales.raw.landing", "segments": ["orders", "*.parquet"],
        },
        "state": "RUNNING",
        "owner_role": "SALES_ETL",
        "created_by": "alice",
        "task_id": "task-1",
        "finished_files": [
            {"file_name": "orders/a.parquet", "file_version": "e1", "file_size": 10},
            {"file_name": "orders/b.parquet", "file_version": "e2", "file_size": 20},
        ],
    }
    for key, value in changes.items():
        if key == "source":
            pipe["source"] = {**pipe["source"], **value}
        else:
            pipe[key] = value
    return pipe


# ── translation ──────────────────────────────────────────────────────


def test_a_stage_pipe_becomes_a_suspended_copy_into_owned_by_its_role() -> None:
    t = m.translate(_pipe(), STAGES)
    assert t.ready
    assert t.create_sql == (
        "CREATE PIPE sales.public.orders_pipe AUTO_INGEST = FALSE AS "
        "COPY INTO sales.public.orders FROM @sales.public.landing/orders "
        "PATTERN = 'orders/[^/]*\\.parquet' FORMAT = (TYPE = PARQUET) ON_ERROR = SKIP_FILE"
    )
    assert t.owner_role == "sales_etl"
    assert m.ownership_sql(t) == [
        "GRANT OWNERSHIP ON PIPE sales.public.orders_pipe TO ROLE sales_etl",
        'ALTER PIPE sales.public.orders_pipe SET RUN_AS_USER = "alice"',
    ]


def test_columns_are_kept_and_odd_names_quoted() -> None:
    t = m.translate(_pipe(
        name="Orders-Pipe",
        definition="INSERT INTO sales.orders (`id`, amount) SELECT * FROM @landing/x.json",
        source={"format": "json", "segments": ["x.json"]},
    ), STAGES)
    assert t.create_sql == (
        'CREATE PIPE sales.public."Orders-Pipe" AUTO_INGEST = FALSE AS '
        "COPY INTO sales.public.orders (id, amount) FROM @sales.public.landing "
        "PATTERN = 'x\\.json' FORMAT = (TYPE = JSON) ON_ERROR = SKIP_FILE"
    )


def test_files_csv_options_map_to_the_format() -> None:
    t = m.translate(_pipe(
        definition="INSERT INTO sales.orders SELECT * FROM FILES('path'='@landing/d/*.csv', "
                   "'format'='csv', 'csv.column_separator'=';', 'csv.skip_header'='1')",
        source={"form": "files", "format": "csv", "segments": ["d", "*.csv"],
                "options": [["csv.column_separator", ";"], ["csv.skip_header", "1"]]},
    ), STAGES)
    assert t.ready
    assert t.body.endswith(
        "FORMAT = (TYPE = CSV DELIMITER = ';' HEADER = TRUE) ON_ERROR = SKIP_FILE")


def test_the_stages_file_format_replaces_a_detected_csv_layout() -> None:
    stages = {"sales.raw.landing": {"stage": "sales.public.landing",
                                    "format": "(TYPE = CSV HEADER = TRUE)"}}
    t = m.translate(_pipe(source={"format": "csv", "segments": ["*.csv"]},
                          definition="INSERT INTO sales.orders SELECT * FROM @landing"), stages)
    assert t.ready and t.body.endswith("FORMAT = (TYPE = CSV HEADER = TRUE) ON_ERROR = SKIP_FILE")


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"definition": "INSERT INTO sales.orders SELECT a + 1 FROM @landing/x"},
         "transformation"),
        ({"definition": "INSERT INTO sales.orders SELECT * FROM @landing/x WHERE a > 1"},
         "transformation"),
        ({"definition": "INSERT INTO sales.orders SELECT * FROM FILES('path'='@l') "
                        "JOIN t ON true"}, "transformation"),
        ({"source": {"segments": ["orders", "[ab].parquet"]}}, "glob"),
        ({"source": {"format": "orc"}}, "format"),
        ({"source": {"format": "csv"}}, "csv_layout"),
        ({"source": {"form": "files", "format": "csv",
                     "options": [["csv.trim_space", "true"]]}}, "format_option"),
        ({"source": {"options": [["compression", "gzip"]]}}, "format_option"),
    ],
)
def test_what_a_copy_into_cannot_express_is_only_reported(changes, code) -> None:
    t = m.translate(_pipe(**changes), STAGES)
    assert not t.ready
    assert [f.code for f in t.findings] == [code]


def test_a_pipe_on_an_unmapped_app_stage_waits_for_its_external_stage() -> None:
    t = m.translate(_pipe(), {})
    assert [f.code for f in t.findings] == ["waiting_for_external_stage"]
    rows = m.plan_rows([_pipe()], {})
    assert rows[0]["status"] == "waiting"
    result, ok = m.report("plan", rows)
    assert not ok and result["result"] == "NOT_COMPLETE" and result["counts"] == {"waiting": 1}


def test_glob_patterns_escape_regex_characters() -> None:
    assert m.pattern_regex(["a.b+c", "f?le*.csv"]) == "a\\.b\\+c/f[^/]le[^/]*\\.csv"
    assert m.pattern_regex(["{a,b}"]) is None


# ── inputs ───────────────────────────────────────────────────────────


def test_inputs_are_refused_when_malformed(tmp_path: Path) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text('{"x": ')
    with pytest.raises(m.MigrationRefused, match="cannot be read at line 1"):
        m.read_stages(bad)
    bad.write_text(json.dumps({"a.b.c": {"stage": "one.two"}}))
    with pytest.raises(m.MigrationRefused, match="database.schema.stage"):
        m.read_stages(bad)
    bad.write_text(json.dumps({"format": "other", "pipes": []}))
    with pytest.raises(m.MigrationRefused, match="is not"):
        m.read_export(bad)
    bad.write_text(json.dumps({"sales.p": {"skip": ["x"], "force": ["x"]}}))
    with pytest.raises(m.MigrationRefused, match="both skips and forces"):
        m.read_decisions(bad)


def test_a_stage_entry_may_be_just_its_name(tmp_path: Path) -> None:
    path = tmp_path / "stages.json"
    path.write_text(json.dumps({"@sales.raw.landing": "sales.public.landing"}))
    assert m.read_stages(path) == {"sales.raw.landing": {"stage": "sales.public.landing"}}


# ── files ────────────────────────────────────────────────────────────


def test_unchanged_files_get_keys_on_the_stage_object() -> None:
    listed = {"orders/a.parquet": (10, '"e1"'), "orders/b.parquet": (20, "e2")}
    check = m.check_files(_pipe(), listed, "stage-id", None)
    assert check.decided
    assert check.keyed == [
        {"stage": "stage-id", "path": "orders/a.parquet", "size": 10, "etag": '"e1"'},
        {"stage": "stage-id", "path": "orders/b.parquet", "size": 20, "etag": "e2"},
    ]


def test_a_changed_or_missing_file_gets_no_key_until_decided() -> None:
    listed = {"orders/a.parquet": (10, "other")}  # a: new ETag; b: gone
    check = m.check_files(_pipe(), listed, "s", None)
    assert check.keyed == []
    assert check.needs_decision == [
        {"file": "orders/a.parquet", "reason": "changed"},
        {"file": "orders/b.parquet", "reason": "gone"},
    ]
    size_changed = m.check_files(_pipe(), {"orders/a.parquet": (11, "e1"),
                                           "orders/b.parquet": (20, "e2")}, "s", None)
    assert size_changed.needs_decision == [{"file": "orders/a.parquet", "reason": "changed"}]


def test_skip_keys_the_current_version_and_force_leaves_it_to_load() -> None:
    listed = {"orders/a.parquet": (12, "new-a"), "orders/b.parquet": (21, "new-b")}
    decisions = {"skip": {"orders/a.parquet"}, "force": {"orders/b.parquet"}}
    check = m.check_files(_pipe(), listed, "s", decisions)
    assert check.decided
    assert check.keyed == [{"stage": "s", "path": "orders/a.parquet", "size": 12,
                            "etag": "new-a"}]
    assert check.skipped == ["orders/a.parquet"] and check.forced == ["orders/b.parquet"]


def test_a_decision_on_a_file_never_loaded_is_refused() -> None:
    with pytest.raises(m.MigrationRefused, match="never loaded: other.csv"):
        m.check_files(_pipe(), {}, "s", {"skip": {"other.csv"}, "force": set()})


def test_the_size_fallback_version_compares_like_an_etag() -> None:
    pipe = _pipe(finished_files=[{"file_name": "orders/a.parquet",
                                  "file_version": "size-10", "file_size": 10}])
    check = m.check_files(pipe, {"orders/a.parquet": (10, "abc")}, "s", None)
    assert check.needs_decision == [{"file": "orders/a.parquet", "reason": "changed"}]


def test_keys_merge_into_the_targets_file_once_each() -> None:
    targets = {"tables": [{"source": "sales.orders", "target": "x"}]}
    key = {"stage": "s", "path": "p", "size": 1, "etag": "e"}
    m.merge_targets(targets, {"sales.orders": [key, dict(key)]})
    assert targets["tables"][0]["loaded_files"] == [key]
    with pytest.raises(m.MigrationRefused, match="sales.other"):
        m.merge_targets(targets, {"sales.other": [key]})


# ── the gateway ──────────────────────────────────────────────────────


class FakeGateway:
    """A gateway with stages and pipes; records the statements it runs."""

    def __init__(self, listed: dict[str, tuple[int, str]] | None = None) -> None:
        self.statements: list[str] = []
        self.pipes: dict[str, dict[str, Any]] = {}
        self.listed = listed if listed is not None else {
            "orders/a.parquet": (10, "e1"), "orders/b.parquet": (20, "e2"),
        }
        self.ignore_ownership = False
        self.unowned = 0  # GRANT OWNERSHIP refusals before the reconciler records the pipe

    async def __call__(self, sql: str) -> list[dict[str, Any]]:
        self.statements.append(sql)
        if sql.startswith("SHOW PIPES"):
            name = sql.split("'")[1]
            return [p for p in self.pipes.values() if p["name"] == name]
        if sql.startswith("CREATE PIPE"):
            name = sql.split()[2].split(".")[-1]
            body = sql.split(" AS ", 1)[1]
            self.pipes[name] = {"name": name, "definition": body, "owner_role": "accountadmin",
                                "run_as_user": "admin", "state": "SUSPENDED"}
        elif sql.startswith("GRANT OWNERSHIP") and self.unowned:
            self.unowned -= 1
            raise GatewayPipeError("the object has no owner in the policy store yet")
        elif sql.startswith("GRANT OWNERSHIP") and not self.ignore_ownership:
            self.pipes[sql.split()[4].split(".")[-1]]["owner_role"] = sql.split()[-1]
        elif "SET RUN_AS_USER" in sql and not self.ignore_ownership:
            self.pipes[sql.split()[2].split(".")[-1]]["run_as_user"] = sql.split('"')[1]
        elif sql.endswith(" RESUME"):
            self.pipes[sql.split()[2].split(".")[-1]]["state"] = "STARTED"
        elif sql.startswith("DESCRIBE STAGE"):
            return [{"property": "type", "value": "EXTERNAL"},
                    {"property": "object_id", "value": "stage-oid"}]
        elif sql.startswith("LIST @"):
            return [{"name": k, "size": v[0], "etag": v[1]} for k, v in self.listed.items()]
        return []


class Suspended(list):
    async def __call__(self, pipe: dict[str, Any]) -> None:
        self.append(pipe["name"])


async def test_apply_creates_transfers_verifies_then_suspends_the_app_pipe() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    rows = await m.apply_step([_pipe()], STAGES, gateway, suspended)
    assert rows[0]["status"] == "verified"
    assert rows[0]["owner_role"] == "sales_etl" and rows[0]["run_as_user"] == "alice"
    assert [s.split()[0] for s in gateway.statements] == [
        "SHOW", "CREATE", "GRANT", "ALTER", "SHOW",
    ]
    assert suspended == ["orders_pipe"]
    assert gateway.pipes["orders_pipe"]["state"] == "SUSPENDED"


async def test_apply_again_creates_nothing_new() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    await m.apply_step([_pipe()], STAGES, gateway, suspended)
    gateway.statements.clear()
    rows = await m.apply_step([_pipe()], STAGES, gateway, suspended)
    assert rows[0]["status"] == "verified" and rows[0]["already_created"] is True
    assert not any(s.startswith("CREATE") for s in gateway.statements)


async def test_a_refused_transfer_fails_that_pipe_and_a_rerun_finishes_it() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    gateway.unowned = 1
    rows = await m.apply_step([_pipe(), _pipe(name="other")], STAGES, gateway, suspended)
    assert [r["status"] for r in rows] == ["failed", "verified"]
    assert rows[0]["error"] == "the object has no owner in the policy store yet"
    assert suspended == ["other"]
    gateway.statements.clear()
    rows = await m.apply_step([_pipe(), _pipe(name="other")], STAGES, gateway, suspended)
    assert [r["status"] for r in rows] == ["verified", "verified"]
    assert suspended == ["other", "orders_pipe", "other"]
    # The pipe already given to its owner is not given again.
    assert sum(s.startswith("GRANT") for s in gateway.statements) == 1
    assert not any(s.startswith("CREATE") for s in gateway.statements)


async def test_a_pipe_with_another_definition_is_left_alone() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    gateway.pipes["orders_pipe"] = {"name": "orders_pipe", "definition": "COPY INTO x FROM @y",
                                    "owner_role": "r", "run_as_user": "u", "state": "STARTED"}
    rows = await m.apply_step([_pipe()], STAGES, gateway, suspended)
    assert rows[0]["status"] == "exists_differs"
    assert suspended == [] and len(gateway.statements) == 1


async def test_the_app_pipe_keeps_running_when_ownership_is_not_verified() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    gateway.ignore_ownership = True
    rows = await m.apply_step([_pipe()], STAGES, gateway, suspended)
    assert rows[0]["status"] == "not_verified" and suspended == []


async def test_apply_runs_nothing_for_untranslatable_or_waiting_pipes() -> None:
    gateway, suspended = FakeGateway(), Suspended()
    rows = await m.apply_step(
        [_pipe(source={"format": "orc"}), _pipe(name="other")], {**STAGES}, gateway, suspended,
    ) + await m.apply_step([_pipe()], {}, gateway, suspended)
    assert [r["status"] for r in rows] == ["untranslatable", "verified", "waiting"]
    assert suspended == ["other"]


async def test_files_step_reports_decisions_and_keys_by_target() -> None:
    gateway = FakeGateway({"orders/a.parquet": (10, "e1"), "orders/b.parquet": (20, "zz")})
    rows, keyed = await m.files_step([_pipe(), _pipe(name="w")], STAGES, {}, gateway)
    assert rows[0]["status"] == "needs_decision" and rows[0]["keyed"] == 1
    assert keyed["sales.orders"][0]["stage"] == "stage-oid"
    assert "LIST @sales.public.landing/orders" in gateway.statements
    rows, _ = await m.files_step([_pipe()], {}, {}, gateway)
    assert rows[0]["status"] == "waiting"


async def test_resume_needs_every_file_decided_and_the_table_verified() -> None:
    gateway, suspended = FakeGateway({"orders/a.parquet": (10, "e1")}), Suspended()
    held = await m.resume_step([_pipe()], STAGES, {}, {"sales.orders"}, gateway)
    assert held[0]["status"] == "held"
    assert "apply" in held[0]["reasons"][0]
    await m.apply_step([_pipe()], STAGES, gateway, suspended)
    held = await m.resume_step([_pipe()], STAGES, {}, set(), gateway)
    assert held[0]["reasons"] == [
        "1 loaded files need a decision",
        "its target table is not verified with its loaded files (lakespace-migrate verify)",
    ]
    assert gateway.pipes["orders_pipe"]["state"] == "SUSPENDED"
    decided = {"sales.orders_pipe": {"skip": set(), "force": {"orders/b.parquet"}}}
    resumed = await m.resume_step([_pipe()], STAGES, decided, {"sales.orders"}, gateway)
    assert resumed[0]["status"] == "resumed"
    assert gateway.pipes["orders_pipe"]["state"] == "STARTED"
    assert gateway.statements[-1] == "ALTER PIPE sales.public.orders_pipe RESUME"


def test_only_a_lakespace_migrate_verify_report_counts(tmp_path: Path) -> None:
    path = tmp_path / "verify.json"
    path.write_text(json.dumps({"kind": "verify", "tables": [
        {"source": "sales.orders", "status": "verified"},
        {"source": "sales.items", "status": "loaded_files_missing"},
    ]}))
    assert m.verified_tables(path) == {"sales.orders"}
    path.write_text(json.dumps({"kind": "load", "tables": []}))
    with pytest.raises(m.MigrationRefused):
        m.verified_tables(path)


# ── command line ─────────────────────────────────────────────────────


def test_plan_prints_the_report_and_exits_2_when_a_pipe_is_held(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    export = tmp_path / "pipes.json"
    export.write_text(json.dumps({"format": m.EXPORT_FORMAT,
                                  "pipes": [_pipe(), _pipe(name="x", source={"format": "orc"})]}))
    stages = tmp_path / "stages.json"
    stages.write_text(json.dumps(STAGES))
    code = m.main(["plan", "--export", str(export), "--stages", str(stages)])
    report = json.loads(capsys.readouterr().out)
    assert code == 2 and report["counts"] == {"translated": 1, "untranslatable": 1}


def test_a_refusal_exits_1_without_a_report(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    missing = tmp_path / "none.json"
    assert m.main(["plan", "--export", str(missing), "--stages", str(missing)]) == 1
    captured = capsys.readouterr()
    assert captured.out == "" and "cannot be read" in captured.err


async def test_files_writes_the_targets_owner_only(tmp_path: Path, monkeypatch) -> None:
    export = tmp_path / "pipes.json"
    export.write_text(json.dumps({"format": m.EXPORT_FORMAT, "pipes": [_pipe()]}))
    stages = tmp_path / "stages.json"
    stages.write_text(json.dumps(STAGES))
    targets = tmp_path / "targets.json"
    targets.write_text(json.dumps({"tables": [{"source": "sales.orders"}]}))
    out = tmp_path / "targets-keyed.json"
    monkeypatch.setattr(m, "_gateway", lambda actor: FakeGateway())
    result, ok = await m._main(["files", "--export", str(export), "--stages", str(stages),
                                "--actor", "admin", "--targets", str(targets),
                                "--out", str(out)])
    assert ok and result["result"] == "CHECKED"
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    assert len(json.loads(out.read_text())["tables"][0]["loaded_files"]) == 2


# ── the metadata store ───────────────────────────────────────────────


class FakePipes:
    rows: dict[str, dict[str, Any]] = {}
    updates: list[tuple[str, dict[str, Any], int]] = []

    def __init__(self, connection: Any, actor: Any) -> None:
        assert actor.active_role == "ACCOUNTADMIN"

    async def list_pipes(self) -> list[dict[str, Any]]:
        return list(self.rows.values())

    async def files_in(self, pipe_id: str, state: str) -> list[dict[str, Any]]:
        assert state == "FINISHED"
        return [{"file_name": "orders/a.parquet", "file_version": "e1", "file_size": 10}]

    async def get_pipe_by_id(self, pipe_id: str) -> dict[str, Any] | None:
        return self.rows.get(pipe_id)

    async def update_pipe(self, pipe_id: str, changes: dict[str, Any], *,
                          expected_revision: int) -> dict[str, Any]:
        self.updates.append((pipe_id, changes, expected_revision))
        return {**self.rows[pipe_id], **changes}


class FakeTasks:
    lifecycles: list[tuple[str, str]] = []

    def __init__(self, connection: Any, actor: Any) -> None:
        pass

    async def set_lifecycle(self, task_id: str, state: str) -> None:
        self.lifecycles.append((task_id, state))


@pytest.fixture
def metadata(monkeypatch):
    from app.modules.pipes import control, repository
    from app.modules.task_orchestration import metadata_repository

    async def scope(actor, body):
        return await body(object())

    row = {"id": "p1", "database_name": "sales", "name": "orders_pipe",
           "target_table": "sales.orders", "definition": "INSERT ...",
           "source": json.dumps({"stage_label": "@sales.raw.landing"}), "state": "RUNNING",
           "owner_role": "SALES_ETL", "created_by": "alice", "task_id": "t1", "revision": 4}
    FakePipes.rows, FakePipes.updates, FakeTasks.lifecycles = {"p1": row}, [], []
    audits: list[tuple[str, str]] = []

    async def audit(caller, action, pipe_row, status):
        audits.append((caller.username, action))

    monkeypatch.setattr(m, "_metadata", scope)
    monkeypatch.setattr(repository, "PipeRepository", FakePipes)
    monkeypatch.setattr(metadata_repository, "TaskMetadataRepository", FakeTasks)
    monkeypatch.setattr(control.PipeControl, "_audit", staticmethod(audit))
    return audits


async def test_export_reads_each_pipe_and_its_finished_files(metadata) -> None:
    data = await m.export_pipes(m._actor("cutover"))
    assert data["format"] == m.EXPORT_FORMAT
    [pipe] = data["pipes"]
    assert pipe["source"] == {"stage_label": "@sales.raw.landing"}
    assert pipe["finished_files"] == [
        {"file_name": "orders/a.parquet", "file_version": "e1", "file_size": 10},
    ]
    assert "revision" not in pipe


async def test_the_app_pipe_is_suspended_at_its_revision_with_its_task(metadata) -> None:
    await m._suspender(m._actor("cutover"))({"id": "p1"})
    assert FakePipes.updates == [("p1", {"state": "SUSPENDED"}, 4)]
    assert FakeTasks.lifecycles == [("t1", "SUSPENDED")]
    assert metadata == [("cutover", "ALTER_PIPE_SUSPEND")]
    FakePipes.rows["p1"]["state"] = "SUSPENDED"
    await m._suspender(m._actor("cutover"))({"id": "p1"})
    assert len(FakePipes.updates) == 1 and len(FakeTasks.lifecycles) == 2


async def test_the_commands_run_end_to_end(tmp_path: Path, monkeypatch, metadata) -> None:
    out = tmp_path / "pipes.json"
    result, ok = await m._main(["export", "--actor", "cutover", "--out", str(out)])
    assert ok and result["pipes"] == 1 and stat.S_IMODE(out.stat().st_mode) == 0o600
    export = tmp_path / "export.json"
    export.write_text(json.dumps({"format": m.EXPORT_FORMAT, "pipes": [_pipe()]}))
    stages = tmp_path / "stages.json"
    stages.write_text(json.dumps(STAGES))
    decisions = tmp_path / "decisions.json"
    decisions.write_text(json.dumps({"sales.orders_pipe": {"force": ["orders/b.parquet"]}}))
    verified = tmp_path / "verify.json"
    verified.write_text(json.dumps({"kind": "verify", "tables": [
        {"source": "sales.orders", "status": "verified"}]}))
    gateway, suspended = FakeGateway({"orders/a.parquet": (10, "e1")}), Suspended()
    monkeypatch.setattr(m, "_gateway", lambda actor: gateway)
    monkeypatch.setattr(m, "_suspender", lambda actor: suspended)
    common = ["--export", str(export), "--stages", str(stages), "--actor", "cutover"]
    result, ok = await m._main(["apply", *common])
    assert ok and result["result"] == "APPLIED" and suspended == ["orders_pipe"]
    result, ok = await m._main(["resume", *common, "--verified", str(verified)])
    assert not ok and result["pipes"][0]["status"] == "held"
    result, ok = await m._main(["resume", *common, "--verified", str(verified),
                                "--decisions", str(decisions)])
    assert ok and result["result"] == "RESUMED"
