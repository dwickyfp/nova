"""Identity assertions: how LakeSpace opens a gateway session without a password.

The contract is docs/architecture/native-engine/IDENTITY_ASSERTION.md
(ADR-003 D3.4). The app signs a short-lived compact JWS (Ed25519) that names
one principal, its one active role, the LakeSpace session's security context
version and the session; the LakeSpace gateway verifies it before it opens a
session. The LakeSpace implementation of the Engine Port, selected with
``LAKESPACE_ENGINE=lakespace`` (``selection.py``), is the one caller that signs;
StarRocks stays the default engine until the W5 cutover.

An assertion never carries a password or any other credential, and the
signing key never leaves LakeSpace's app processes.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import secrets
import time
from dataclasses import dataclass
from typing import Literal

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.common.secret_keys import MissingSecretError
from app.sql_frontend.engine.port import SERVICE_PURPOSES

ISSUER = "lakespace-app"
AUDIENCE = "lakespace-gateway"
TYPE = "lakespace-assertion+jwt"
#: The gateway refuses a longer lifetime.
MAX_LIFETIME_SECONDS = 60
#: The purpose of the syntax analysis service (W5 R11), which exists on the
#: gateway only: its sessions may ask only for analysis that reads nothing.
SYNTAX_ANALYSIS = "syntax_analysis"
#: The purpose of the AI Search service (W5 R1), which exists on the gateway
#: only: it builds and reads the search projections the app owns.
AI_SEARCH = "ai_search"
#: The purpose of the monitoring service, which exists on the gateway only:
#: its sessions may read the gateway's metrics and nothing else.
MONITORING = "monitoring"
#: The purposes a service assertion may name.
GATEWAY_SERVICE_PURPOSES = SERVICE_PURPOSES | {SYNTAX_ANALYSIS, AI_SEARCH, MONITORING}
#: The purpose under which a service acts as a task's owner.
TASK_WORKER_IMPERSONATION = "task_worker_impersonation"
#: The only service principal the gateway lets act as a task's owner.
TASK_WORKER = "task_worker"
#: The prefix of a task's work reference in ``act.task``.
TASK_WORK = "task:"
#: ``act.check`` of the scheduler's stream trigger check for a task (W5 R7):
#: the gateway confines that session to ``SHOW STREAMS``.
STREAM_TRIGGER_CHECK = "stream_trigger"
#: The prefix of a scheduled Feature View build's ``act.work_ref``, followed by
#: the view's UUID; the gateway admits only that view's build statements.
FEATURE_VIEW_WORK = "feature_view:"
_FEATURE_VIEW_ID = re.compile(
    r"[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)
#: The prefix of a Studio agent automation's ``act.work_ref``, followed by its
#: ID (a UUID or a SHA-256 hex digest): 1 to 64 ASCII letters, digits or ``-``.
AUTOMATION_WORK = "automation:"
_AUTOMATION_ID = re.compile(r"[A-Za-z0-9-]{1,64}")


def automation_work(work: str) -> bool:
    """Whether ``work`` is ``automation:<id>`` as the gateway reads it."""
    automation = work.removeprefix(AUTOMATION_WORK)
    return automation != work and _AUTOMATION_ID.fullmatch(automation) is not None


def feature_view_work(work: str) -> bool:
    """Whether ``work`` is ``feature_view:<uuid>``, lower-case, as the gateway reads it."""
    view = work.removeprefix(FEATURE_VIEW_WORK)
    return view != work and _FEATURE_VIEW_ID.fullmatch(view) is not None

Kind = Literal["user", "service"]


def fold_role(role: str) -> str:
    """A role name as LakeSpace stores it: lowercase (ADR-002 Q1).

    LakeSpace folds unquoted names to lowercase and role names are never quoted,
    so a LakeSpace session asserts the folded name; the policy engine compares
    names exactly.
    """
    return role.lower()


class AssertionRefused(ValueError):
    """The identity cannot be asserted; nothing was signed."""


@dataclass(frozen=True)
class AssertionKey:
    """The deployment's signing key and the ``kid`` the gateway knows it by."""

    kid: str
    private_key: Ed25519PrivateKey

    def __repr__(self) -> str:  # never the key material
        return f"AssertionKey(kid={self.kid!r})"


#: A ``kid`` is a short label: it travels in every assertion header and in
#: the gateway's audit records.
_KID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def load_assertion_key(encoded: str, kid: str) -> AssertionKey:
    """The deployment's signing key from its settings; fails closed.

    ``encoded`` is the standard base64 of the raw 32-byte Ed25519 private
    key, the form the gateway's ``assertion_keys`` uses for public keys.
    Errors name the setting, never its value.
    """
    if not kid or not _KID.fullmatch(kid):
        raise MissingSecretError(
            "LAKESPACE_ASSERTION_KEY_ID is not set or is not a short label "
            "(letters, digits, '.', '_' or '-')."
        )
    try:
        raw = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raw = b""
    if len(raw) != 32:
        raise MissingSecretError(
            "LAKESPACE_ASSERTION_SIGNING_KEY is not set or is not the base64 of a "
            "32-byte Ed25519 private key."
        )
    return AssertionKey(kid, Ed25519PrivateKey.from_private_bytes(raw))


def configured_assertion_key() -> AssertionKey:
    """The signing key in this process's settings (see ``load_assertion_key``).

    Rotation: the gateway adds the new public key first, the app then switches
    both settings to the new key and ``kid``, and the old public key is removed
    after the longest assertion lifetime has passed.
    """
    from app.core.config import settings

    return load_assertion_key(
        settings.LAKESPACE_ASSERTION_SIGNING_KEY.get_secret_value(),
        settings.LAKESPACE_ASSERTION_KEY_ID,
    )


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _json(value: dict) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")


def sign_jws(key: AssertionKey, header: dict, claims: dict) -> str:
    """Sign ``claims`` under ``header`` as a compact JWS, with no claim checks.

    For ``sign_assertion`` and for building refusal test vectors only.
    """
    signing_input = f"{_b64url(_json(header))}.{_b64url(_json(claims))}"
    signature = key.private_key.sign(signing_input.encode("ascii"))
    return f"{signing_input}.{_b64url(signature)}"


def sign_assertion(
    key: AssertionKey,
    *,
    principal: str,
    role: str,
    security_context_version: int,
    session: str,
    kind: Kind = "user",
    purpose: str | None = None,
    act: dict[str, str] | None = None,
    lifetime_seconds: int = MAX_LIFETIME_SECONDS,
    now: int | None = None,
    jti: str | None = None,
) -> str:
    """A compact JWS asserting one principal with exactly one active role.

    Fails closed (``AssertionRefused``) on anything the gateway would refuse,
    so a bad identity is never put on the wire: an empty principal, role or
    session, a security context version below 1, a service principal without
    a known purpose, a user with one, or a lifetime over 60 seconds.

    ``act`` names the owner and role, together with the task, the Feature
    View build, the Studio agent automation or the Autopilot job and its
    enrollment revision. It is signed only by the
    ``task_worker`` service for ``task_worker_impersonation``, and that
    purpose always carries it.
    """
    if not key.kid:
        raise AssertionRefused("the signing key has no kid")
    if not principal or not role or not session:
        raise AssertionRefused("an assertion names a principal, exactly one role and a session")
    if type(security_context_version) is not int or security_context_version < 1:
        raise AssertionRefused("the security context version must be a positive integer")
    if kind == "service":
        if purpose not in GATEWAY_SERVICE_PURPOSES:
            raise AssertionRefused("a service assertion names a configured purpose")
    elif kind == "user":
        if purpose is not None:
            raise AssertionRefused("only a service assertion names a purpose")
    else:
        raise AssertionRefused("kind is user or service")
    if (purpose == TASK_WORKER_IMPERSONATION) != (act is not None):
        raise AssertionRefused("task_worker_impersonation and act go together")
    if act is not None:
        if principal != TASK_WORKER:
            raise AssertionRefused("only the task worker acts as a task's owner")
        if not all(isinstance(value, str) and value for value in act.values()):
            raise AssertionRefused("act requires nonempty strings")
        if set(act) - {"check"} == {"sub", "role", "task"}:
            if not act["task"].startswith(TASK_WORK) or act["task"] == TASK_WORK:
                raise AssertionRefused("act names task work as task:<id>")
            if act.get("check", STREAM_TRIGGER_CHECK) != STREAM_TRIGGER_CHECK:
                raise AssertionRefused("act.check names the stream trigger check")
        elif set(act) == {"sub", "role", "work_ref"}:
            if not (feature_view_work(act["work_ref"]) or automation_work(act["work_ref"])):
                raise AssertionRefused(
                    "act names a Feature View build as feature_view:<uuid> "
                    "or an automation as automation:<id>"
                )
        elif set(act) - {"sandbox_database"} == {
            "sub", "role", "work_ref", "enrollment", "revision",
        }:
            prefix = "autopilot-sandbox:" if "sandbox_database" in act else "autopilot:"
            work = act["work_ref"].removeprefix(prefix)
            revision = act["revision"]
            if (work == act["work_ref"] or not work or any(c.isspace() for c in work)
                    or not revision.isascii() or not revision.isdecimal()
                    or revision.startswith("0") or len(revision) > 18):
                raise AssertionRefused("act requires a bound Autopilot job")
        else:
            raise AssertionRefused(
                "act requires a task, a Feature View build, an automation or an enrolled "
                "Autopilot job"
            )
    if type(lifetime_seconds) is not int or not 1 <= lifetime_seconds <= MAX_LIFETIME_SECONDS:
        raise AssertionRefused("an assertion lives at most 60 seconds")

    issued = int(time.time()) if now is None else now
    claims: dict[str, object] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": principal,
        "kind": kind,
        "role": role,
        "scv": security_context_version,
        "sid": session,
        "iat": issued,
        "exp": issued + lifetime_seconds,
        "jti": jti if jti is not None else _b64url(secrets.token_bytes(16)),
    }
    if purpose is not None:
        claims["purpose"] = purpose
    if act is not None:
        claims["act"] = dict(act)
    return sign_jws(key, {"alg": "EdDSA", "typ": TYPE, "kid": key.kid}, claims)


def authorization_header(assertion: str) -> tuple[str, str]:
    """The Flight SQL handshake header that carries an assertion."""
    return ("authorization", f"LakeSpace-Assertion {assertion}")
