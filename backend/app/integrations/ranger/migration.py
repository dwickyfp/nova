"""Translate Ranger roles and policies into LakeSpace grants and policies (ADR-003 D1.6).

The LakeSpace policy engine replaces Ranger at the StarRocks cutover (roadmap wave
W5). This module reads what Ranger holds for LakeSpace's service and writes the
same authorization in the LakeSpace dialect (ADR-002, ``grammar/governance.md``):

* Ranger roles become ``CREATE ROLE`` and ``GRANT ROLE ... TO USER``
  statements; a member role (a role inside another role) is reported, not
  granted (``member_role``);
* access policies become ``GRANT <privileges> ON ... TO ROLE``;
* row-filter policies become one ``ROW ACCESS POLICY`` per table, a ``CASE`` on
  ``CURRENT_ROLE()``;
* data-mask policies become one ``MASKING POLICY`` per column, in the same form.

Nothing is approximated. A policy is either translated as a whole or reported
as a whole, with every reason found, so the report shows the complete gap:
the policy, the item and why. A report that is not empty needs an owner
decision before cutover. The translation is pure: it reads no engine and no
Ranger, and it writes nothing. ``app.integrations.ranger.migrate`` is the
read-only command that feeds it from Ranger.

Ranger semantics this follows:

* within a row-filter or data-mask policy, items are evaluated in order and
  the first item that names the principal's role applies; a role named again
  later is unreachable and is dropped with a note;
* a principal no item names is not filtered or masked, so the ``ELSE`` branch
  keeps every row (``TRUE``) or the value itself;
* allow items in access policies are additive, so they become separate grants;
* the patched StarRocks FE sends Ranger exactly the active role
  (``active_role`` mode), and Ranger 2.8 uses a request's roles as given, so
  a member role does not receive its parent role's policies. StarRocks
  activates only roles granted to the user directly. In LakeSpace a member role
  would inherit them, which widens its access, so member roles are reported
  for an owner decision at cutover.

Role names are folded to lowercase, the form LakeSpace stores them in (ADR-002
Q1, decided 2026-12-01): Ranger's ``ANALYST`` becomes ``analyst``, and the
app asserts the folded name. Two Ranger roles that differ only in case would
become one LakeSpace role, so ``translate`` refuses them with
``RoleNameCollision`` before writing anything.

Database, schema, table and column names are written as the gateway reads
them: a plain name is folded to lowercase (``NOVA_DEMO`` is ``nova_demo``),
and any other name is quoted as it is. Plain names that differ only in case
would name one LakeSpace object, so ``translate`` refuses them with
``ObjectNameCollision``.

Grants on ``information_schema`` are not migrated, with a note: LakeSpace serves
``information_schema`` by its own rules, showing each role what it may read.

Equivalence with Ranger is proven separately, against the governed test
corpus (ADR-003 D1.7), not by this module.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

#: The StarRocks catalog whose tables become LakeSpace managed tables. Other
#: catalogs are external sources and stay outside the engine boundary.
DEFAULT_CATALOG = "default_catalog"

#: Ranger mask types with an exact LakeSpace branch (governance.md section 4).
MASK_BRANCHES = {
    "MASK_NONE": "{arg}",
    "MASK_NULL": "NULL",
    "MASK": "MASK_SHAPE({arg})",
    "MASK_HASH": "MASK_HASH({arg})",
    "MASK_DATE_SHOW_YEAR": "MASK_YEAR({arg})",
}

#: Why a Ranger member role is reported rather than granted.
MEMBER_ROLE_DETAIL = (
    "{member} is a member role of {role}. Ranger in active_role mode does not give "
    "{member} the policies of {role}, and StarRocks does not let a user of {member} "
    "activate {role}. As a LakeSpace role grant, {member} would inherit the grants, row "
    "filters and masks of {role}, which widens its access. Not translated; the owner "
    "decides at cutover"
)

#: LakeSpace types MASK_HASH keeps; on any other type it is translated to NULL.
TEXT_TYPES = ("VARCHAR", "CHAR", "STRING", "TEXT")

#: Why MASK_HASH on a column that is not text becomes NULL.
MASK_HASH_AS_NULL_DETAIL = (
    "MASK_HASH on {column} ({nova_type}) is translated to NULL. StarRocks casts the "
    "128-digit hash text back to the column's type, which overflows to NULL, so users "
    "read NULL today; NULL also keeps the column's type, which LakeSpace's text hash would not"
)

#: Table privileges with the same meaning in both systems.
TABLE_PRIVILEGES = {"select": "SELECT", "insert": "INSERT", "update": "UPDATE", "delete": "DELETE"}
VIEW_PRIVILEGES = {"select": "SELECT"}
SCHEMA_PRIVILEGES = {"create table": "CREATE TABLE", "create view": "CREATE VIEW"}
#: LakeSpace privileges a migrated one carries with it. Ranger has no model
#: privilege, and on StarRocks anyone who could read the training data could
#: create an ML model. LakeSpace asks for ``CREATE MODEL`` on the schema, so a role
#: that may create tables there keeps training models there; a role that only
#: reads the data does not (cutover decision, 2026-12-05).
IMPLIED_PRIVILEGES = {"CREATE TABLE": ("CREATE MODEL",)}

POLICY_TYPE_ACCESS = 0
POLICY_TYPE_DATAMASK = 1
POLICY_TYPE_ROWFILTER = 2

_SIMPLE_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_PATTERN = re.compile(r"[*?]")


@dataclass(frozen=True)
class ReportEntry:
    """One reason a Ranger object was not translated."""

    kind: str  # role, access, row_filter, data_mask
    name: str
    object_id: Any
    item: str  # "policy", "item 2", "role", ...
    reason: str  # a stable code
    detail: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "name": self.name,
            "id": self.object_id,
            "item": self.item,
            "reason": self.reason,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class GrantTarget:
    """Object names remain separate until apply resolves the live engine ID."""

    kind: str
    database: str
    schema: str | None = None
    name: str | None = None
    all_in_schema: bool = False

    def sql(self) -> str:
        path = ".".join(_ident(part) for part in (self.database, self.schema, self.name)
                        if part is not None)
        if self.all_in_schema:
            return f"ALL {self.kind.upper()}S IN SCHEMA {path}"
        return f"{self.kind.upper()} {path}"


@dataclass(frozen=True)
class PlannedGrant:
    target: GrantTarget
    privileges: tuple[str, ...]
    role: str
    policy_id: int | None = None

    def sql(self) -> str:
        privileges = ", ".join(self.privileges)
        return f"GRANT {privileges} ON {self.target.sql()} TO ROLE {_role(self.role)};"


def _quoted_name(parts: tuple[str, ...]) -> str:
    return ".".join('"' + part.replace('"', '""') + '"' for part in parts)


@dataclass(frozen=True)
class PlannedDataPolicy:
    """A row access or masking policy and the table or column it is attached to,
    as the policy store records them: names folded as the gateway folds them."""

    name: tuple[str, str, str]
    masking: bool
    #: The ``CREATE`` statement with its quoted full name, without ``;``.
    definition: str
    table: tuple[str, str, str]
    #: The masked column; ``None`` for a row access policy.
    column: str | None
    #: The columns the policy reads, in its argument order.
    bound: tuple[str, ...]

    @property
    def full_name(self) -> str:
        return ".".join(self.name)

    @property
    def kind(self) -> str:
        return "masking" if self.masking else "row_access"


@dataclass
class MigrationPlan:
    """LakeSpace statements in apply order, notes, and everything left out."""

    roles: list[str] = field(default_factory=list)
    role_grants: list[str] = field(default_factory=list)
    usage: list[PlannedGrant] = field(default_factory=list)
    grants: list[PlannedGrant] = field(default_factory=list)
    policies: list[str] = field(default_factory=list)
    #: The same policies as ``policies``, as the policy store records them.
    data_policies: list[PlannedDataPolicy] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    report: list[ReportEntry] = field(default_factory=list)
    #: Translations an owner should see that need no decision.
    info: list[ReportEntry] = field(default_factory=list)

    @property
    def usage_grants(self) -> list[str]:
        return [grant.sql() for grant in self.usage]

    @property
    def object_grants(self) -> list[str]:
        return [grant.sql() for grant in self.grants]

    @property
    def statements(self) -> list[str]:
        return [
            *self.roles, *self.role_grants, *self.usage_grants,
            *self.object_grants, *self.policies,
        ]

    def summary(self) -> dict[str, Any]:
        reasons: dict[str, int] = {}
        for entry in self.report:
            reasons[entry.reason] = reasons.get(entry.reason, 0) + 1
        return {
            "statements": len(self.statements),
            "reported": len(self.report),
            "reported_objects": len({(e.kind, e.name, e.object_id) for e in self.report}),
            "reasons": dict(sorted(reasons.items())),
            "notes": len(self.notes),
            "info": len(self.info),
        }


@dataclass(frozen=True)
class NamespaceMap:
    """Where a StarRocks table lands in LakeSpace: ``<database>.<schema>.<table>``.

    The default keeps the StarRocks database name as the LakeSpace database and puts
    every table in one schema. The table migration (ADR-003 D4) confirms the
    layout; this map and that migration must agree.
    """

    schema: str = "public"
    catalog: str = DEFAULT_CATALOG

    def schema_of(self, database: str) -> str:
        return f"{_ident(database)}.{_ident(self.schema)}"

    def table(self, database: str, table: str) -> str:
        return f"{self.schema_of(database)}.{_ident(table)}"


class _Refused(Exception):
    def __init__(self, item: str, reason: str, detail: str) -> None:
        super().__init__(detail)
        self.item = item
        self.reason = reason
        self.detail = detail


def _role(name: str) -> str:
    """A role name as LakeSpace stores it: folded to lowercase."""
    return _ident(name.lower())


class RoleNameCollision(ValueError):
    """Ranger roles whose names differ only in case fold to one LakeSpace role."""

    def __init__(self, collisions: Mapping[str, list[str]]) -> None:
        self.collisions = dict(collisions)
        listed = "; ".join(
            f"{folded}: {', '.join(names)}" for folded, names in sorted(self.collisions.items())
        )
        super().__init__(
            "Ranger roles fold to the same LakeSpace role name; rename them in Ranger first: "
            + listed
        )


def _ranger_role_names(
    roles: Iterable[Mapping[str, Any]], policies: Iterable[Mapping[str, Any]]
) -> set[str]:
    """Every role name Ranger uses: roles, their member roles, policy items."""
    names: set[str] = set()
    for role in roles:
        names.add(str(role.get("name", "")))
        names.update(str(member.get("name", "")) for member in role.get("roles") or [])
    for policy in policies:
        for key in (
            "policyItems", "denyPolicyItems", "allowExceptions", "denyExceptions",
            "rowFilterPolicyItems", "dataMaskPolicyItems",
        ):
            for item in policy.get(key) or []:
                names.update(str(role) for role in item.get("roles") or [])
    names.discard("")
    return names


def check_role_names(
    roles: Iterable[Mapping[str, Any]], policies: Iterable[Mapping[str, Any]]
) -> None:
    """Refuse Ranger role names that fold to one LakeSpace name, listing each set."""
    folded: dict[str, set[str]] = {}
    for name in _ranger_role_names(roles, policies):
        folded.setdefault(name.lower(), set()).add(name)
    collisions = {key: sorted(names) for key, names in folded.items() if len(names) > 1}
    if collisions:
        raise RoleNameCollision(collisions)


def _ident(name: str) -> str:
    """A name as the gateway reads it: a plain name folded to lowercase, as
    the gateway folds it; any other name quoted as it is."""
    if _SIMPLE_NAME.match(name):
        return name.lower()
    return '"' + name.replace('"', '""') + '"'


def _folded(name: str) -> str:
    """The LakeSpace name of one part: plain names fold to lowercase."""
    return name.lower() if _SIMPLE_NAME.match(name) else name


#: Not a migrated database: LakeSpace serves it by its own rules (each role sees
#: what it may read), so Ranger grants on it are noted, not translated.
SYSTEM_DATABASES = frozenset({"information_schema"})


def _system_database(name: str) -> bool:
    return name.lower() in SYSTEM_DATABASES


def _named(resources: Mapping[str, Any], key: str) -> list[str]:
    """A resource's values as written; checking them is the translator's."""
    return [str(value) for value in (resources.get(key) or {}).get("values") or []]


class ObjectNameCollision(ValueError):
    """Ranger object names that differ only in case fold to one LakeSpace object."""

    def __init__(self, collisions: Mapping[str, list[str]]) -> None:
        self.collisions = dict(collisions)
        listed = "; ".join(
            f"{folded}: {', '.join(names)}" for folded, names in sorted(self.collisions.items())
        )
        super().__init__(
            "Ranger object names fold to the same LakeSpace name; rename them first: " + listed
        )


def check_object_names(policies: Iterable[Mapping[str, Any]]) -> None:
    """Refuse database, table, view and column names (each with its parents)
    that fold to one LakeSpace name, listing each set."""
    folded: dict[str, set[str]] = {}
    for policy in policies:
        resources = policy.get("resources") or {}
        databases = [d for d in _named(resources, "database") if not _PATTERN.search(d)]
        for database in databases:
            if _system_database(database):
                continue
            paths: list[tuple[str, ...]] = [(database,)]
            for kind in ("table", "view"):
                for name in _named(resources, kind):
                    if _PATTERN.search(name):
                        continue
                    paths.append((database, name))
                    paths.extend(
                        (database, name, column)
                        for column in _named(resources, "column")
                        if not _PATTERN.search(column)
                    )
            for path in paths:
                key = ".".join(_folded(part) for part in path)
                folded.setdefault(key, set()).add(".".join(path))
    collisions = {key: sorted(names) for key, names in folded.items() if len(names) > 1}
    if collisions:
        raise ObjectNameCollision(collisions)


# ── Expressions ──────────────────────────────────────────────────────────────

def _allowed_token_types() -> tuple[frozenset[int], dict[str, int]]:
    from app.sql_dialect.grammar.StarRocksLexer import StarRocksLexer as Lexer

    names = (
        "SINGLE_QUOTED_TEXT", "INTEGER_VALUE", "DECIMAL_VALUE", "DOUBLE_VALUE",
        "EQ", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR", "NOT", "IN", "IS",
        "NULL", "BETWEEN", "LIKE", "TRUE", "FALSE", "MINUS_SYMBOL", "PLUS_SYMBOL",
    )
    types = {name: getattr(Lexer, name) for name in names if hasattr(Lexer, name)}
    types["LETTER_IDENTIFIER"] = Lexer.LETTER_IDENTIFIER
    return frozenset(types.values()), types


def check_expression(expression: str, item: str) -> tuple[str, list[str]]:
    """Validate one Ranger expression for a LakeSpace policy branch.

    Returns the expression and the columns it reads, lower-cased in first-use
    order. Anything outside the allowed form (governance.md section 3) is
    refused rather than rewritten: function calls, user attributes, context
    functions, subqueries, qualified or quoted names, comments, and text the
    two dialects read differently.
    """
    from app.sql_frontend.parser import tokenize_sql

    text = expression.strip()
    if not text:
        raise _Refused(item, "empty_expression", "The expression is empty")
    if "$" in text:
        raise _Refused(item, "user_attribute", "Reads a Ranger user attribute macro")
    stream, errors = tokenize_sql(text)
    if errors:
        raise _Refused(item, "unreadable_expression", "The expression does not lex")
    allowed, types = _allowed_token_types()
    tokens = [token for token in stream.tokens if token.type != -1]
    if any(token.channel != 0 and token.text.strip() for token in tokens):
        raise _Refused(item, "comment_in_expression", "The expression has a comment or hint")
    visible = [token for token in tokens if token.channel == 0]
    columns: list[str] = []
    depth = 0
    for index, token in enumerate(visible):
        following = visible[index + 1].text if index + 1 < len(visible) else ""
        if token.text in ("(", ")", ","):
            depth += 1 if token.text == "(" else -1 if token.text == ")" else 0
            continue
        if token.type not in allowed:
            raise _Refused(
                item, "unsupported_expression",
                f"'{token.text}' is outside the allowed policy expression form",
            )
        if token.type == types["SINGLE_QUOTED_TEXT"] and "\\" in token.text:
            raise _Refused(item, "escaped_string", "A string literal uses backslash escapes")
        if token.type == types["LETTER_IDENTIFIER"]:
            if following == "(":
                raise _Refused(
                    item, "function_call",
                    f"Calls {token.text}(); no function is on the policy allowlist yet",
                )
            if following == ".":
                raise _Refused(item, "qualified_name", "Uses a qualified column name")
            name = token.text.lower()
            if name not in columns:
                columns.append(name)
    if depth != 0:
        raise _Refused(item, "unreadable_expression", "Unbalanced parentheses")
    return text, columns


# ── Resources ────────────────────────────────────────────────────────────────


def _values(resources: Mapping[str, Any], key: str, item: str = "policy") -> list[str] | None:
    resource = resources.get(key)
    if resource is None:
        return None
    if resource.get("isExcludes"):
        raise _Refused(item, "excludes", f"The {key} resource excludes values")
    values = [str(value) for value in resource.get("values") or []]
    if not values:
        raise _Refused(item, "empty_resource", f"The {key} resource has no values")
    return values


def _exact(values: list[str], key: str) -> list[str]:
    for value in values:
        if value != "*" and _PATTERN.search(value):
            raise _Refused(
                "policy", "partial_wildcard",
                f"The {key} value '{value}' is a pattern; LakeSpace grants name objects or a "
                "whole schema",
            )
    return values


def _one_exact(values: list[str] | None, key: str) -> str:
    if not values or len(values) != 1 or _PATTERN.search(values[0]):
        raise _Refused(
            "policy", "not_one_object",
            f"A row filter or mask applies to exactly one named {key}",
        )
    return values[0]


def _check_catalog(resources: Mapping[str, Any], namespace: NamespaceMap) -> None:
    catalogs = _values(resources, "catalog")
    if catalogs is None or catalogs != [namespace.catalog]:
        raise _Refused(
            "policy", "external_catalog",
            f"Catalog {catalogs} is not {namespace.catalog}; external sources stay outside "
            "the LakeSpace engine",
        )


# ── Policy-level checks ──────────────────────────────────────────────────────


def _policy_refusals(policy: Mapping[str, Any]) -> list[_Refused]:
    found: list[_Refused] = []
    if policy.get("isEnabled") is False:
        found.append(_Refused("policy", "disabled", "The policy is disabled in Ranger"))
    if policy.get("validitySchedules"):
        found.append(_Refused("policy", "validity_schedule", "The policy has validity schedules"))
    if policy.get("conditions"):
        found.append(_Refused("policy", "policy_condition", "The policy has policy conditions"))
    if policy.get("isDenyAllElse"):
        found.append(_Refused("policy", "deny_all_else", "The policy denies all other access"))
    if policy.get("zoneName"):
        found.append(_Refused("policy", "security_zone", "The policy belongs to a security zone"))
    for key, reason in (
        ("denyPolicyItems", "deny_item"),
        ("denyExceptions", "deny_exception"),
        ("allowExceptions", "allow_exception"),
    ):
        if policy.get(key):
            found.append(_Refused(
                "policy", reason, f"{len(policy[key])} {key}; LakeSpace grants have no deny or "
                "exception form",
            ))
    return found


def _item_principals(item: Mapping[str, Any], label: str) -> list[str]:
    if item.get("users"):
        raise _Refused(label, "user_grantee", "Grants to users; LakeSpace grants go to roles only")
    if item.get("groups"):
        raise _Refused(label, "group_grantee", "Grants to groups; LakeSpace has no groups")
    if item.get("conditions"):
        raise _Refused(label, "item_condition", "The item has conditions")
    roles = [str(role).lower() for role in item.get("roles") or []]
    if not roles:
        raise _Refused(label, "no_role", "The item names no role")
    return roles


# ── Translators ──────────────────────────────────────────────────────────────


class Translator:
    def __init__(
        self,
        *,
        namespace: NamespaceMap | None = None,
        column_types: Mapping[str, str] | None = None,
    ) -> None:
        self.namespace = namespace or NamespaceMap()
        #: ``database.table.column`` (lower case) → LakeSpace type, from the table migration.
        self.column_types = {key.lower(): value for key, value in (column_types or {}).items()}
        self.plan = MigrationPlan()
        self._usage: set[tuple[str, str]] = set()
        self._row_filter_tables: dict[str, list[Mapping[str, Any]]] = {}
        self._mask_columns: dict[str, list[Mapping[str, Any]]] = {}

    def _report(self, kind: str, obj: Mapping[str, Any], refusals: Iterable[_Refused]) -> None:
        for refusal in refusals:
            self.plan.report.append(ReportEntry(
                kind=kind,
                name=str(obj.get("name", "")),
                object_id=obj.get("id"),
                item=refusal.item,
                reason=refusal.reason,
                detail=refusal.detail,
            ))

    # Roles

    def role(self, role: Mapping[str, Any]) -> None:
        name = str(role.get("name", ""))
        refusals: list[_Refused] = []
        if role.get("groups"):
            refusals.append(_Refused("role", "group_member", "The role has group members"))
        if any(member.get("isAdmin") for key in ("users", "roles")
               for member in role.get(key) or []):
            refusals.append(_Refused(
                "role", "role_admin", "A member administers the role; LakeSpace has no role admins",
            ))
        if refusals:
            self._report("role", role, refusals)
            return
        if name.upper() != "ACCOUNTADMIN":
            self.plan.roles.append(f"CREATE ROLE IF NOT EXISTS {_role(name)};")
        for member in role.get("users") or []:
            self.plan.role_grants.append(
                f"GRANT ROLE {_role(name)} TO USER {_ident(str(member['name']))};"
            )
        # A member role is reported, never granted: in LakeSpace the member would
        # inherit the role's grants, filters and masks, which it does not
        # get today (see MEMBER_ROLE_DETAIL).
        self._report("role", role, [
            _Refused(
                f"member role {member['name']}", "member_role",
                MEMBER_ROLE_DETAIL.format(member=member["name"], role=name),
            )
            for member in role.get("roles") or []
        ])

    # Access policies

    def _system_only(self, policy: Mapping[str, Any]) -> bool:
        """Whether the policy names a system database, noted once; true when
        it names nothing else, so there is nothing to translate."""
        named = _named(policy.get("resources") or {}, "database")
        system = [database for database in named if _system_database(database)]
        if not system:
            return False
        self.plan.notes.append(
            f"{policy.get('name')}: grants on {', '.join(sorted(set(system)))} are not "
            "migrated; LakeSpace serves information_schema by its own rules"
        )
        return len(system) == len(named)

    def access(self, policy: Mapping[str, Any]) -> None:
        if self._system_only(policy):
            return
        refusals = _policy_refusals(policy)
        grants: list[PlannedGrant] = []
        usage: set[tuple[str, str]] = set()
        try:
            targets, privileges = self._access_targets(policy)
            for index, item in enumerate(policy.get("policyItems") or []):
                label = f"item {index + 1}"
                try:
                    roles = _item_principals(item, label)
                    if item.get("delegateAdmin"):
                        raise _Refused(
                            label, "delegate_admin",
                            "Delegated policy administration has no LakeSpace form",
                        )
                    names = []
                    for access in item.get("accesses") or []:
                        access_type = str(access.get("type", "")).lower()
                        if access.get("isAllowed") is False:
                            raise _Refused(label, "not_allowed_access", "An access is not allowed")
                        if access_type not in privileges:
                            raise _Refused(
                                label, "unmapped_access",
                                f"Access '{access_type}' has no LakeSpace privilege on this object",
                            )
                        names.append(privileges[access_type])
                        names.extend(IMPLIED_PRIVILEGES.get(privileges[access_type], ()))
                    if not names:
                        raise _Refused(label, "no_access", "The item grants no access")
                    for role in roles:
                        for target in targets:
                            grants.append(PlannedGrant(
                                target, tuple(dict.fromkeys(names)), role, policy.get("id"),
                            ))
                            usage.add((role, target.database))
                except _Refused as refusal:
                    refusals.append(refusal)
        except _Refused as refusal:
            refusals.append(refusal)
        if refusals:
            self._report("access", policy, refusals)
            return
        self.plan.grants.extend(grants)
        self._usage.update(usage)

    def _access_targets(
        self, policy: Mapping[str, Any]
    ) -> tuple[list[GrantTarget], dict[str, str]]:
        resources = policy.get("resources") or {}
        keys = set(resources)
        _check_catalog(resources, self.namespace)
        databases = _values(resources, "database")
        if databases is None:
            raise _Refused(
                "policy", "no_nova_equivalent",
                f"Resources {sorted(keys)} have no LakeSpace grant target",
            )
        databases = _exact(databases, "database")
        if "*" in databases:
            raise _Refused(
                "policy", "all_databases",
                "Every database at once has no LakeSpace grant target",
            )
        databases = [database for database in databases if not _system_database(database)]
        ns = self.namespace
        for kind, privileges in (("table", TABLE_PRIVILEGES), ("view", VIEW_PRIVILEGES)):
            if kind not in keys:
                continue
            extra = keys - {"catalog", "database", kind, "column"}
            if extra:
                raise _Refused("policy", "no_nova_equivalent", f"Resources {sorted(keys)}")
            columns = _values(resources, "column")
            if columns is not None and columns != ["*"]:
                raise _Refused(
                    "policy", "column_level_access",
                    "Grants a subset of columns; LakeSpace grants whole tables",
                )
            names = _exact(_values(resources, kind) or [], kind)
            targets = [
                GrantTarget(kind, _folded(database), _folded(ns.schema),
                            None if name == "*" else _folded(name), all_in_schema=name == "*")
                for database in databases for name in names
            ]
            return targets, privileges
        if keys == {"catalog", "database"}:
            return (
                [GrantTarget("schema", _folded(database), _folded(ns.schema))
                 for database in databases],
                SCHEMA_PRIVILEGES,
            )
        raise _Refused("policy", "no_nova_equivalent", f"Resources {sorted(keys)}")

    # Row filters and masks are collected first: LakeSpace allows one per object.

    def collect_row_filter(self, policy: Mapping[str, Any]) -> None:
        if self._system_only(policy):
            return
        try:
            resources = policy.get("resources") or {}
            _check_catalog(resources, self.namespace)
            database = _one_exact(_values(resources, "database"), "database")
            table = _one_exact(_values(resources, "table"), "table")
            if set(resources) - {"catalog", "database", "table"}:
                raise _Refused("policy", "no_nova_equivalent", f"Resources {sorted(resources)}")
        except _Refused as refusal:
            self._report("row_filter", policy, [refusal, *_policy_refusals(policy)])
            return
        key = f"{database}.{table}".lower()
        self._row_filter_tables.setdefault(key, []).append(policy)

    def collect_mask(self, policy: Mapping[str, Any]) -> None:
        if self._system_only(policy):
            return
        try:
            resources = policy.get("resources") or {}
            _check_catalog(resources, self.namespace)
            database = _one_exact(_values(resources, "database"), "database")
            table = _one_exact(_values(resources, "table"), "table")
            column = _one_exact(_values(resources, "column"), "column")
            if set(resources) - {"catalog", "database", "table", "column"}:
                raise _Refused("policy", "no_nova_equivalent", f"Resources {sorted(resources)}")
        except _Refused as refusal:
            self._report("data_mask", policy, [refusal, *_policy_refusals(policy)])
            return
        key = f"{database}.{table}.{column}".lower()
        self._mask_columns.setdefault(key, []).append(policy)

    def _branches(
        self, policy: Mapping[str, Any], items_key: str, branch: Any
    ) -> tuple[list[tuple[list[str], str]], list[str], list[_Refused]]:
        refusals = _policy_refusals(policy)
        branches: list[tuple[list[str], str]] = []
        columns: list[str] = []
        seen: set[str] = set()
        for index, item in enumerate(policy.get(items_key) or []):
            label = f"item {index + 1}"
            try:
                roles = _item_principals(item, label)
                expression, used = branch(item, label)
            except _Refused as refusal:
                refusals.append(refusal)
                continue
            reachable = [role for role in roles if role not in seen]
            for role in roles:
                if role in seen:
                    self.plan.notes.append(
                        f"{policy.get('name')}: {label} names {role} again; Ranger applies "
                        "the first item, so the later one is unreachable and dropped"
                    )
            seen.update(roles)
            if reachable:
                branches.append((reachable, expression))
            for column in used:
                if column not in columns:
                    columns.append(column)
        return branches, columns, refusals

    def _type(self, key: str, label: str) -> str:
        nova_type = self.column_types.get(key.lower())
        if not nova_type:
            raise _Refused(label, "column_type_unknown", f"No LakeSpace type for column {key}")
        return nova_type

    def finish(self) -> None:
        for key, policies in sorted(self._row_filter_tables.items()):
            if len(policies) > 1:
                for policy in policies:
                    self._report("row_filter", policy, [_Refused(
                        "policy", "several_policies",
                        f"{len(policies)} row-filter policies on {key}; LakeSpace attaches one",
                    )])
                continue
            self._row_access_policy(key, policies[0])
        for key, policies in sorted(self._mask_columns.items()):
            if len(policies) > 1:
                for policy in policies:
                    self._report("data_mask", policy, [_Refused(
                        "policy", "several_policies",
                        f"{len(policies)} mask policies on {key}; LakeSpace attaches one",
                    )])
                continue
            self._masking_policy(key, policies[0])
        for role, database in sorted(self._usage):
            for target in (GrantTarget("database", database),
                           GrantTarget("schema", database, _folded(self.namespace.schema))):
                self.plan.usage.append(PlannedGrant(target, ("USAGE",), role))
        if self._usage:
            self.plan.notes.append(
                "USAGE on each database and schema is granted to every role with object "
                "grants in it; Ranger table access implies seeing its database"
            )

    def _row_access_policy(self, key: str, policy: Mapping[str, Any]) -> None:
        def branch(item: Mapping[str, Any], label: str) -> tuple[str, list[str]]:
            info = item.get("rowFilterInfo") or {}
            return check_expression(str(info.get("filterExpr") or ""), label)

        branches, columns, refusals = self._branches(policy, "rowFilterPolicyItems", branch)
        resources = policy.get("resources") or {}
        database = (_values(resources, "database") or [""])[0]
        table = (_values(resources, "table") or [""])[0]
        arguments: list[str] = []
        for column in columns:
            try:
                arguments.append(
                    f"{_ident(column)} {self._type(f'{database}.{table}.{column}', 'policy')}"
                )
            except _Refused as refusal:
                refusals.append(refusal)
        if not branches and not refusals:
            refusals.append(_Refused("policy", "no_items", "The policy has no items"))
        if branches and not columns:
            refusals.append(_Refused(
                "policy", "no_column",
                "No branch reads a column; a LakeSpace row access policy needs one",
            ))
        if refusals:
            self._report("row_filter", policy, refusals)
            return
        name = _ident(f"rap_{table}")
        target = self.namespace.table(database, table)
        policy_name = f"{self.namespace.schema_of(database)}.{name}"
        cases = "\n".join(
            f"       WHEN CURRENT_ROLE() IN ({', '.join(_role(r) for r in roles)}) "
            f"THEN {expression}"
            for roles, expression in branches
        )
        signature = ", ".join(arguments)
        body = (
            f"  ON ({signature})\n"
            f"  COMMENT = 'Migrated from Ranger policy {policy.get('id')}'\n"
            f"  AS CASE\n{cases}\n       ELSE TRUE\n     END"
        )
        self.plan.policies.append(f"CREATE ROW ACCESS POLICY {policy_name}\n{body};")
        schema = (_folded(database), _folded(self.namespace.schema))
        stored = (*schema, _folded(f"rap_{table}"))
        self.plan.data_policies.append(PlannedDataPolicy(
            name=stored, masking=False,
            definition=f"CREATE ROW ACCESS POLICY {_quoted_name(stored)}\n{body}",
            table=(*schema, _folded(table)), column=None,
            bound=tuple(_folded(c) for c in columns),
        ))
        self.plan.policies.append(
            f"ALTER TABLE {target} ADD ROW ACCESS POLICY {policy_name} "
            f"ON ({', '.join(_ident(c) for c in columns)});"
        )

    def _masking_policy(self, key: str, policy: Mapping[str, Any]) -> None:
        resources = policy.get("resources") or {}
        database = (_values(resources, "database") or [""])[0]
        table = (_values(resources, "table") or [""])[0]
        column = (_values(resources, "column") or [""])[0]
        argument = "val"
        nova_type: str | None = None
        type_refusal: _Refused | None = None
        try:
            nova_type = self._type(key, "policy")
        except _Refused as refusal:
            type_refusal = refusal
        is_text = nova_type is not None and nova_type.upper().startswith(TEXT_TYPES)
        as_null: list[str] = []

        def branch(item: Mapping[str, Any], label: str) -> tuple[str, list[str]]:
            info = item.get("dataMaskInfo") or {}
            mask_type = str(info.get("dataMaskType") or "")
            if mask_type == "MASK_HASH" and nova_type is not None and not is_text:
                as_null.append(label)
                return "NULL", []
            if mask_type in MASK_BRANCHES:
                return MASK_BRANCHES[mask_type].format(arg=argument), []
            if mask_type == "CUSTOM":
                text = str(info.get("valueExpr") or "").replace("{col}", argument)
                expression, used = check_expression(text, label)
                if any(name != argument for name in used):
                    raise _Refused(
                        label, "other_column",
                        "The custom mask reads another column; a LakeSpace mask has one argument",
                    )
                return expression, []
            raise _Refused(
                label, "unmapped_mask_type", f"Mask type {mask_type} has no exact LakeSpace branch"
            )

        branches, _, refusals = self._branches(policy, "dataMaskPolicyItems", branch)
        if type_refusal is not None:
            refusals.append(type_refusal)
        if not branches and not refusals:
            refusals.append(_Refused("policy", "no_items", "The policy has no items"))
        if refusals:
            self._report("data_mask", policy, refusals)
            return
        for label in as_null:
            self.plan.info.append(ReportEntry(
                kind="data_mask", name=str(policy.get("name", "")),
                object_id=policy.get("id"), item=label, reason="mask_hash_as_null",
                detail=MASK_HASH_AS_NULL_DETAIL.format(column=key, nova_type=nova_type),
            ))
        policy_name = f"{self.namespace.schema_of(database)}.{_ident(f'mask_{table}_{column}')}"
        cases = "\n".join(
            f"       WHEN CURRENT_ROLE() IN ({', '.join(_role(r) for r in roles)}) "
            f"THEN {expression}"
            for roles, expression in branches
        )
        body = (
            f"  ON ({argument} {nova_type})\n"
            f"  COMMENT = 'Migrated from Ranger policy {policy.get('id')}'\n"
            f"  AS CASE\n{cases}\n       ELSE {argument}\n     END"
        )
        self.plan.policies.append(f"CREATE MASKING POLICY {policy_name}\n{body};")
        schema = (_folded(database), _folded(self.namespace.schema))
        stored = (*schema, _folded(f"mask_{table}_{column}"))
        self.plan.data_policies.append(PlannedDataPolicy(
            name=stored, masking=True,
            definition=f"CREATE MASKING POLICY {_quoted_name(stored)}\n{body}",
            table=(*schema, _folded(table)), column=_folded(column),
            bound=(_folded(column),),
        ))
        self.plan.policies.append(
            f"ALTER TABLE {self.namespace.table(database, table)} ALTER COLUMN "
            f"{_ident(column)} SET MASKING POLICY {policy_name};"
        )


def translate(
    roles: Iterable[Mapping[str, Any]],
    policies: Iterable[Mapping[str, Any]],
    *,
    namespace: NamespaceMap | None = None,
    column_types: Mapping[str, str] | None = None,
) -> MigrationPlan:
    """Translate Ranger roles and policies for LakeSpace's service into a plan.

    Raises ``RoleNameCollision`` when Ranger role names fold to one LakeSpace name,
    and ``ObjectNameCollision`` when object names do.
    """
    roles, policies = list(roles), list(policies)
    check_role_names(roles, policies)
    check_object_names(policies)
    translator = Translator(namespace=namespace, column_types=column_types)
    for role in sorted(roles, key=lambda item: str(item.get("name", ""))):
        translator.role(role)
    for policy in sorted(policies, key=lambda item: (item.get("id") or 0, item.get("name", ""))):
        policy_type = int(policy.get("policyType") or POLICY_TYPE_ACCESS)
        if policy_type == POLICY_TYPE_ACCESS:
            translator.access(policy)
        elif policy_type == POLICY_TYPE_ROWFILTER:
            translator.collect_row_filter(policy)
        elif policy_type == POLICY_TYPE_DATAMASK:
            translator.collect_mask(policy)
        else:
            translator._report("access", policy, [_Refused(
                "policy", "unknown_policy_type", f"Policy type {policy_type}",
            )])
    translator.finish()
    return translator.plan


def render_sql(plan: MigrationPlan) -> str:
    """The plan as one SQL script, in apply order."""
    summary = plan.summary()
    header = [
        "-- LakeSpace grants and policies migrated from Ranger (ADR-003 D1.6).",
        f"-- Statements: {summary['statements']}. Reported, not migrated: "
        f"{summary['reported_objects']} objects. See the report before applying.",
    ]
    sections = (
        ("Roles", plan.roles),
        ("Role membership", plan.role_grants),
        ("Database and schema usage", plan.usage_grants),
        ("Object grants", plan.object_grants),
        ("Row access and masking policies", plan.policies),
    )
    lines = list(header)
    for title, statements in sections:
        if statements:
            lines.extend(["", f"-- {title}", *statements])
    return "\n".join(lines) + "\n"
