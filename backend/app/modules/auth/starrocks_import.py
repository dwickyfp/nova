"""Import StarRocks users into the PG user store at the W5 cutover (ADR-003 D3.6).

StarRocks password hashes cannot be reused, so no password moves. Each user
arrives without a password and with ``must_change_password``: an
administrator sets a first password (or the user signs in another way the
store offers) before the user can sign in. The user's direct role grants and
one default role move; nothing else does.

    python -m app.modules.auth.starrocks_import export --out FILE
    python -m app.modules.auth.starrocks_import plan   --export FILE [--default-roles F]
                                                       [--service-principal NAME ...]
    python -m app.modules.auth.starrocks_import apply  --export FILE --actor NAME [...]
    python -m app.modules.auth.starrocks_import verify --export FILE --actor NAME [...]

``export`` reads StarRocks as root (``SHOW USERS``, the role edges and each
user's ``CURRENT_ROLE()`` under ``EXECUTE AS``) and writes the users file;
it holds names and roles, never a password or authentication detail. The
other commands read only that file, so they run again with the same result.

``plan`` maps every user or holds it with a reason, and writes nothing.
``apply`` creates each ready user in its own metadata transaction, as the
administrator ``--actor`` with ``ACCOUNTADMIN`` active. It only creates: a
user already in the store is left as it is, and reported when it differs, so
the import never removes, demotes or changes a user (``ACCOUNTADMIN``
included). ``verify`` reads each ready user back and compares it with the
export. ``--default-roles`` is a JSON object from user name to the role an
owner chose where StarRocks gives no single default role.

Each command prints a JSON report and exits 0 when its result passes
(``READY``, ``APPLIED``, ``VERIFIED``), 2 when it does not, and 1 on a
refusal. Reports name users, roles and reason codes, never a credential.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import uuid
from collections import Counter
from collections.abc import AsyncIterator, Callable, Collection
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.sql_frontend.engine.assertion import fold_role

#: What a users file says it is; another format is refused.
EXPORT_FORMAT = "lakespace-starrocks-users/1"
#: What a report says it is.
REPORT_FORMAT = "lakespace-user-import/1"

#: StarRocks' own administration roles. They govern the StarRocks cluster and
#: mean nothing in LakeSpace, so a grant of one is dropped and reported; dropping
#: it only narrows what the user may do.
SYSTEM_ROLES = frozenset({"root", "db_admin", "cluster_admin"})
#: Names the user store refuses as roles.
_RESERVED_ROLES = frozenset({"all", "none", "default"})
ACCOUNTADMIN = "accountadmin"

#: A metadata transaction as ``actor``, yielding the user store in it.
Transaction = Callable[[SecurityContext], AbstractAsyncContextManager[LakeSpaceUserRepository]]


class ImportRefused(ValueError):
    """An input this tool does not read: the whole run stops."""


@dataclass
class Finding:
    code: str
    detail: str

    def as_dict(self) -> dict[str, str]:
        return {"code": self.code, "detail": self.detail}


@dataclass
class PlannedUser:
    """One StarRocks identity and what the store gets for it."""

    source: str
    user: str
    status: str  # ready | held | skipped
    roles: list[str] = field(default_factory=list)
    default_role: str | None = None
    findings: list[Finding] = field(default_factory=list)
    info: list[Finding] = field(default_factory=list)

    def hold(self, code: str, detail: str) -> None:
        self.status = "held"
        self.findings.append(Finding(code, detail))

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"source": self.source, "user": self.user, "status": self.status}
        if self.roles:
            out["roles"] = self.roles
        if self.default_role:
            out["default_role"] = self.default_role
        if self.findings:
            out["findings"] = [f.as_dict() for f in self.findings]
        if self.info:
            out["info"] = [f.as_dict() for f in self.info]
        return out


# ── reading the inputs ───────────────────────────────────────────────


def read_export(path: Path) -> list[dict[str, Any]]:
    """The users of a users file; anything else in the file is refused."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ImportRefused(f"users file {path}: {type(error).__name__}") from None
    if not isinstance(data, dict) or data.get("format") != EXPORT_FORMAT:
        raise ImportRefused(f"users file {path}: not a {EXPORT_FORMAT} file")
    users = data.get("users")
    if not isinstance(users, list):
        raise ImportRefused(f"users file {path}: users must be a list")
    for i, entry in enumerate(users):
        if not (
            isinstance(entry, dict)
            and isinstance(entry.get("user"), str)
            and isinstance(entry.get("host", "%"), str)
            and _strings(entry.get("roles", []))
            and _strings(entry.get("default_roles", []))
        ):
            raise ImportRefused(f"users file {path}: entry {i} is not a user with string roles")
    return users


def read_default_roles(path: Path | None) -> dict[str, str]:
    """Owner choices of a default role, by user name."""
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ImportRefused(f"default roles file {path}: {type(error).__name__}") from None
    if not isinstance(data, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in data.items()
    ):
        raise ImportRefused(f"default roles file {path}: an object of user name to role")
    return data


def _strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(v, str) for v in value)


# ── plan ─────────────────────────────────────────────────────────────


def plan(
    users: list[dict[str, Any]],
    default_roles: dict[str, str],
    service_principals: Collection[str] = (),
) -> list[PlannedUser]:
    """Map each StarRocks identity to a store user, or hold it with a reason.

    ``service_principals`` are accounts LakeSpace's own services sign in with (the
    task worker, the stream writer). They are not users: W5 recreates them
    through the service principal and run grant mechanism, so they are
    skipped here.
    """
    hosts = Counter(entry["user"] for entry in users)
    services = {s.casefold() for s in service_principals if s}
    planned: list[PlannedUser] = []
    for entry in users:
        name, host = entry["user"], entry.get("host", "%")
        p = PlannedUser(source=f"{name}@{host}", user=name, status="ready")
        planned.append(p)
        if name.lower() == "root":
            p.status = "skipped"
            p.info.append(Finding("reserved_user", "root is StarRocks' own; LakeSpace has none"))
            continue
        if name.casefold() in services:
            p.status = "skipped"
            p.info.append(Finding(
                "service_principal",
                "a LakeSpace service account, recreated as a service principal, not a user",
            ))
            continue
        if name != name.strip() or not name or "," in name:
            p.hold("invalid_name", "the user store refuses this name")
            continue
        if hosts[name] > 1:
            p.hold(
                "host_collision",
                "the name has several StarRocks hosts; LakeSpace users have no host",
            )
            continue
        if host != "%":
            p.info.append(
                Finding("host_dropped", f"host {host} is not kept; LakeSpace users have none")
            )

        roles: set[str] = set()
        for raw in entry.get("roles", []):
            role = fold_role(raw.strip())
            if role in SYSTEM_ROLES:
                p.info.append(
                    Finding("system_role_dropped", f"{role} administers StarRocks itself")
                )
            elif not role or role in _RESERVED_ROLES or "," in role:
                p.hold("invalid_role", f"the user store refuses the role name {raw!r}")
            else:
                roles.add(role)
        if p.status == "held":
            continue
        if not roles:
            p.hold("no_role", "no role is left to sign in with")
            continue
        p.roles = sorted(roles)
        p.default_role = _default_role(p, entry, default_roles.get(name))
    return planned


def configured_service_principals() -> list[str]:
    """The accounts this deployment's services sign in with."""
    from app.core.config import settings

    return [n for n in (settings.WORKER_IMPERSONATION_USER, settings.STREAM_WRITER_USER) if n]


def _default_role(p: PlannedUser, entry: dict[str, Any], chosen: str | None) -> str | None:
    """Exactly one default role, or a hold: an ambiguous default fails closed."""
    if chosen is not None:
        role = fold_role(chosen.strip())
        if role not in p.roles:
            p.hold("default_role_not_held", f"the chosen default role {role} is not granted")
            return None
        p.info.append(Finding("default_role_chosen", "the owner chose the default role"))
        return role
    defaults = {fold_role(r.strip()) for r in entry.get("default_roles", [])} & set(p.roles)
    if len(defaults) == 1:
        return next(iter(defaults))
    if not defaults and len(p.roles) == 1:
        p.info.append(Finding("default_role_inferred", "the only role is the default"))
        return p.roles[0]
    if defaults:
        p.hold(
            "default_role_ambiguous",
            f"StarRocks makes {len(defaults)} roles default; LakeSpace activates one. "
            "Choose one in --default-roles",
        )
    else:
        p.hold("default_role_missing", "no default role; choose one in --default-roles")
    return None


# ── apply and verify ─────────────────────────────────────────────────


async def apply(planned: list[PlannedUser], transaction: Transaction, actor: SecurityContext
                ) -> list[dict[str, Any]]:
    """Create each ready user; a user already in the store is never changed.

    A user is granted only roles the policy store has (metadata 0069): a new
    user with a role the store lacks is held with ``role_not_in_store``, as
    the role migration plan creates the roles. The import never creates a role.
    """
    out: list[dict[str, Any]] = []
    for p in planned:
        row = p.as_dict()
        out.append(row)
        if p.status != "ready":
            continue
        try:
            async with transaction(actor) as users:
                existing = await users.user(p.user)
                if existing is None:
                    missing = sorted(set(p.roles) - await users.known_roles())
                    if missing:
                        row["status"] = "held"
                        row.setdefault("findings", []).append(Finding(
                            "role_not_in_store",
                            f"the policy store has no role {', '.join(missing)}; "
                            "apply the role migration plan first",
                        ).as_dict())
                        continue
                    await users.create_user(
                        p.user, roles=p.roles, default_role=p.default_role or "",
                        password=None, must_change_password=True,
                    )
                    row["status"] = "created"
                    continue
            differences = _differences(p, existing)
            row["status"] = "mismatch" if differences else "present"
            if differences:
                row["findings"] = [f.as_dict() for f in differences]
        except (LakeSpaceException, ValueError) as error:
            row["status"] = "error"
            row["error"] = type(error).__name__
    return out


async def verify(planned: list[PlannedUser], transaction: Transaction, actor: SecurityContext
                 ) -> list[dict[str, Any]]:
    """Read each ready user back and compare it with the export."""
    out: list[dict[str, Any]] = []
    for p in planned:
        row = p.as_dict()
        out.append(row)
        if p.status != "ready":
            continue
        try:
            async with transaction(actor) as users:
                stored = await users.user(p.user)
        except (LakeSpaceException, ValueError) as error:
            row["status"] = "error"
            row["error"] = type(error).__name__
            continue
        if stored is None:
            row["status"] = "missing"
            continue
        differences = _differences(p, stored)
        row["status"] = "mismatch" if differences else "verified"
        if differences:
            row["findings"] = [f.as_dict() for f in differences]
        if stored.get("has_password"):
            row.setdefault("info", []).append(
                Finding("password_set", "a password was set after the import").as_dict()
            )
    return out


def _differences(p: PlannedUser, stored: dict[str, Any]) -> list[Finding]:
    found: list[Finding] = []
    if sorted(stored.get("roles", [])) != p.roles:
        found.append(Finding("roles_differ", "the stored roles differ from the export"))
    if stored.get("default_role") != p.default_role:
        found.append(Finding("default_role_differs", "the stored default role differs"))
    return found


async def check_actor(transaction: Transaction, actor: SecurityContext) -> None:
    """The run's actor is a stored, unlocked user who holds ``accountadmin``.

    The audit trail then names a real administrator, not a name typed on the
    command line.
    """
    async with transaction(actor) as users:
        stored = await users.user(actor.principal)
    if not stored or stored.get("locked") or ACCOUNTADMIN not in stored.get("roles", []):
        raise ImportRefused(
            f"--actor {actor.principal} must be an unlocked user holding accountadmin"
        )


# ── reports ──────────────────────────────────────────────────────────

_PASS = {"plan": ("ready", "READY"), "apply": (None, "APPLIED"), "verify": ("verified", "VERIFIED")}


def report(kind: str, rows: list[dict[str, Any]]) -> tuple[dict[str, Any], bool]:
    """The report of one run, and whether it passes.

    A skipped user (``root``) passes; a held user never does, so the result
    names every user the owner still has to decide on.
    """
    want, label = _PASS[kind]
    passing = {"skipped", want} if want else {"skipped", "created", "present"}
    ok = all(row["status"] in passing for row in rows)
    counts = Counter(row["status"] for row in rows)
    holders = sorted(
        row["user"] for row in rows if ACCOUNTADMIN in row.get("roles", [])
    )
    return (
        {
            "format": REPORT_FORMAT,
            "kind": kind,
            "result": label if ok else "NOT_" + label,
            "counts": dict(sorted(counts.items())),
            "accountadmin_holders": holders,
            "users": rows,
        },
        ok,
    )


# ── export ───────────────────────────────────────────────────────────


async def export_users(list_users: Callable[[], Any]) -> dict[str, Any]:
    """The users file from StarRocks' own users and roles: names and roles only."""
    users = await list_users()
    return {
        "format": EXPORT_FORMAT,
        "users": [
            {
                "user": u["username"],
                "host": u.get("host", "%"),
                "roles": sorted(u.get("roles") or []),
                "default_roles": sorted(u.get("default_roles") or []),
            }
            for u in users
        ],
    }


# ── command line ─────────────────────────────────────────────────────


def _actor(name: str) -> SecurityContext:
    return SecurityContext(
        name, "ACCOUNTADMIN", session_id=f"user-import-{uuid.uuid4().hex[:16]}",
    )


async def _with_store(run: Callable[[Transaction], Any], *, read_only: bool) -> Any:
    from contextlib import asynccontextmanager

    from app.core.metadata_process import open_process_metadata

    database = await open_process_metadata("web")
    if database is None:
        raise ImportRefused("the metadata store did not start")

    @asynccontextmanager
    async def transaction(actor: SecurityContext) -> AsyncIterator[LakeSpaceUserRepository]:
        async with database.transaction(actor, read_only=read_only) as connection:
            yield LakeSpaceUserRepository(connection, actor)

    try:
        return await run(transaction)
    finally:
        await database.close()


async def _main(argv: list[str]) -> tuple[dict[str, Any], bool]:
    parser = argparse.ArgumentParser(prog="starrocks_import", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    exp = sub.add_parser("export")
    exp.add_argument("--out", type=Path, required=True)
    for command in ("plan", "apply", "verify"):
        p = sub.add_parser(command)
        p.add_argument("--export", type=Path, required=True)
        p.add_argument("--default-roles", type=Path)
        p.add_argument(
            "--service-principal", action="append", default=[], metavar="NAME",
            help="a service account to skip (default: the configured task worker "
                 "and stream writer accounts)",
        )
        if command != "plan":
            p.add_argument("--actor", required=True)
    args = parser.parse_args(argv)

    if args.command == "export":
        from app.modules.users.service import UserService

        data = await export_users(UserService().list_identities)
        # Owner-only from creation: the file names every user and role.
        fd = os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(json.dumps(data, indent=2) + "\n")
        return {"format": REPORT_FORMAT, "kind": "export", "result": "EXPORTED",
                "users": len(data["users"])}, True

    planned = plan(
        read_export(args.export), read_default_roles(args.default_roles),
        args.service_principal or configured_service_principals(),
    )
    if args.command == "plan":
        return report("plan", [p.as_dict() for p in planned])
    actor = _actor(args.actor)
    run = apply if args.command == "apply" else verify

    async def checked(transaction: Transaction) -> list[dict[str, Any]]:
        await check_actor(transaction, actor)
        return await run(planned, transaction, actor)

    rows = await _with_store(checked, read_only=args.command == "verify")
    return report(args.command, rows)


def main(argv: list[str] | None = None) -> int:
    try:
        result, ok = asyncio.run(_main(sys.argv[1:] if argv is None else argv))
    except ImportRefused as error:
        print(f"starrocks_import: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
