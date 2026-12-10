"""Sign a benchmark client in to LakeSpace, exactly as a browser does.

Credentials come from ``docker/.env`` (``LAKESPACE_ADMIN_TEST_PASSWORD`` and the
optional ``RETAIL_STEWARD_TEST_*`` pair) and are never printed. Every request
the benchmark makes runs under the signed-in session's active role.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[3]


def env_file() -> dict[str, str]:
    values: dict[str, str] = {}
    path = ROOT / "docker" / ".env"
    if path.is_file():
        for line in path.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, _, value = line.partition("=")
                values[key.strip()] = value.strip().strip('"').strip("'")
    return values


@dataclass
class Principal:
    username: str
    password: str
    role: str | None = None


def principal(name: str = "admin") -> Principal:
    env = env_file()
    if name == "steward":
        return Principal(
            env.get("RETAIL_STEWARD_TEST_USER", "retail_steward_test"),
            env["RETAIL_STEWARD_TEST_PASSWORD"],
        )
    return Principal("lakespace_admin", env["LAKESPACE_ADMIN_TEST_PASSWORD"], "ACCOUNTADMIN")


@dataclass
class LakeSpaceSession:
    """A signed-in LakeSpace session."""

    api: str
    token: str

    def lakespace(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.api, headers={"Authorization": f"Bearer {self.token}"}, timeout=120
        )


async def sign_in(
    who: Principal,
    *,
    api: str = os.environ.get("LAKESPACE_API", "http://127.0.0.1:8000/api/v1"),
) -> LakeSpaceSession:
    async with httpx.AsyncClient(base_url=api, timeout=60) as client:
        login = await client.post(
            "/auth/login", json={"username": who.username, "password": who.password}
        )
        login.raise_for_status()
        body = login.json()
        if body.get("status") != "AUTHENTICATED" or not body.get("access_token"):
            raise RuntimeError(f"{who.username} could not sign in ({body.get('status')})")
        token = body["access_token"]
        headers = {"Authorization": f"Bearer {token}"}
        role = who.role or body.get("default_role")
        if role and body.get("active_role") != role:
            switched = await client.post("/auth/switch-role", json={"role": role}, headers=headers)
            switched.raise_for_status()
    return LakeSpaceSession(api=api, token=token)


def _literal(value: object) -> str:
    """A SQL literal for a benchmark's own trusted parameter value."""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int | float | Decimal):
        return str(value)
    if isinstance(value, datetime):
        return "'" + value.isoformat(sep=" ") + "'"
    if isinstance(value, date):
        return "'" + value.isoformat() + "'"
    return "'" + str(value).replace("'", "''") + "'"


def bind(sql: str, params: Sequence[object] | None) -> str:
    """``sql`` with each ``%s`` replaced by its parameter, for the HTTP Query API.

    The API takes SQL text only; benchmark parameters are the benchmark's own
    values, never user input.
    """
    if not params:
        return sql
    parts = sql.split("%s")
    if len(parts) - 1 != len(params):
        raise ValueError("The statement and its parameters do not match")
    bound = parts[0]
    for value, rest in zip(params, parts[1:], strict=True):
        bound += _literal(value) + rest
    return bound


Execute = Callable[[str, Sequence[object] | None], Awaitable[dict]]


@asynccontextmanager
async def gateway_executor(
    who: Principal | None = None, *, max_rows: int = 10_000
) -> AsyncIterator[Execute]:
    """``execute(sql, params)`` on the LakeSpace gateway, as a signed-in user.

    Each statement runs through ``POST /query/execute`` under the session's
    active role and returns ``{"columns", "rows", "row_count"}``; a refused
    statement raises ``RuntimeError`` with LakeSpace's message.
    """
    session = await sign_in(who or principal())
    async with httpx.AsyncClient(
        base_url=session.api, headers={"Authorization": f"Bearer {session.token}"}, timeout=120
    ) as client:

        async def execute(sql: str, params: Sequence[object] | None = None) -> dict:
            response = await client.post(
                "/query/execute", json={"sql": bind(sql, params), "max_rows": max_rows}
            )
            response.raise_for_status()
            results = response.json()
            last = results[-1] if results else {}
            if not last.get("success") or last.get("error"):
                raise RuntimeError(str(last.get("error") or "The statement failed"))
            rows = [list(row) for row in last.get("rows") or []]
            return {"columns": list(last.get("columns") or []), "rows": rows,
                    "row_count": len(rows)}

        try:
            yield execute
        finally:
            await client.post("/auth/logout")
