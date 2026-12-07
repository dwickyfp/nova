"""Structural replay lowering and bounded optimization templates."""

from __future__ import annotations

from dataclasses import dataclass

from app.common.identifiers import check_identifier
from app.sql_frontend.antlr_utils import walk_nodes
from app.sql_frontend.fingerprint import fingerprint
from app.sql_frontend.parser import parse_statement


def quote_path(path: str) -> str:
    parts = path.split(".")
    if len(parts) not in {1, 2, 3}:
        raise ValueError("Expected a qualified table identifier")
    names = []
    for part in parts:
        part = part.strip()
        if len(part) >= 2 and part[0] == part[-1] and part[0] in {'"', "`"}:
            part = part[1:-1]
        names.append(check_identifier(part, field="table"))
    return ".".join(f"`{name}`" for name in names)



def map_snapshot(
    sql: str, mapping: dict[str, str], source_database: str, sandbox_database: str
) -> str:
    shape = fingerprint(sql)
    if not shape.replay_eligible:
        raise ValueError(shape.reason)
    parsed = parse_statement(sql)
    changes = []
    qualifiers: dict[tuple[str, ...], set[str]] = {}
    aliases = set()
    nodes = list(walk_nodes(parsed.statement_context))
    for node in nodes:
        kind = type(node).__name__
        if kind == "CommonTableExpressionContext":
            raise ValueError("CTE snapshot mapping is not yet certified")
        if kind != "TableAtomContext":
            continue
        name = node.qualifiedName()
        parts = [
            parsed.normalized_sql[i.start.start : i.stop.stop + 1].strip("`")
            for i in name.identifier()
        ]
        full = ".".join(parts) if len(parts) > 1 else f"{source_database}.{parts[0]}"
        target = mapping.get(full) or mapping.get(".".join(parts))
        if target is None and (
            len(parts) == 2
            and parts[0] == source_database
            or len(parts) == 3
            and parts[:2] == ["default_catalog", source_database]
        ):
            target = mapping.get(parts[-1]) or mapping.get(f"{source_database}.{parts[-1]}")
        if target is None:
            raise ValueError("table_not_enrolled")
        quoted = quote_path(target)
        if not quoted.startswith(
            f"`{check_identifier(sandbox_database, field='sandbox database')}`."
        ):
            raise ValueError("snapshot_mapping_outside_sandbox")
        changes.append((name.start.start, name.stop.stop + 1, quoted))
        if node.alias is not None:
            aliases.add(node.alias.getText().strip("`"))
        else:
            database = parts[-2] if len(parts) > 1 else source_database
            catalog = parts[0] if len(parts) == 3 else "default_catalog"
            for qualifier in (
                (parts[-1],),
                (database, parts[-1]),
                (catalog, database, parts[-1]),
            ):
                qualifiers.setdefault(qualifier, set()).add(quoted)
    for node in nodes:
        if type(node).__name__ != "DereferenceContext":
            continue
        if type(node.parentCtx).__name__ == "DereferenceContext":
            continue
        fields, current = [], node
        while type(current).__name__ == "DereferenceContext":
            field = current.fieldName
            token = field.getText() if field else current.DOT_IDENTIFIER().getText()[1:]
            fields.append(check_identifier(token.strip("`"), field="column"))
            current = current.base
        if type(current).__name__ != "ColumnRefContext":
            continue
        base = current.columnReference().identifier().getText().strip("`")
        qualified_parts = (base, *reversed(fields))
        if qualified_parts[0] in aliases:
            continue
        targets = qualifiers.get(qualified_parts[:-1])
        if targets:
            if (
                len(targets) != 1
                or sum(type(n).__name__ == "QuerySpecificationContext" for n in nodes) != 1
            ):
                raise ValueError("qualified_snapshot_column_scope_ambiguous")
            changes.append(
                (
                    node.start.start,
                    node.stop.stop + 1,
                    next(iter(targets)) + f".`{qualified_parts[-1]}`",
                )
            )
    for start, end, replacement in sorted(changes, reverse=True):
        sql = sql[:start] + replacement + sql[end:]
    if not changes:
        raise ValueError("no_enrolled_relation")
    return sql


@dataclass(frozen=True)
class MVShape:
    eligible: bool
    reason: str | None
    grouping: tuple[str, ...] = ()
    aggregates: tuple[str, ...] = ()


def deterministic_order(sql: str, columns: list[str], rows: list[list]) -> bool:
    """Certify observed ordering keys; ambiguous ties cannot prove ordered equivalence."""
    import json

    parsed = parse_statement(sql)
    sorts = parsed.statement_context.queryRelation().queryNoWith().sortItem()
    if not sorts:
        return False
    keys = []
    for item in sorts:
        expr = item.expression()
        tokens = [
            t
            for t in parsed.visible_tokens
            if expr.start.tokenIndex <= t.tokenIndex <= expr.stop.tokenIndex
        ]
        if len(tokens) == 1 and tokens[0].text.isdecimal():
            index = int(tokens[0].text) - 1
            if index < 0 or index >= len(columns):
                raise ValueError("ordering_position_unavailable")
            keys.append(index)
        else:
            text = parsed.normalized_sql[expr.start.start : expr.stop.stop + 1]
            matches = [
                i for i, name in enumerate(columns) if name == text or name == text.strip("`")
            ]
            if len(matches) != 1:
                raise ValueError("ordering_expression_unproven")
            keys.append(matches[0])
    seen: dict[str, str] = {}
    for row in rows:
        key = json.dumps([row[i] for i in keys], default=str)
        whole = json.dumps(row, default=str)
        if key in seen and seen[key] != whole:
            raise ValueError("ordering_ties_are_not_deterministic")
        seen[key] = whole
    return True


def clone_materialized_view(
    definition: str,
    name: str,
    mapping: dict[str, str],
    source_database: str,
    sandbox_database: str,
) -> str:
    """Clone an owned V1 MV's query and refresh schedule onto enrolled relations."""
    raise ValueError("LakeSpace does not support cloning a materialized view with SHOW CREATE")
