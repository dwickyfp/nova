"""Create the first ``accountadmin`` in the PG user store (W5 step 4, before the user import).

The user import runs as a stored, unlocked ``accountadmin``, so an empty store
needs one first. This command creates it:

    python -m app.modules.auth.first_admin --user NAME --password-out FILE

- It refuses while another unlocked user holds ``accountadmin``. From then on
  administrators manage users through the normal flows.
- The user gets ``accountadmin`` as its only and default role and a random
  temporary password that must be changed at the first sign-in. The password
  never appears in arguments, output or logs. It is written to
  ``--password-out``, a new file readable by its owner only. Hand it over and
  delete it.
- A rerun for the same user changes nothing and writes no file. It reports
  ``present`` and never resets the password.

The creation is audited like any user creation, with the new administrator
as the actor. The command prints a JSON report and exits 0 when the user is
created or present, and 1 on a refusal.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import secrets
import sys
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager
from pathlib import Path
from typing import Any

from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import LakeSpaceUserRepository

REPORT_FORMAT = "lakespace-first-admin/1"
ROLE = "accountadmin"

Transaction = Callable[[SecurityContext], AbstractAsyncContextManager[LakeSpaceUserRepository]]


class FirstAdminRefused(Exception):
    """The command cannot create the administrator; nothing was written."""


def _actor(name: str) -> SecurityContext:
    return SecurityContext(name, "ACCOUNTADMIN", session_id="lakespace-first-admin")


def _write_secret(path: Path, password: str) -> None:
    # O_EXCL: never overwrite a file, never follow one an attacker placed.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(password + "\n")


def generate_password() -> str:
    """A random first password the user store accepts.

    ``token_urlsafe(24)`` is 32 characters; about one in 230 has no digit,
    which the password rule refuses, so such a draw is drawn again.
    """
    while True:
        password = secrets.token_urlsafe(24)
        if any(character.isdigit() for character in password):
            return password


async def create_first_admin(
    name: str, password_out: Path, transaction: Transaction,
) -> dict[str, Any]:
    """Create ``name`` as the first ``accountadmin``, or report it present."""
    if not name or name != name.strip() or "," in name or name.lower() == "root":
        raise FirstAdminRefused(f"{name!r} is not a user name the store accepts")
    actor = _actor(name)
    async with transaction(actor) as users:
        existing = await users.user(name)
        if existing is not None:
            if ROLE in existing["roles"] and not existing["locked"]:
                return {"user": name, "status": "present"}
            raise FirstAdminRefused(
                f"{name} exists without an unlocked {ROLE}; use the administration flows"
            )
        holders = await users.accountadmin_holders()
        if holders:
            raise FirstAdminRefused(
                f"{ROLE} is already held ({', '.join(holders)}); use the administration flows"
            )
        if password_out.exists():
            raise FirstAdminRefused(f"{password_out} exists; name a new file")
        password = generate_password()
        await users.create_user(
            name, roles=[ROLE], default_role=ROLE, password=password,
            must_change_password=True,
        )
        # Written inside the transaction: if the file cannot be written, the
        # user is not created and nobody is left without a way in.
        _write_secret(password_out, password)
    return {"user": name, "status": "created", "password_file": str(password_out)}


async def _with_store(run: Callable[[Transaction], Any]) -> Any:
    from contextlib import asynccontextmanager

    from app.core.metadata_process import open_process_metadata

    database = await open_process_metadata("web")
    if database is None:
        raise FirstAdminRefused("the metadata store did not start")

    @asynccontextmanager
    async def transaction(actor: SecurityContext) -> AsyncIterator[LakeSpaceUserRepository]:
        async with database.transaction(actor) as connection:
            yield LakeSpaceUserRepository(connection, actor)

    try:
        return await run(transaction)
    finally:
        await database.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="first_admin", description=__doc__.split("\n")[0])
    parser.add_argument("--user", required=True)
    parser.add_argument("--password-out", type=Path, required=True,
                        help="a new file that receives the temporary password (mode 600)")
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    try:
        row = asyncio.run(_with_store(
            lambda transaction: create_first_admin(args.user, args.password_out, transaction)
        ))
    except FirstAdminRefused as error:
        print(f"first_admin: {error}", file=sys.stderr)
        return 1
    print(json.dumps({"format": REPORT_FORMAT, **row}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
