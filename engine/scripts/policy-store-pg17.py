"""Runs the gateway's policy store tests (lakespace-gateway tests/it/policy_store.rs)
against PostgreSQL 17 with the LakeSpace metadata schema.

Creates a disposable metadata deployment on the dedicated PG17 TLS fixture
(the one the metadata boundary tests use: LAKESPACE_TEST_METADATA_ADMIN_DSN and
LAKESPACE_TEST_METADATA_DISPOSABLE=acknowledged), bootstraps the logins, applies
every migration, activates a new epoch, runs the tests as the
lakespace_meta_engine login and removes the deployment again. No setting is
printed.

    cd backend
    uv run python ../engine/scripts/policy-store-pg17.py <lakespace-gateway it test binary>
"""

import asyncio
import os
import subprocess
import sys
from uuid import uuid4

sys.path.insert(0, os.getcwd())

from app.core.metadata_migrations import migrate  # noqa: E402
from tests.integration.test_metadata_bootstrap import disposable_environment  # noqa: E402

FILTER = "policy_store::"


def listed(binary: str) -> list[str]:
    out = subprocess.run(
        [binary, "--list", "--ignored", FILTER], check=True, capture_output=True, text=True
    ).stdout
    return [line for line in out.splitlines() if line.endswith(": test")]


async def main(binary: str) -> int:
    tests = listed(binary)
    if not tests:
        print("no policy store tests in", binary, file=sys.stderr)
        return 1
    async with disposable_environment() as env:
        await env.bootstrap()
        await migrate(env.role_config("lakespace_meta_migrator"), app_version="e" * 40)
        epoch = str(uuid4())
        await env.admin.execute(
            "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s, maintenance=false",
            (epoch,),
        )
        child = dict(
            os.environ,
            LAKESPACE_POLICY_STORE_TEST_DSN=env.role_config("lakespace_meta_engine").dsn,
            LAKESPACE_POLICY_STORE_TEST_ADMIN_DSN=os.environ["LAKESPACE_TEST_METADATA_ADMIN_DSN"],
            LAKESPACE_POLICY_STORE_TEST_EPOCH=epoch,
        )
        proc = await asyncio.create_subprocess_exec(
            binary, "--ignored", "--test-threads=1", FILTER, env=child
        )
        code = await proc.wait()
    print(f"{len(tests)} policy store tests, exit {code}")
    return code


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    sys.exit(asyncio.run(main(sys.argv[1])))
