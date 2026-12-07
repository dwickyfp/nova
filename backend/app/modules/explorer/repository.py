"""Explorer repository: catalog metadata read on the caller's gateway session.

Which catalogs, databases and objects a user sees, and what the tree says
about them, comes from the caller's own LakeSpace session under their active
role: a Flight SQL listing for tables and views, and the gateway's ``SHOW``
statements for the rest. Nothing is read on a service or system connection,
so the gateway's policy store decides every answer.

Gateway databases are the tree's catalogs and their schemas its databases, as
three-part SQL names read them (``database.schema.table``). Names reach SQL
text only as double-quoted identifiers.
"""

import contextlib
import logging
from collections.abc import AsyncIterator
from typing import Any

from app.core.exceptions import InsufficientRoleError, StarRocksError
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.sql_frontend.engine import current_engine

log = logging.getLogger(__name__)


SYSTEM_DBS = frozenset({"_statistics_", "information_schema", "sys"})


def quoted(name: str) -> str:
    """``name`` as one double-quoted SQL identifier."""
    return '"' + name.replace('"', '""') + '"'


def schema_scope(catalog: str, database: str) -> str:
    """The ``IN SCHEMA`` clause for the tree's ``catalog.database``."""
    return f"IN SCHEMA {quoted(catalog)}.{quoted(database)}"


class GatewayCallerMetadata:
    """Catalog metadata as one caller sees it on the gateway engine.

    One Flight SQL ``GetTables`` listing on the caller's own gateway session
    answers which relations exist: the gateway lists only the tables the
    session's role may read, with the columns a ``SELECT *`` returns under
    its policy. A listing that fails is unreachable, never a partial answer.
    The ``SHOW`` readers describe what that listing found; one the gateway
    refuses or does not serve describes nothing, and the tree still shows.
    """

    def __init__(self, session: Any) -> None:
        self._session = session
        self._listing: list[Any] | None = None
        self.unreachable = False

    async def tables(self) -> list[Any]:
        if self._listing is None:
            try:
                self._listing = await self._session._tables(None, None, None)
            except StarRocksError as exc:
                self.unreachable = True
                log.info("Gateway catalog listing failed: %s", exc)
                self._listing = []
        return self._listing

    async def show(self, sql: str) -> list[dict[str, Any]]:
        """A ``SHOW`` statement's rows by column, as the caller's role sees them.

        Empty when the gateway refuses or does not serve it: a description
        hides, it never fails the tree.
        """
        try:
            async with self._session.cursor(dicts=True) as cur:
                await cur.execute(sql)
                return list(await cur.fetchall())
        except Exception as exc:  # noqa: BLE001 - a description hides, never fails the tree
            log.info("Gateway listing failed: %s", exc)
            return []

    async def _names(self, sql: str) -> list[str]:
        """The ``name`` column of a ``SHOW``, as the caller's role sees it."""
        return [str(row["name"]) for row in await self.show(sql) if row.get("name")]

    async def catalogs(self) -> list[dict]:
        # A new catalog holds no table yet: SHOW DATABASES lists the ones the
        # role may use.
        names = {t.database for t in await self.tables() if t.database}
        names.update(await self._names("SHOW DATABASES"))
        return [{"name": name, "type": "Internal", "comment": None} for name in sorted(names)]

    async def databases(self, catalog: str) -> list[str]:
        names = {t.schema for t in await self.tables() if t.database == catalog}
        # Its schemas without tables (a new one), as SHOW SCHEMAS lists them.
        quoted = '"' + catalog.replace('"', '""') + '"'
        names.update(await self._names(f"SHOW SCHEMAS IN DATABASE {quoted}"))
        return sorted(names - SYSTEM_DBS)

    async def relations(self, catalog: str, database: str) -> dict[str, str]:
        return {
            t.name: "VIEW" if t.table_type == "VIEW" else "BASE TABLE"
            for t in await self.tables()
            if t.database == catalog and t.schema == database
        }

    async def table(self, catalog: str, database: str, name: str) -> Any | None:
        """The listed table, with its policy-visible Arrow schema, or ``None``."""
        for t in await self.tables():
            if (t.database, t.schema, t.name) == (catalog, database, name):
                return t
        return None

    async def snapshots(self, catalog: str, database: str, table: str) -> list[tuple] | None:
        """The table's commit log, newest first; ``None`` when not served.

        The gateway serves no snapshot log to a session yet, so the history
        pane says so rather than guessing.
        """
        return None

    async def described(self, kind: str, catalog: str, database: str) -> dict[str, dict]:
        """``SHOW TABLES`` or ``SHOW VIEWS`` rows of one schema, by name."""
        rows = await self.show(f"SHOW {kind} {schema_scope(catalog, database)}")
        return {str(row["name"]): row for row in rows if row.get("name")}

    async def functions(self, catalog: str, database: str) -> list[dict[str, Any]]:
        """The schema's user functions the caller's role may call."""
        return await self.show(f"SHOW USER FUNCTIONS {schema_scope(catalog, database)}")

    async def function_names(self, catalog: str, database: str) -> set[str]:
        return {str(row["name"]) for row in await self.functions(catalog, database)}

    async def tasks(self, catalog: str, database: str) -> list[dict[str, Any]]:
        """The schema's tasks the caller's role may see."""
        return await self.show(f"SHOW TASKS {schema_scope(catalog, database)}")


@contextlib.asynccontextmanager
async def caller_metadata(user: dict) -> AsyncIterator[Any]:
    """Open the caller's engine session under their active role."""
    active_role = user.get("active_role")
    if not active_role:
        raise InsufficientRoleError("An active role is required")
    # The gateway signs the caller in by identity: principal, active role,
    # security context version and session. Nothing falls back.
    try:
        identity = SecurityContext.from_session(user)
    except SecurityContextError:
        raise InsufficientRoleError("An active role is required") from None
    async with current_engine().connect_as_caller(
        user["username"], "", identity=identity
    ) as session:
        yield GatewayCallerMetadata(session)
    return
