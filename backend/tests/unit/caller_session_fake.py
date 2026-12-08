"""A recording caller session for unit tests on the unit gateway.

The unit gateway (``gateway_syntax.py``) holds no tables, so a caller session
there can analyse SQL but has nothing to run it on. The ``caller_sessions``
fixture replaces ``LakeSpaceEngine.connect_as_caller`` with a session that

- keeps the real fail-closed identity check: no caller identity, a service
  identity or a principal that is not the caller is refused, as on the gateway;
- asks the unit gateway for each statement's analysis, without binding, as
  the gateway's plain test user (``CALLER``): kinds, effects, objects and
  errors are the engine's own;
- records every statement it is asked to run, and answers from the results
  the test queued with ``respond`` (an empty result otherwise).

Bound analysis (output columns, references) and the data itself belong to
the gateway end-to-end tests, which run on a full gateway with the policy
store.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass, field
from typing import Any

import pytest

#: The unit gateway's plain user that analyses statements for the fake.
CALLER = "unit_caller"
CALLER_ROLE = "unit_caller"


def gateway_users() -> tuple[list[dict], list[dict]]:
    """The unit gateway's test user and role (no grants: it reads nothing)."""
    return (
        [{"name": CALLER, "roles": [CALLER_ROLE]}],
        [{"name": CALLER_ROLE, "grants": []}],
    )


@dataclass
class Executed:
    """One statement a test's code asked the caller session to run."""

    sql: str
    principal: str
    role: str | None
    database: str | None
    parameters: Any = None


Answer = Any  # a QueryResult, an exception to raise, or a callable(sql) -> either


@dataclass
class CallerSessions:
    """What the fake caller sessions did, and what they answer."""

    opened: list[Any] = field(default_factory=list)
    executed: list[Executed] = field(default_factory=list)
    analysed: list[str] = field(default_factory=list)
    _answers: list[tuple[re.Pattern[str], Answer, bool]] = field(default_factory=list)
    refuse_model_creation: str | None = None

    def respond(self, pattern: str, answer: Answer, *, once: bool = False) -> None:
        """Answer statements matching ``pattern`` (a regex, case-insensitive).

        The latest matching answer wins, so a test can override a fixture's.
        """
        self._answers.insert(0, (re.compile(pattern, re.IGNORECASE | re.DOTALL), answer, once))

    def statements(self) -> list[str]:
        return [e.sql for e in self.executed]

    def _answer(self, sql: str) -> Any:
        from app.modules.query.repository import QueryResult

        for index, (pattern, answer, once) in enumerate(self._answers):
            if pattern.search(sql):
                if once:
                    del self._answers[index]
                if callable(answer) and not isinstance(answer, type):
                    answer = answer(sql)
                if isinstance(answer, BaseException) or (
                    isinstance(answer, type) and issubclass(answer, BaseException)
                ):
                    raise answer
                return answer
        return QueryResult(columns=[], rows=[], row_count=0)


class FakeCallerSession:
    """A caller's session: real analysis, recorded execution."""

    def __init__(self, sessions: CallerSessions, identity: Any, analyser: Any,
                 database: str | None) -> None:
        self._sessions = sessions
        self._caller = identity
        self._role = identity.active_role
        self._database = database
        self._analyser = analyser

    @property
    def principal(self) -> str:
        return self._caller.principal

    @property
    def workload_caller(self) -> Any:
        return self._caller

    @property
    def workload_database(self) -> str | None:
        return self._database

    async def analyze(self, sql: str, *, bind: bool = False, names: Any = None,
                      references: bool = False) -> Any:
        del bind, references  # bound analysis needs the tables: gateway e2e
        self._sessions.analysed.append(sql)
        return await self._analyser.analyze(sql, names=names)

    async def prepare_worksheet(self, sql: str, schema: str | None) -> Any:
        return await self.analyze(sql)

    async def execute(self, sql: str, *, role: str | None = None, database: str | None = None,
                      max_rows: int | None = None, row_sink: Any = None,
                      parameters: Any = None) -> Any:
        del max_rows, row_sink
        self._sessions.executed.append(Executed(
            sql=sql, principal=self.principal, role=role,
            database=database or self._database, parameters=parameters,
        ))
        return self._sessions._answer(sql)

    async def execute_worksheet(self, sql: str, *, role: str, affected_rows: bool,
                                max_rows: int | None) -> Any:
        del affected_rows
        return await self.execute(sql, role=role, max_rows=max_rows)

    async def select_database(self, name: str) -> None:
        self._database = name

    async def select_schema(self, name: str) -> None:
        del name

    async def authorize_create_model(self, database: str | None, schema: str | None) -> None:
        del database, schema
        if self._sessions.refuse_model_creation is not None:
            from app.sql_frontend.engine.lakespace import ModelCreationRefused

            raise ModelCreationRefused(self._sessions.refuse_model_creation)

    async def activate_role(self, requested_role: str | None, *,
                            known_default_role: str | None = None) -> Any:
        from app.modules.access_control.role_activation import (
            RoleActivationError,
            RoleAssignments,
        )
        from app.sql_frontend.engine.assertion import fold_role

        wanted = requested_role or known_default_role or self._role
        if fold_role(wanted) != fold_role(self._role):
            raise RoleActivationError(
                "This session's active role is fixed; switch roles through LakeSpace"
            )
        return self._role, RoleAssignments((self._role,), self._role)

    def pin_to_client(self) -> None:
        return None

    def discard(self) -> None:
        return None

    @contextmanager
    def wire_values(self, enabled: bool) -> Iterator[bool]:
        del enabled
        yield False

    def __repr__(self) -> str:
        return f"FakeCallerSession({self.principal!r}, role={self._role!r})"


def _install(monkeypatch: pytest.MonkeyPatch, sessions: CallerSessions) -> None:
    from app.core.exceptions import StarRocksError
    from app.modules.access_control.security_context import SecurityContext
    from app.sql_frontend.engine.lakespace import LakeSpaceEngine, LakeSpaceSession

    @asynccontextmanager
    async def caller(engine: LakeSpaceEngine, username: str, identity: Any,
                     database: str | None) -> AsyncIterator[FakeCallerSession]:
        from app.core.metadata_scope import acting_actor

        identity = identity or acting_actor()
        if (
            identity is None
            or identity.principal_type != "USER"
            or identity.principal != username
        ):
            raise StarRocksError("User-data execution requires the caller's security context")
        analyser: LakeSpaceSession = await asyncio.to_thread(
            engine._open, SecurityContext(principal=CALLER, active_role=CALLER_ROLE),
        )
        session = FakeCallerSession(sessions, identity, analyser, database)
        sessions.opened.append(session)
        try:
            yield session
        finally:
            await asyncio.to_thread(analyser.discard)

    def connect_as_caller(self: LakeSpaceEngine, username: str, password: str, *,
                          database: str | None = None, identity: Any = None) -> Any:
        del password
        return caller(self, username, identity, database)

    monkeypatch.setattr(LakeSpaceEngine, "connect_as_caller", connect_as_caller)


@pytest.fixture
def caller_sessions(monkeypatch: pytest.MonkeyPatch) -> CallerSessions:
    """Caller sessions that analyse on the unit gateway and record what runs."""
    sessions = CallerSessions()
    _install(monkeypatch, sessions)
    return sessions
