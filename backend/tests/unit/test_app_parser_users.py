"""Every app module that can reach the StarRocks grammar is recorded (W5 R11).

R11 ends when ``app/sql_dialect`` has no caller on the LakeSpace engine. Each
module outside the parser that imports a parsing entry point is listed here
with what keeps that parse off LakeSpace, or why it stays until the grammar is
deleted at step 11. STATEMENT_ANALYSIS.md ("Local parse paths kept until step
11") records the same list by reason. A new importer fails this test until it is recorded with its
gate, and a module that stops importing the grammar is removed from the list.
"""

from __future__ import annotations

import re
from pathlib import Path

APP = Path(__file__).resolve().parents[2] / "app"

#: Modules that parse, tokenize or walk the StarRocks grammar.
_ENTRY = re.compile(
    r"^\s*(?:from|import)\s+app\.(?:sql_dialect\b|sql_frontend\.(?:parser|antlr_utils|ast"
    r"|analysis\.(?:lineage|joins|validation|analyzer)|read_only|fingerprint|autopilot"
    r"|stages|stage_parser|streams|literals|session|preparation|warmup|planning|binding"
    r"|file_reads|backup_restore|broker_load|unload|pipes)\b)",
    re.MULTILINE,
)

_STARROCKS_PATH = "the StarRocks branch only"
_HELPERS = "imports run_sql_cpu or parsing_scope only; parses nothing"

#: Module -> what keeps its parse off LakeSpace, or why it stays to step 11.
RECORDED: dict[str, str] = {
    "integrations/ranger/migration.py":
        "reads StarRocks Ranger policies for the migration; deleted with them at step 11",
    "main.py": "warm_parser runs only on StarRocks",
    "proxy/__main__.py": "warm_parser runs only on StarRocks",
    "modules/agents/resources.py":
        "the TableName model only; columns come from the engine's catalog provider",
    "modules/agents/tools/table_query.py":
        "stays to step 11: the bound-column check needs every column reference "
        "resolved to its table, which no gateway analysis reports; it fails closed "
        "and the query runs in the caller's gateway session",
    "modules/assistant/chat_grants.py":
        "scopes_as_caller asks analyze where analyzes_statements; call_scopes is "
        + _STARROCKS_PATH,
    "modules/monitoring/audit_projection.py":
        "stays to step 11: it masks stored audit text at display time, with no "
        "caller session, and no gateway records literal-free statement text; text "
        "the lexer cannot read shows Statement hidden",
    "modules/task_orchestration/router.py":
        "graph table uses from analyze on the caller's session where "
        "analyzes_statements; statement_lineage is " + _STARROCKS_PATH,
    "modules/viz/calculated.py": "the backtick quoting helper only; parses nothing",
    "modules/agents/semantic/expressions.py":
        "AnalyzeExpressions where analyzes_statements; grammar on StarRocks only",
    "modules/agents/semantic/verification.py":
        "VerifySemanticQuery on the caller's session where verifies_semantic_queries; "
        "grammar on StarRocks only",
    "modules/assistant/tools/policy.py":
        "classify_as_caller and its callers use analyze where analyzes_statements; "
        "classify_statements is " + _STARROCKS_PATH,
    "modules/assistant/tools/validate_sql.py":
        "analyze with binding on LakeSpace; check_sql is " + _STARROCKS_PATH,
    "modules/catalog/lineage.py":
        "the legacy harvester reads nothing once the drain is sealed, and native "
        "lineage refuses an unsealed drain",
    "modules/catalog/lineage_drain.py":
        "drains the legacy audit log before the switch; nothing on LakeSpace afterwards",
    "modules/llm_functions/service.py":
        "function_body_matches compares StarRocks global UDFs (R9); deleted at step 11",
    "modules/migration/service.py":
        "the StarRocks Migration Connector's FILES() allowance; lakespace-migrate "
        "moves tables to LakeSpace",
    "modules/ml_engine/service.py":
        "prepare_stream_sql only where the engine does not analyze statements",
    "modules/monitoring/ai_usage.py":
        "LakeSpace counts AI calls from the gateway's AI_FUNCTION audit events",
    "modules/ontology/evidence/discovery.py":
        "join pairs from analyze where analyzes_statements",
    "modules/pipes/definition.py": "R8: pipes run on the gateway (pipes/gateway.py)",
    "modules/pipes/sql.py": "R8: pipes run on the gateway (pipes/gateway.py)",
    "modules/pipes/storage.py": "R8: pipes run on the gateway (pipes/gateway.py)",
    "modules/pipes/views.py": "R8: pipes run on the gateway (pipes/gateway.py)",
    "modules/query/dialect/parser.py": "the worksheet's StarRocks path",
    "modules/query/dialect/translator.py":
        "broker load, unload and backup are StarRocks statements",
    "modules/query/repository.py": _HELPERS,
    "modules/query/service.py":
        "execute and execute_statements analyse on the caller's gateway session "
        "where analyzes_statements; the planner path is " + _STARROCKS_PATH,
    "modules/query/sql_pipeline.py":
        "the confirmation parse runs only with check_confirmation and no confirmation; "
        "LakeSpace callers turn the check off or confirm",
    "modules/query/worksheet_session.py":
        "held runs and remembered settings are StarRocks only; a LakeSpace script "
        "discards remembered state",
    "modules/query_autopilot/acceptance.py":
        "patched-FE acceptance, refused where native_structure()",
    "modules/query_autopilot/actions.py":
        "AnalyzeAutopilotQuery where native_structure(); local shapes on StarRocks",
    "modules/query_autopilot/engine_state.py":
        "gateway samples where analyzes_autopilot; local fingerprints on StarRocks",
    "modules/query_autopilot/evidence.py":
        "quote_path only, which splits names without the grammar",
    "modules/query_autopilot/payloads.py":
        "eligible_sample runs only without a gateway workload digest",
    "modules/query_autopilot/service.py":
        "AnalyzeAutopilotQuery where native_structure(); local shapes on StarRocks",
    "modules/query_autopilot/telemetry.py":
        "the gateway shape where analyzes_autopilot; local fingerprints on StarRocks",
    "modules/streams/sql.py":
        "reached only from the app's StarRocks executor; streams run on the gateway (R7)",
    "modules/task_orchestration/ddl.py":
        "task DDL from the gateway's task and task_alter details on LakeSpace (R7)",
    "modules/task_orchestration/lowering.py":
        "reached only from the app's StarRocks executor",
    "modules/task_orchestration/stream_when.py":
        "compile_when is called only from ddl.py's StarRocks path; LakeSpace "
        "evaluates the stored tree",
    "modules/viz/aggregate.py":
        "StarRocks quoting by default; dataset_service passes the native quoting "
        "where binds_dataset_queries",
    "modules/viz/dataset_service.py":
        "the gateway describes and binds dataset sources where binds_dataset_queries",
    "modules/viz/studio_publish.py":
        "source databases from the gateway's resolved relations where "
        "binds_dataset_queries",
    "proxy/connection.py":
        "prepared statements are checked with analyze on the held gateway session",
    "proxy/executor.py":
        "read checks use analyze on the held gateway session; also " + _HELPERS,
    "proxy/session.py":
        "the gateway names the stages for user-variable substitution",
}


def _importers() -> set[str]:
    found = set()
    for path in APP.rglob("*.py"):
        relative = path.relative_to(APP).as_posix()
        if relative.startswith(("sql_frontend/", "sql_dialect/")):
            continue
        if _ENTRY.search(path.read_text(encoding="utf-8")):
            found.add(relative)
    return found


def test_every_app_user_of_the_grammar_is_recorded() -> None:
    importers = _importers()
    unrecorded = sorted(importers - RECORDED.keys())
    assert not unrecorded, (
        "These modules reach the StarRocks grammar. On LakeSpace ask the gateway "
        "(EngineSession.analyze) instead, or record the gate that keeps the parse off "
        f"LakeSpace here and in STATEMENT_ANALYSIS.md: {unrecorded}"
    )
    gone = sorted(RECORDED.keys() - importers)
    assert not gone, f"These modules no longer import the grammar; remove them: {gone}"
