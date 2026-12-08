"""A real gateway for unit tests whose logic asks the engine to analyse SQL.

Semantic views, ontology, Dataviz metrics, Newsroom, query guards and stage
loads read the structure of SQL and expressions from the gateway
(``app.sql_frontend.engine.syntax``), as the syntax analysis service
``svc_syntax``. Those tests carry the ``requires_gateway`` marker. The CI
job "LakeSpace gateway end to end" runs them with ``-m requires_gateway`` and
names the built binary in ``LAKESPACE_GATEWAY_BIN``; the plain unit run leaves
them out (see ``conftest.py``).

The gateway runs on loopback for the whole session with the syntax analysis
principal and one plain user that analyses statements for the caller-session
fake (``caller_session_fake.py``): their roles hold no grant, so they may
analyse SQL and read nothing. Sessions open by identity assertion with a key
made for this run.
"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)

from tests.unit.caller_session_fake import gateway_users

MARKER = "requires_gateway"
KEY_ID = "unit-syntax"


def use_loopback_defaults() -> None:
    """Point the engine at a loopback gateway nothing listens on, unless configured.

    LakeSpace is the only engine and some modules build it when imported, so a
    test run needs a gateway location and an assertion key even where no test
    reaches the gateway.
    """
    from pydantic import SecretStr

    from app.core.config import settings

    if not settings.LAKESPACE_GATEWAY_LOCATION:
        settings.LAKESPACE_GATEWAY_LOCATION = "grpc://127.0.0.1:1"
    if not settings.LAKESPACE_ASSERTION_SIGNING_KEY.get_secret_value():
        raw = Ed25519PrivateKey.generate().private_bytes(
            Encoding.Raw, PrivateFormat.Raw, NoEncryption()
        )
        settings.LAKESPACE_ASSERTION_SIGNING_KEY = SecretStr(base64.b64encode(raw).decode())
    if not settings.LAKESPACE_ASSERTION_KEY_ID:
        settings.LAKESPACE_ASSERTION_KEY_ID = "unit-test"


def gateway_binary() -> Path | None:
    configured = os.environ.get("LAKESPACE_GATEWAY_BIN")
    return Path(configured) if configured else None


@contextmanager
def syntax_gateway(binary: Path) -> Iterator[tuple[str, str]]:
    """Run the gateway; yield its address and the signing key (base64, raw)."""
    from app.core.config import settings

    if not os.access(binary, os.X_OK):
        raise RuntimeError(f"LAKESPACE_GATEWAY_BIN is not an executable: {binary}")
    key = Ed25519PrivateKey.generate()
    public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    private = key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    principal = settings.LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL
    role = settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE
    caller_users, caller_roles = gateway_users()
    config = {
        "listen": "127.0.0.1:0",
        "tables": [],
        "assertion_keys": {KEY_ID: base64.b64encode(public).decode()},
        "users": [
            {"name": principal, "kind": "service", "purposes": ["syntax_analysis"],
             "roles": [role]},
            *caller_users,
        ],
        "roles": [{"name": role, "grants": []}, *caller_roles],
    }
    with tempfile.TemporaryDirectory(prefix="lakespace-unit-gateway-") as directory:
        path = Path(directory) / "gateway.json"
        path.touch(mode=0o600)
        path.write_text(json.dumps(config))
        log_dir = os.environ.get("LAKESPACE_GATEWAY_LOG_DIR")
        log_path = Path(log_dir or directory) / "unit-syntax-gateway.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("w") as log:
            process = subprocess.Popen(
                [str(binary), "--config", str(path)],
                stdout=subprocess.PIPE, stderr=log, text=True,
            )
            try:
                startup = []
                while True:
                    line = process.stdout.readline() if process.stdout else ""
                    startup.append(line)
                    if line.startswith("lakespace-gateway listening on "):
                        address = line.strip().rsplit(" ", 1)[-1]
                        break
                    if not line:
                        log.flush()
                        tail = log_path.read_text().strip().splitlines()[-5:]
                        raise RuntimeError(
                            "\n".join(["".join(startup).strip(), *tail]).strip()
                            or "lakespace-gateway exited before listening"
                        )
                yield address, base64.b64encode(private).decode()
            finally:
                process.terminate()
                process.wait(timeout=10)
