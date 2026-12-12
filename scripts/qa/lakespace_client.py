"""A minimal LakeSpace API client for acceptance runs against prod-local.

Signs in through the edge like the web UI (``POST /api/v1/auth/login``) and
runs SQL through ``POST /api/v1/query/execute``, the same path the SQL
editor uses. Standard library only. The password is read from a file and is
never printed or logged.
"""
from __future__ import annotations

import json
import os
import ssl
import time
import urllib.error
import urllib.request
from pathlib import Path

STATE = Path(os.environ.get("LAKESPACE_LOCAL_DIR",
                            Path.home() / ".local/share/lakespace/prod-local"))
BASE = os.environ.get("LAKESPACE_QA_URL", "https://lakespace.localhost:8443")


class SqlError(RuntimeError):
    def __init__(self, sql: str, message: str):
        super().__init__(f"{message} :: {sql[:200]}")
        self.sql = sql
        self.message = message


class Client:
    def __init__(self, user: str = "admin", password_file: Path | None = None):
        self.context = ssl.create_default_context(cafile=str(STATE / "local-ca" / "ca.crt"))
        self.token: str | None = None
        password = (password_file or STATE / "admin-password").read_text().strip()
        body = self._call("POST", "/api/v1/auth/login",
                          {"username": user, "password": password})
        del password
        if body.get("status") != "AUTHENTICATED" or not body.get("access_token"):
            raise RuntimeError(f"sign-in did not authenticate: {body.get('status')}")
        self.token = body["access_token"]

    def _call(self, method: str, path: str, payload: dict | None = None,
              timeout: float = 600) -> dict | list:
        data = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(BASE + path, data=data, method=method)
        request.add_header("Content-Type", "application/json")
        request.add_header("X-LakeSpace-Client", "console")
        if self.token:
            request.add_header("Authorization", f"Bearer {self.token}")
        try:
            with urllib.request.urlopen(request, context=self.context, timeout=timeout) as r:
                text = r.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:500]
            raise RuntimeError(f"{method} {path} -> {exc.code}: {detail}") from None
        return json.loads(text) if text else {}

    def get(self, path: str) -> dict | list:
        return self._call("GET", path)

    def post(self, path: str, payload: dict) -> dict | list:
        return self._call("POST", path, payload)

    def delete(self, path: str) -> dict | list:
        return self._call("DELETE", path)

    def status(self, path: str) -> int:
        try:
            self._call("GET", path)
            return 200
        except RuntimeError as exc:
            text = str(exc)
            return int(text.split("-> ")[1].split(":")[0]) if "-> " in text else 0

    def sql(self, sql: str, *, max_rows: int = 10000, database: str | None = None,
            schema: str | None = None, confirm: bool = False) -> dict:
        """One statement (or one script); returns the last result or raises SqlError."""
        payload: dict = {"sql": sql, "max_rows": max_rows, "confirm_destructive": confirm}
        if database:
            payload["database"] = database
        if schema:
            payload["schema"] = schema
        results = self._call("POST", "/api/v1/query/execute", payload)
        assert isinstance(results, list) and results, results
        last = results[-1]
        if last.get("error") or last.get("status") in ("ERROR", "error", "FAILED"):
            raise SqlError(sql, str(last.get("error") or last.get("message") or last))
        return last

    def rows(self, sql: str, **kw) -> list[list]:
        result = self.sql(sql, **kw)
        rows = result.get("rows") or result.get("data") or []
        return [list(r.values()) if isinstance(r, dict) else list(r) for r in rows]

    def timed(self, sql: str, **kw) -> tuple[float, list[list]]:
        start = time.perf_counter()
        rows = self.rows(sql, **kw)
        return (time.perf_counter() - start) * 1000, rows
