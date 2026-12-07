"""The Business Ontology graph (frames 16-16f).

One read builds the canvas: domains as regions, concepts as cards and
relations as labelled lines. Everything here follows the reader rules of
``service``: a concept in a domain the caller cannot see is absent, and
unreleased work shows only to its domain's stewards.

Figures, rows and join checks are never stored. They are run live, as the
caller's active role, through the governed paths that already exist: a card's
figure through its validated Semantic View binding, a table's rows and sample
through the query service. Without a binding or a grant the answer is an
empty state with a reason, never a placeholder number.
"""

from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any, Literal

from fastapi import HTTPException

from app.modules.agents.semantic.expressions import quote_identifier, quote_source
from app.modules.ontology import access
from app.modules.ontology.contracts import (
    Concept,
    Domain,
    Proposal,
    Relation,
    Representation,
    Review,
)
from app.modules.ontology.relations import graph_issues, relation_issues
from app.modules.ontology.representations import freshness
from app.modules.ontology.service import OntologyService, Snapshot, ontology_service

Trust = Literal["certified", "draft", "drift"]
WINDOW_DAYS = 30
SAMPLE_ROWS = 3
_COLUMN_REF = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b")


def _role(user: dict) -> str:
    return str(user.get("active_role") or "")


async def _run(sql: str, user: dict, *, database: str | None = None, max_rows: int = 50) -> Any:
    """One read as the caller's active role; ``None`` when the engine refuses it."""
    from app.modules.query.service import query_service

    try:
        result = await query_service.execute(
            sql=sql,
            username=user["username"],
            encrypted_password=user["encrypted_password"],
            database=database,
            role=user.get("active_role"),
            session_id=user.get("session_id"),
            max_rows=max_rows,
        )
    except Exception:
        return None
    return None if result.error else result


class OntologyGraph:
    def __init__(self, service: OntologyService = ontology_service) -> None:
        self.service = service

    # --- the canvas ------------------------------------------------------------

    async def _views(self, user: dict) -> dict[str, Any]:
        """Published views the caller can see, by id."""
        views = {}
        for view_id in await self.service.catalog.published_ids(user):
            view = await self.service.catalog.published(view_id)
            if view is not None:
                views[view_id] = view
        return views

    @staticmethod
    def _sources(view: Any) -> list[str]:
        sources = []
        for dataset in (view.definition or {}).get("datasets") or []:
            source = str(dataset.get("source") or "") if isinstance(dataset, dict) else ""
            if source:
                sources.append(_short(source))
        return sources

    async def _approver(self, proposal_id: str) -> tuple[Review | None, str | None]:
        """The last approving review of a concept's proposal, and who proposed it."""
        proposal = await self.service.repository.latest("proposals", proposal_id, Proposal)
        if proposal is None:
            return None, None
        approvals = [review for review in proposal.reviews if review.decision == "APPROVE"]
        return (approvals[-1] if approvals else None), proposal.actor.principal

    async def graph(self, user: dict) -> dict:
        current = await self.service.snapshot("current")
        working = await self.service.snapshot("working")
        domains = working.domains or current.domains
        seen_domains = {
            key: item
            for key, item in domains.items()
            if item.status == "ACTIVE" and access.can_see(item, domains, user)
        }
        released = self.service.visible_in(current, "current", user)
        unreleased = {
            key: item
            for key, item in self.service.visible_in(working, "working", user).items()
            if item.status == "APPROVED"
            and (key not in released or released[key].revision != item.revision)
        }
        concepts: dict[str, tuple[Concept, Trust]] = {}
        for key, item in released.items():
            if item.status == "APPROVED" and item.domain_id in seen_domains:
                concepts[key] = (item, "certified")
        for key, item in unreleased.items():
            if item.domain_id in seen_domains:
                concepts[key] = (item, "draft")
        stale = {
            rep.concept_id
            for rep in current.representations
            if rep.concept_id in concepts
            and (
                rep.status == "STALE" or (await freshness(rep, self.service.catalog))[0] == "stale"
            )
        }
        views = await self._views(user)
        bound: dict[str, set[str]] = {}
        snapshot = working if unreleased else current
        for rep in snapshot.representations:
            if rep.status != "REVOKED" and rep.semantic.view_id in views:
                bound.setdefault(rep.concept_id, set()).add(rep.semantic.view_id)
        live = current.release
        linked = snapshot.relations
        approved_all = {
            key: item for key, item in snapshot.concepts.items() if item.status == "APPROVED"
        }

        def relation_issues_for(key: str) -> list[str]:
            """Meaning checks on the relations that touch one concept (frame 16e)."""
            return [
                issue
                for relation in linked
                if relation.status == "ACTIVE" and key in (relation.source_id, relation.target_id)
                for issue in relation_issues(relation, approved_all)
            ]

        cards = []
        for key, (concept, trust) in concepts.items():
            if trust == "certified" and key in stale:
                trust = "drift"
            table = _short(concept.stands_for.table) if concept.stands_for else None
            used = set(bound.get(key, set()))
            if table:
                used |= {view_id for view_id, view in views.items() if table in self._sources(view)}
            tables = sorted(
                {source for view_id in used for source in self._sources(views[view_id])}
            )
            if table:
                tables = [table, *[item for item in tables if item != table]]
            approval, owner = await self._approver(concept.proposal_id)
            certified = approval if trust != "draft" else None
            domain = seen_domains[concept.domain_id]
            cards.append(
                {
                    **self.service.concept_view(concept, domains),
                    "stands_for": concept.stands_for.model_dump() if concept.stands_for else None,
                    "headline_label": concept.headline_label,
                    "trust": trust,
                    "draft_release": (live.sequence + 1 if live else 1)
                    if trust == "draft"
                    else None,
                    "views": sorted(views[view_id].name for view_id in used),
                    "tables": tables,
                    "certified_by": certified.principal if certified else None,
                    "certified_role": certified.active_role if certified else None,
                    "certified_at": certified.at if certified else None,
                    "owner": owner,
                    "icon": concept.icon,
                    "summary": concept.summary,
                    "checks_passed": not relation_issues_for(key),
                    "steward_roles": domain.steward_roles,
                    "has_headline": key in bound,
                }
            )
        relations = self._relations(
            snapshot if unreleased else current,
            concepts,
            seen_domains,
            released_ids={item.id for item in current.relations},
        )
        return {
            "release": {"id": live.id, "sequence": live.sequence, "published_at": live.published_at}
            if live
            else None,
            "draft": {"sequence": live.sequence + 1 if live else 1} if unreleased else None,
            "domains": [
                {
                    "id": item.id,
                    "name": item.name,
                    "description": item.description,
                    "icon": item.icon,
                    "tone": item.tone,
                    "steward_roles": item.steward_roles,
                    "can_review": access.stewards(item, user),
                }
                for item in sorted(seen_domains.values(), key=lambda item: item.name.casefold())
            ],
            "concepts": cards,
            "relations": relations,
        }

    @staticmethod
    def _relations(
        snapshot: Snapshot,
        concepts: dict[str, tuple[Concept, Trust]],
        domains: dict[str, Domain],
        *,
        released_ids: set[str],
    ) -> list[dict]:
        rows = []
        for relation in snapshot.relations:
            if relation.status != "ACTIVE":
                continue
            if relation.source_id not in concepts or relation.target_id not in concepts:
                continue
            ends = [concepts[relation.source_id][0], concepts[relation.target_id][0]]
            rows.append(
                {
                    "id": relation.id,
                    "source_id": relation.source_id,
                    "target_id": relation.target_id,
                    "type": relation.type.value,
                    "verb": relation.verb,
                    "cardinality": relation.cardinality,
                    "join": relation.join.model_dump() if relation.join else None,
                    "justification": relation.justification,
                    "approved_by": sorted({domains[end.domain_id].name for end in ends}),
                    "draft": relation.id not in released_ids,
                }
            )
        return rows

    # --- one concept -----------------------------------------------------------

    async def _concept(self, concept_id: str, user: dict) -> tuple[Concept, Snapshot]:
        for scope in ("current", "working"):
            snapshot = await self.service.snapshot(scope)  # type: ignore[arg-type]
            concept = self.service.visible_in(snapshot, scope, user).get(concept_id)  # type: ignore[arg-type]
            if concept is not None:
                return concept, snapshot
        raise HTTPException(status_code=404, detail=access.NOT_FOUND)

    async def _binding(
        self, concept_id: str, snapshot: Snapshot, user: dict
    ) -> Representation | None:
        """The concept's usable binding to a view the caller can see; a headline first."""
        usable = []
        for rep in snapshot.representations:
            if rep.concept_id != concept_id or rep.status != "VALIDATED":
                continue
            if not await self.service.catalog.visible(rep.semantic.view_id, user):
                continue
            state, _view, _reason = await freshness(rep, self.service.catalog)
            if state == "current":
                usable.append(rep)
        usable.sort(key=lambda rep: rep.purpose != "headline")
        return usable[0] if usable else None

    async def headline(self, concept_id: str, user: dict, *, today: date | None = None) -> dict:
        """Frame 16: the card's figure over the last 30 days, the 30 before, and a daily line."""
        from app.modules.intelligence.semantic_views import (
            SemanticViewQuery,
            SemanticViewTime,
            semantic_view_service,
        )

        concept, snapshot = await self._concept(concept_id, user)
        label = concept.headline_label or f"Last {WINDOW_DAYS} days"
        empty: dict[str, Any] = {
            "label": label,
            "as_role": _role(user),
            "value": None,
            "previous": None,
            "series": [],
            "unit": concept.unit,
        }
        binding = await self._binding(concept_id, snapshot, user)
        if binding is None:
            return {**empty, "reason": "No figure: this concept has no metric you can query."}
        end = (today or date.today()) + timedelta(days=1)
        start = end - timedelta(days=WINDOW_DAYS)
        before = start - timedelta(days=WINDOW_DAYS)

        async def run(first: date, last: date, grain: Literal["day"] | None) -> dict | None:
            body = SemanticViewQuery(
                metrics=[binding.metric],
                limit=WINDOW_DAYS + 1,
                time=SemanticViewTime(
                    range=f"{first.isoformat()}..{(last - timedelta(days=1)).isoformat()}",
                    grain=grain,
                ),
            )
            try:
                return await semantic_view_service.query(binding.semantic.view_id, body, user)
            except HTTPException:
                return None

        now = await run(start, end, None)
        if now is None or not now.get("rows"):
            return {
                **empty,
                "reason": "No figure: you cannot query this metric as "
                f"{_role(user) or 'your role'}.",
            }
        value = _number(now["rows"][0][-1])
        prior = await run(before, start, None)
        daily = await run(start, end, "day")
        series = [_number(row[-1]) for row in (daily or {}).get("rows") or []]
        return {
            **empty,
            "value": value,
            "previous": _number(prior["rows"][0][-1]) if prior and prior.get("rows") else None,
            "series": [item for item in series if item is not None],
            "unit": binding.unit or concept.unit,
            "metric": binding.metric,
        }

    async def data(self, concept_id: str, user: dict) -> dict:
        """Frame 16d: the table that stands for a concept, read as the caller."""
        concept, _snapshot = await self._concept(concept_id, user)
        role = _role(user)
        if concept.stands_for is None:
            return {
                "table": None,
                "as_role": role,
                "reason": "No table stands for this concept yet.",
            }
        table = concept.stands_for.table
        keys = concept.stands_for.keys
        database = table.split(".")[-2]
        base = {"table": table, "keys": keys, "as_role": role}
        counted = await _run(
            f"SELECT COUNT(*) FROM {quote_source(table)}", user, database=database, max_rows=1
        )
        if counted is None:
            return {**base, "rows": None, "reason": f"{role or 'Your role'} cannot read {table}."}
        views = await self._views(user)
        metrics = []
        measure_columns: list[str] = []
        for view in views.values():
            datasets = {
                str(item.get("name")): _short(str(item.get("source") or ""))
                for item in (view.definition or {}).get("datasets") or []
                if isinstance(item, dict)
            }
            local = {name for name, source in datasets.items() if source == _short(table)}
            if not local:
                continue
            for metric in (view.definition or {}).get("metrics") or []:
                if not isinstance(metric, dict):
                    continue
                expression = str(metric.get("expression") or "")
                refs = [
                    (ds, column) for ds, column in _COLUMN_REF.findall(expression) if ds in local
                ]
                if metric.get("base_dataset") in local or refs:
                    metrics.append({"name": str(metric.get("name")), "view": view.name})
                    measure_columns += [column for _ds, column in refs if column not in keys]
        columns = [*keys, *list(dict.fromkeys(measure_columns))[:1]]
        sample = await _run(
            f"SELECT {', '.join(quote_identifier(column) for column in columns)} "
            f"FROM {quote_source(table)} ORDER BY "
            f"{', '.join(quote_identifier(key) + ' DESC' for key in keys)} LIMIT {SAMPLE_ROWS}",
            user,
            database=database,
            max_rows=SAMPLE_ROWS,
        )
        updated = await _run(
            "SELECT UPDATE_TIME FROM information_schema.tables "
            f"WHERE TABLE_SCHEMA = '{_literal(database)}' "
            f"AND TABLE_NAME = '{_literal(table.split('.')[-1])}'",
            user,
            max_rows=1,
        )
        return {
            **base,
            "rows": _number(counted.rows[0][0]) if counted.rows else None,
            "updated_at": updated.rows[0][0] if updated is not None and updated.rows else None,
            "metrics": metrics,
            "sample": {"columns": list(sample.columns), "rows": [list(row) for row in sample.rows]}
            if sample is not None
            else None,
        }

    async def check(self, relation_id: str, user: dict) -> dict:
        """Frame 16f: how many rows of the joining table find both ends, as the caller."""
        relation: Relation | None = None
        visible: dict[str, Concept] = {}
        for scope in ("current", "working"):
            snapshot = await self.service.snapshot(scope)  # type: ignore[arg-type]
            seen = self.service.visible_in(snapshot, scope, user)  # type: ignore[arg-type]
            found = next((item for item in snapshot.relations if item.id == relation_id), None)
            if found is not None and found.source_id in seen and found.target_id in seen:
                relation, visible = found, seen
                break
        if relation is None:
            raise HTTPException(status_code=404, detail=access.NOT_FOUND)
        source, target = visible[relation.source_id], visible[relation.target_id]
        role = _role(user)
        plan = _join_plan(relation, source, target)
        if plan is None:
            return {
                "match_rate": None,
                "as_role": role,
                "reason": "Name the tables and keys of both ends to check this join.",
            }
        child, child_key, parent, parent_key, through = plan
        sql = _join_sql(child, child_key, parent, parent_key, through)
        result = await _run(sql, user, database=child.split(".")[-2], max_rows=1)
        if result is None or not result.rows:
            return {
                "match_rate": None,
                "as_role": role,
                "reason": f"{role or 'Your role'} cannot read the tables of this join.",
            }
        total, matched = (_number(value) or 0 for value in result.rows[0][:2])
        return {"match_rate": (matched / total) if total else None, "rows": total, "as_role": role}

    # --- the release drawer ----------------------------------------------------

    async def draft(self, user: dict) -> dict:
        """Frame 16b: what the next release adds, as plain lines, and its checks."""
        if not access.stewards_any((await self.service.snapshot("working")).domains, user):
            raise HTTPException(status_code=404, detail=access.NOT_FOUND)
        current = await self.service.snapshot("current")
        working = await self.service.snapshot("working")
        live = current.release
        visible = self.service.visible_in(working, "working", user)
        names = {key: item.label for key, item in visible.items()}
        domains = working.domains
        changes: list[dict] = []
        for key, item in visible.items():
            before = current.concepts.get(key)
            domain = domains.get(item.domain_id)
            if before is None and item.status == "APPROVED":
                changes.append(
                    {
                        "kind": "added",
                        "text": f"Added concept {item.label} to "
                        f"{domain.name if domain else 'its domain'}",
                    }
                )
            elif before is not None and before.revision != item.revision:
                changes.append({"kind": "changed", "text": f"Revised {item.label}"})
        released = {item.id: item for item in current.relations}
        for relation in working.relations:
            if relation.status != "ACTIVE" or relation.id in released:
                continue
            if relation.source_id in names and relation.target_id in names:
                verb = relation.verb or relation.type.value.lower().replace("_", " ")
                changes.append(
                    {
                        "kind": "added",
                        "text": f"Added relation {names[relation.source_id]} "
                        f"{verb} {names[relation.target_id]}",
                    }
                )
        pinned = {item.id: item for item in current.representations}
        for rep in working.representations:
            before_rep = pinned.get(rep.id)
            if (
                before_rep is not None
                and before_rep.revision != rep.revision
                and rep.concept_id in names
            ):
                changes.append(
                    {
                        "kind": "changed",
                        "text": f"Rebound {names[rep.concept_id]} after its view changed",
                    }
                )
        approved = {
            key: item for key, item in working.concepts.items() if item.status == "APPROVED"
        }
        issues = graph_issues(
            approved, [item for item in working.relations if item.status == "ACTIVE"]
        )
        unbound = [
            item.label
            for item in approved.values()
            if item.kind.value in {"METRIC", "MEASURE"}
            and not any(
                rep.concept_id == item.id and rep.status == "VALIDATED"
                for rep in working.representations
            )
        ]
        return {
            "sequence": live.sequence + 1 if live else 1,
            "changes": changes,
            "checks": {
                "passed": not issues and not unbound,
                "issues": issues[:20],
                "unbound": unbound[:20],
            },
            "can_publish": access.is_admin(user),
        }


def _short(source: str) -> str:
    """``default_catalog.db.table`` and ``db.table`` name the same table."""
    parts = source.split(".")
    return ".".join(parts[-2:]) if len(parts) >= 2 else source


def _literal(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", value):
        raise HTTPException(status_code=422, detail="Invalid table name")
    return value


def _number(value: Any) -> float | None:
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


def _join_plan(relation: Relation, source: Concept, target: Concept):
    """(child table, its keys, parent table, parent keys, join table) or ``None``."""
    if source.stands_for is None or target.stands_for is None:
        return None
    if relation.join is not None:
        # The joining table holds one key of each end, in the order source, target.
        if len(relation.join.keys) < 2:
            return None
        return (
            relation.join.table,
            relation.join.keys,
            source.stands_for.table,
            source.stands_for.keys,
            target.stands_for,
        )
    one, many = (
        (source, target) if relation.cardinality in (None, "1-n", "1-1") else (target, source)
    )
    assert one.stands_for is not None and many.stands_for is not None
    return (
        many.stands_for.table,
        one.stands_for.keys,
        one.stands_for.table,
        one.stands_for.keys,
        None,
    )


def _join_sql(
    child: str, child_keys: list[str], parent: str, parent_keys: list[str], through
) -> str:
    if through is not None:
        first, second = (quote_identifier(key) for key in child_keys[:2])
        source_key = quote_identifier(parent_keys[0])
        target_key = quote_identifier(through.keys[0])
        return (
            f"SELECT COUNT(*), COUNT(CASE WHEN s.{source_key} IS NOT NULL "
            f"AND t.{target_key} IS NOT NULL THEN 1 END) "
            f"FROM {quote_source(child)} j "
            f"LEFT JOIN {quote_source(parent)} s ON j.{first} = s.{source_key} "
            f"LEFT JOIN {quote_source(through.table)} t ON j.{second} = t.{target_key}"
        )
    on = " AND ".join(
        f"c.{quote_identifier(key)} = p.{quote_identifier(key)}" for key in child_keys
    )
    return (
        f"SELECT COUNT(*), COUNT(p.{quote_identifier(parent_keys[0])}) "
        f"FROM {quote_source(child)} c LEFT JOIN {quote_source(parent)} p ON {on}"
    )


ontology_graph = OntologyGraph()
