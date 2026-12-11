"""Identity assertions (ADR-003 D3.4) and the shared vectors the gateway verifies.

``tests/fixtures/identity_assertion/vectors.json`` is the contract's test set
(docs/architecture/native-engine/IDENTITY_ASSERTION.md, "Tests both sides
run"). It is built here from a fixed, test-only key, so it is reproducible and
a drift between the signer and the fixture fails this file. The reference
checker below states the verification order for the vectors; the gateway's
``AssertionVerifier`` must reach the same outcome and reason for each.
Regenerate after an intended change with:

    UV_NO_SYNC=1 uv run python -m tests.unit.test_identity_assertion
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.sql_frontend.engine.assertion import (
    AUDIENCE,
    ISSUER,
    MAX_LIFETIME_SECONDS,
    TYPE,
    AssertionKey,
    AssertionRefused,
    authorization_header,
    sign_assertion,
    sign_jws,
)

VECTORS = Path(__file__).resolve().parents[1] / "fixtures" / "identity_assertion" / "vectors.json"

#: Test-only key material. Never used outside these vectors.
TEST_SEED = bytes(range(32))
OTHER_SEED = bytes(range(32, 64))
NOW = 1_800_000_600
#: Recent enough that an assertion issued before it has not yet expired.
GATEWAY_STARTED_AT = NOW - 30
CLAIMS = {
    "iss", "aud", "sub", "kind", "role", "scv", "sid", "iat", "exp", "jti", "purpose", "act",
}
ROLE_GRANTS = {
    "alice": ["ANALYST"],
    "bob": ["ANALYST"],
    "carol": ["ANALYST"],
    "task_worker": ["TASK_ROLE"],
    "other_worker": ["TASK_ROLE"],
    "lakespace_stream_writer": ["STREAM_WRITER"],
}
USERS = {
    "alice": {"enabled": True, "kind": "user"},
    "bob": {"enabled": False, "kind": "user"},
    "carol": {"enabled": True, "kind": "user"},
    "task_worker": {
        "enabled": True, "kind": "service", "purposes": ["task_worker_impersonation"],
    },
    "other_worker": {
        "enabled": True, "kind": "service", "purposes": ["task_worker_impersonation"],
    },
    "lakespace_stream_writer": {"enabled": True, "kind": "service", "purposes": ["stream_writer"]},
}
#: Role -> the users it may act as (``GRANT IMPERSONATE ON USER u TO ROLE r``).
IMPERSONATION_GRANTS = {"TASK_ROLE": ["alice", "bob", "lakespace_stream_writer"]}
ACT = {"sub": "alice", "role": "ANALYST", "task": "task:7"}
FEATURE_VIEW_ACT = {
    "sub": "alice", "role": "ANALYST",
    "work_ref": "feature_view:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0",
}
AUTOMATION_ACT = {
    "sub": "alice", "role": "ANALYST",
    "work_ref": "automation:3f0c9a2e8b7d4c1fa6e5d4c3b2a19087f6e5d4c3b2a1908f7e6d5c4b3a291807",
}


def _key(seed: bytes = TEST_SEED, kid: str = "test-2026-11") -> AssertionKey:
    return AssertionKey(kid, Ed25519PrivateKey.from_private_bytes(seed))


def _jti(n: int) -> str:
    return base64.urlsafe_b64encode(n.to_bytes(16, "big")).rstrip(b"=").decode()


def _claims(**overrides) -> dict:
    claims = {
        "iss": ISSUER, "aud": AUDIENCE, "sub": "alice", "kind": "user", "role": "ANALYST",
        "scv": 3, "sid": "session-1", "iat": NOW, "exp": NOW + 60, "jti": _jti(1),
    }
    claims.update(overrides)
    return {k: v for k, v in claims.items() if v is not None}


def _header(**overrides) -> dict:
    header = {"alg": "EdDSA", "typ": TYPE, "kid": "test-2026-11"}
    header.update(overrides)
    return header


def build_vectors() -> dict:
    key = _key()
    ok_user = sign_assertion(
        key, principal="alice", role="ANALYST", security_context_version=3,
        session="session-1", now=NOW, jti=_jti(1),
    )
    ok_service = sign_assertion(
        key, principal="task_worker", role="TASK_ROLE", security_context_version=1,
        session="task:run-7", kind="service", purpose="task_worker_impersonation",
        act=ACT, now=NOW, jti=_jti(2),
    )
    worker = {"sub": "task_worker", "kind": "service", "role": "TASK_ROLE",
              "purpose": "task_worker_impersonation", "sid": "task:run-7"}

    def acting(n: int, **overrides):
        claims = _claims(**{**worker, "act": ACT, "jti": _jti(n), **overrides})
        return sign_jws(key, _header(), claims)

    autopilot = {"sub": "alice", "role": "ANALYST", "work_ref": "autopilot:job-7",
                 "enrollment": "sales", "revision": "2"}
    raw = lambda header, claims: sign_jws(key, header, claims)  # noqa: E731
    cases = [
        ("valid_user", ok_user, "ok", None),
        ("valid_service", ok_service, "ok", None),
        ("replayed_jti", ok_user, "refused", "replayed"),  # verified after valid_user
        ("alg_not_eddsa", raw(_header(alg="HS256"), _claims(jti=_jti(3))), "refused", "bad_header"),
        ("typ_wrong", raw(_header(typ="JWT"), _claims(jti=_jti(4))), "refused", "bad_header"),
        ("unknown_kid", sign_jws(_key(kid="retired"), _header(kid="retired"), _claims(jti=_jti(5))),
         "refused", "unknown_kid"),
        ("wrong_key", sign_jws(_key(OTHER_SEED), _header(), _claims(jti=_jti(6))),
         "refused", "bad_signature"),
        ("wrong_audience", raw(_header(), _claims(aud="starrocks", jti=_jti(7))),
         "refused", "bad_claims"),
        ("expired", raw(_header(), _claims(iat=NOW - 120, exp=NOW - 60, jti=_jti(8))),
         "refused", "expired"),
        ("lifetime_over_60s", raw(_header(), _claims(exp=NOW + 61, jti=_jti(9))),
         "refused", "bad_lifetime"),
        ("issued_in_future", raw(_header(), _claims(iat=NOW + 30, exp=NOW + 60, jti=_jti(10))),
         "refused", "not_yet_valid"),
        ("issued_before_gateway_start",
         raw(_header(), _claims(iat=GATEWAY_STARTED_AT - 1, exp=GATEWAY_STARTED_AT + 59,
                                jti=_jti(11))),
         "refused", "before_start"),
        ("unknown_claim", raw(_header(), _claims(admin=True, jti=_jti(12))),
         "refused", "bad_claims"),
        ("empty_role", raw(_header(), _claims(role="", jti=_jti(13))), "refused", "bad_claims"),
        ("unknown_principal", raw(_header(), _claims(sub="mallory", jti=_jti(14))),
         "refused", "unknown_principal"),
        ("disabled_principal", raw(_header(), _claims(sub="bob", jti=_jti(15))),
         "refused", "unknown_principal"),
        ("role_not_granted", raw(_header(), _claims(role="ACCOUNTADMIN", jti=_jti(16))),
         "refused", "role_not_granted"),
        ("role_case_differs", raw(_header(), _claims(role="analyst", jti=_jti(17))),
         "refused", "role_not_granted"),
        ("service_without_purpose",
         raw(_header(), _claims(sub="task_worker", kind="service", role="TASK_ROLE",
                                jti=_jti(18))),
         "refused", "bad_purpose"),
        ("service_wrong_purpose",
         raw(_header(), _claims(sub="task_worker", kind="service", role="TASK_ROLE",
                                purpose="stream_writer", jti=_jti(19))),
         "refused", "bad_purpose"),
        ("user_with_purpose",
         raw(_header(), _claims(purpose="stream_writer", jti=_jti(20))), "refused", "bad_claims"),
        # A task worker acting as the task's owner (IDENTITY_ASSERTION.md).
        ("impersonation_replayed", ok_service, "refused", "replayed"),
        ("impersonation_without_act", acting(21, act=None), "refused", "bad_claims"),
        ("act_without_impersonation",
         acting(22, sub="lakespace_stream_writer", role="STREAM_WRITER", purpose="stream_writer"),
         "refused", "bad_claims"),
        ("act_on_a_user_assertion", raw(_header(), _claims(act=ACT, jti=_jti(23))),
         "refused", "bad_claims"),
        ("act_without_task", acting(24, act={"sub": "alice", "role": "ANALYST"}),
         "refused", "bad_claims"),
        ("act_with_empty_owner", acting(25, act={**ACT, "sub": ""}), "refused", "bad_claims"),
        ("impersonation_by_another_service", acting(26, sub="other_worker"),
         "refused", "bad_purpose"),
        ("impersonation_of_a_disabled_owner", acting(27, act={**ACT, "sub": "bob"}),
         "refused", "owner_unavailable"),
        ("impersonation_of_an_unknown_owner", acting(28, act={**ACT, "sub": "mallory"}),
         "refused", "owner_unavailable"),
        ("impersonation_of_a_service",
         acting(29, act={**ACT, "sub": "lakespace_stream_writer", "role": "STREAM_WRITER"}),
         "refused", "owner_unavailable"),
        ("impersonation_not_granted", acting(30, act={**ACT, "sub": "carol"}),
         "refused", "impersonation_not_granted"),
        ("impersonation_role_the_owner_lacks", acting(31, act={**ACT, "role": "ACCOUNTADMIN"}),
         "refused", "role_not_granted"),
        ("impersonation_with_a_role_the_service_lacks",
         acting(32, role="ANALYST"), "refused", "role_not_granted"),
        ("valid_autopilot_sandbox", sign_assertion(
            key, principal="task_worker", role="TASK_ROLE", security_context_version=2,
            session="autopilot-sandbox:job-7", kind="service", purpose="task_worker_impersonation",
            act={**autopilot, "work_ref": "autopilot-sandbox:job-7", "sandbox_database": "trial"},
            now=NOW, jti=_jti(39),
        ), "ok", None),
        ("sandbox_namespace_missing", acting(40, act={
            **autopilot, "work_ref": "autopilot-sandbox:job-7",
        }), "refused", "bad_claims"),
        ("valid_autopilot", sign_assertion(
            key, principal="task_worker", role="TASK_ROLE", security_context_version=1,
            session="autopilot:job-7", kind="service", purpose="task_worker_impersonation",
            act=autopilot, now=NOW, jti=_jti(35),
        ), "ok", None),
        ("autopilot_revoked_role", acting(36, act={**autopilot, "role": "ACCOUNTADMIN"}),
         "refused", "role_not_granted"),
        ("autopilot_unknown_kind", acting(37, act={**autopilot, "work_ref": "other:job-7"}),
         "refused", "bad_claims"),
        ("autopilot_disabled_principal", acting(38, act={**autopilot, "sub": "bob"}),
         "refused", "owner_unavailable"),
        ("act_work_not_a_task", acting(33, act={**ACT, "task": "automation:9"}),
         "refused", "bad_claims"),
        ("act_work_without_an_id", acting(34, act={**ACT, "task": "task:"}),
         "refused", "bad_claims"),
        # The scheduler's stream trigger check for a task (W5 R7): the gateway
        # confines the session to SHOW STREAMS.
        ("valid_stream_trigger_check",
         acting(41, act={**ACT, "check": "stream_trigger"}), "ok", None),
        ("stream_trigger_check_other_value",
         acting(42, act={**ACT, "check": "everything"}), "refused", "bad_claims"),
        ("stream_trigger_check_on_autopilot_work",
         acting(43, act={**autopilot, "check": "stream_trigger"}), "refused", "bad_claims"),
        # A scheduled Feature View build, run as the view's owner.
        ("valid_feature_view", acting(44, act=FEATURE_VIEW_ACT), "ok", None),
        ("feature_view_without_a_uuid", acting(45, act={
            **FEATURE_VIEW_ACT, "work_ref": "feature_view:churn",
        }), "refused", "bad_claims"),
        ("feature_view_in_task", acting(46, act={**ACT, "task": FEATURE_VIEW_ACT["work_ref"]}),
         "refused", "bad_claims"),
        # A Studio agent automation's scheduled run, as its owner (W5 R7).
        ("valid_automation", acting(47, act=AUTOMATION_ACT), "ok", None),
        ("automation_without_an_id", acting(48, act={
            **AUTOMATION_ACT, "work_ref": "automation:",
        }), "refused", "bad_claims"),
        ("automation_with_a_bad_id", acting(49, act={
            **AUTOMATION_ACT, "work_ref": "automation:a b",
        }), "refused", "bad_claims"),
        ("automation_in_task", acting(50, act={**ACT, "task": AUTOMATION_ACT["work_ref"]}),
         "refused", "bad_claims"),
    ]
    public = key.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return {
        "about": (
            "Shared identity assertion vectors (IDENTITY_ASSERTION.md). Test-only keys. "
            "Verify the cases in order with one replay cache; every refusal returns the "
            "same client error, and 'reason' is the audit reason."
        ),
        "public_keys": {"test-2026-11": base64.b64encode(public).decode()},
        "gateway_started_at": GATEWAY_STARTED_AT,
        "verify_at": NOW,
        "users": USERS,
        "role_grants": ROLE_GRANTS,
        "impersonation_grants": IMPERSONATION_GRANTS,
        "cases": [
            {"name": name, "token": token, "expect": expect, "reason": reason}
            for name, token, expect, reason in cases
        ],
    }


def _decode(part: str) -> dict:
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def reference_verify(token: str, vectors: dict, used: set[str]) -> str | None:
    """The contract's verification order; returns the refusal reason or ``None``."""
    head, body, signature = token.split(".")
    header = _decode(head)
    if set(header) != {"alg", "typ", "kid"} or header["alg"] != "EdDSA" or header["typ"] != TYPE:
        return "bad_header"
    if header["kid"] not in vectors["public_keys"]:
        return "unknown_kid"
    public = Ed25519PublicKey.from_public_bytes(
        base64.b64decode(vectors["public_keys"][header["kid"]])
    )
    try:
        public.verify(
            base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)),
            f"{head}.{body}".encode(),
        )
    except InvalidSignature:
        return "bad_signature"
    claims = _decode(body)
    required = CLAIMS - {"purpose", "act"}
    if not required <= set(claims) or not set(claims) <= CLAIMS:
        return "bad_claims"
    if claims["iss"] != ISSUER or claims["aud"] != AUDIENCE or not claims["role"]:
        return "bad_claims"
    if claims["kind"] == "user" and "purpose" in claims:
        return "bad_claims"
    acting = claims.get("purpose") == "task_worker_impersonation"
    if acting != ("act" in claims):
        return "bad_claims"
    act = claims.get("act")
    if act is not None:
        if not isinstance(act, dict) or not all(isinstance(v, str) and v for v in act.values()):
            return "bad_claims"
        if set(act) - {"check"} == {"sub", "role", "task"}:
            if not act["task"].startswith("task:") or act["task"] == "task:":
                return "bad_claims"
            if act.get("check", "stream_trigger") != "stream_trigger":
                return "bad_claims"
        elif set(act) == {"sub", "role", "work_ref"} and act["work_ref"].startswith(
            "automation:"
        ):
            automation = act["work_ref"].removeprefix("automation:")
            if not (1 <= len(automation) <= 64 and all(
                c.isascii() and (c.isalnum() or c == "-") for c in automation
            )):
                return "bad_claims"
        elif set(act) == {"sub", "role", "work_ref"}:
            view = act["work_ref"].removeprefix("feature_view:")
            compact = view.replace("-", "")
            if (view == act["work_ref"] or len(compact) != 32
                    or any(c not in "0123456789abcdef" for c in compact)
                    or (len(view) != 32 and [i for i, c in enumerate(view) if c == "-"]
                        != [8, 13, 18, 23])):
                return "bad_claims"
        elif set(act) - {"sandbox_database"} == {
            "sub", "role", "work_ref", "revision", "enrollment",
        }:
            revision = act["revision"]
            prefix, _, identifier = act["work_ref"].partition(":")
            kind = "autopilot-sandbox" if "sandbox_database" in act else "autopilot"
            if (prefix != kind or not identifier or any(c.isspace() for c in identifier)
                    or not revision.isascii() or not revision.isdecimal()
                    or revision.startswith("0") or len(revision) > 18):
                return "bad_claims"
        else:
            return "bad_claims"
    now, skew = vectors["verify_at"], 5
    if claims["exp"] - claims["iat"] > MAX_LIFETIME_SECONDS:
        return "bad_lifetime"
    if claims["iat"] > now + skew:
        return "not_yet_valid"
    if claims["exp"] <= now:
        return "expired"
    if claims["iat"] < vectors["gateway_started_at"]:
        return "before_start"
    if claims["jti"] in used:
        return "replayed"
    used.add(claims["jti"])
    user = vectors["users"].get(claims["sub"])
    if user is None or not user["enabled"] or user["kind"] != claims["kind"]:
        return "unknown_principal"
    if claims["kind"] == "service" and claims.get("purpose") not in user.get("purposes", []):
        return "bad_purpose"
    if act is not None and claims["sub"] != "task_worker":
        return "bad_purpose"
    if claims["role"] not in vectors["role_grants"].get(claims["sub"], []):  # exact match
        return "role_not_granted"
    if act is None:
        return None
    owner = vectors["users"].get(act["sub"])
    if owner is None or not owner["enabled"] or owner["kind"] != "user":
        return "owner_unavailable"
    if act["sub"] not in vectors["impersonation_grants"].get(claims["role"], []):
        return "impersonation_not_granted"
    if act["role"] not in vectors["role_grants"].get(act["sub"], []):
        return "role_not_granted"
    return None


def test_the_checked_in_vectors_are_what_the_signer_produces() -> None:
    assert json.loads(VECTORS.read_text(encoding="utf-8")) == build_vectors()


def test_each_vector_reaches_its_outcome_in_the_contract_order() -> None:
    vectors = json.loads(VECTORS.read_text(encoding="utf-8"))
    used: set[str] = set()
    for case in vectors["cases"]:
        reason = reference_verify(case["token"], vectors, used)
        assert (case["expect"], case["reason"]) == (
            "ok" if reason is None else "refused", reason
        ), case["name"]


def test_a_signed_assertion_carries_exactly_the_contract_claims() -> None:
    token = sign_assertion(
        _key(), principal="alice", role="ANALYST", security_context_version=2,
        session="s-9", now=NOW,
    )
    head, body, _ = token.split(".")
    assert _decode(head) == {"alg": "EdDSA", "typ": TYPE, "kid": "test-2026-11"}
    claims = _decode(body)
    assert set(claims) == CLAIMS - {"purpose", "act"}
    assert claims["exp"] - claims["iat"] == MAX_LIFETIME_SECONDS
    assert len(base64.urlsafe_b64decode(claims["jti"] + "==")) == 16
    second = sign_assertion(
        _key(), principal="alice", role="ANALYST", security_context_version=2,
        session="s-9", now=NOW,
    )
    assert _decode(second.split(".")[1])["jti"] != claims["jti"]  # single use
    assert authorization_header(token) == ("authorization", f"LakeSpace-Assertion {token}")


def test_the_syntax_analysis_service_signs_with_its_purpose_and_no_act() -> None:
    token = sign_assertion(
        _key(), principal="svc_syntax", role="syntax_analysis", security_context_version=1,
        session="syntax", kind="service", purpose="syntax_analysis", now=NOW,
    )
    claims = _decode(token.split(".")[1])
    assert (claims["sub"], claims["kind"], claims["purpose"]) == (
        "svc_syntax", "service", "syntax_analysis")
    assert "act" not in claims
    with pytest.raises(AssertionRefused):
        sign_assertion(
            _key(), principal="svc_syntax", role="syntax_analysis", security_context_version=1,
            session="syntax", kind="service", purpose="syntax_analysis", now=NOW,
            act={"sub": "alice", "role": "ANALYST", "task": "task:t"},
        )


@pytest.mark.parametrize(
    "overrides",
    [
        {"principal": ""},
        {"role": ""},
        {"session": ""},
        {"security_context_version": 0},
        {"security_context_version": True},
        {"kind": "service"},  # no purpose
        {"kind": "service", "purpose": "export"},  # not a configured purpose
        {"purpose": "stream_writer"},  # a user never names one
        # Acting as a task's owner: only the task worker, always with act.
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation"},
        {"kind": "service", "principal": "other_worker", "purpose": "task_worker_impersonation",
         "act": {"sub": "alice", "role": "ANALYST", "task": "task:t"}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {"sub": "alice", "role": "ANALYST"}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {"sub": "alice", "role": "ANALYST", "task": "pipe:t"}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {"sub": "alice", "role": "ANALYST", "task": "task:"}},
        # A Feature View build names one view by its UUID, in work_ref.
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {**FEATURE_VIEW_ACT, "work_ref": "feature_view:churn"}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {**FEATURE_VIEW_ACT, "work_ref": FEATURE_VIEW_ACT["work_ref"].upper()}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {**FEATURE_VIEW_ACT, "work_ref": "task:0f8e7d6c5b4a39281706f5e4d3c2b1a0"}},
        {"kind": "service", "principal": "task_worker", "purpose": "task_worker_impersonation",
         "act": {"sub": "alice", "role": "", "task": "t"}},
        {"kind": "service", "principal": "task_worker", "purpose": "stream_writer",
         "act": {"sub": "alice", "role": "ANALYST", "task": "t"}},
        {"act": {"sub": "alice", "role": "ANALYST", "task": "t"}},
        {"kind": "admin"},
        {"lifetime_seconds": 61},
        {"lifetime_seconds": 0},
    ],
)
def test_the_signer_refuses_what_the_gateway_would_refuse(overrides) -> None:
    options = {
        "principal": "alice", "role": "ANALYST", "security_context_version": 1,
        "session": "s-1",
    }
    options.update(overrides)
    with pytest.raises(AssertionRefused):
        sign_assertion(_key(), **options)


def test_the_key_never_prints_its_material() -> None:
    assert repr(_key()) == "AssertionKey(kid='test-2026-11')"


if __name__ == "__main__":
    VECTORS.parent.mkdir(parents=True, exist_ok=True)
    VECTORS.write_text(json.dumps(build_vectors(), indent=2) + "\n", encoding="utf-8")


# ── the deployment's signing key ──────────────────────────────────────


def _encoded(key: Ed25519PrivateKey) -> str:
    from cryptography.hazmat.primitives.serialization import NoEncryption, PrivateFormat

    raw = key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return base64.b64encode(raw).decode()


def test_the_signing_key_loads_from_its_settings(monkeypatch) -> None:
    from pydantic import SecretStr

    from app.core.config import settings
    from app.sql_frontend.engine.assertion import configured_assertion_key

    private = Ed25519PrivateKey.generate()
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_SIGNING_KEY", SecretStr(_encoded(private)))
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_KEY_ID", "lakespace-2026-12")
    key = configured_assertion_key()
    assert key.kid == "lakespace-2026-12"
    raw = Encoding.Raw, PublicFormat.Raw
    assert key.private_key.public_key().public_bytes(*raw) == private.public_key().public_bytes(
        *raw
    )
    assert _encoded(private) not in repr(key)


@pytest.mark.parametrize(
    "encoded, kid, setting",
    [
        ("", "k1", "LAKESPACE_ASSERTION_SIGNING_KEY"),
        ("not base64!", "k1", "LAKESPACE_ASSERTION_SIGNING_KEY"),
        (base64.b64encode(b"x" * 31).decode(), "k1", "LAKESPACE_ASSERTION_SIGNING_KEY"),
        (base64.b64encode(b"x" * 64).decode(), "k1", "LAKESPACE_ASSERTION_SIGNING_KEY"),
        (base64.b64encode(b"x" * 32).decode(), "", "LAKESPACE_ASSERTION_KEY_ID"),
        (base64.b64encode(b"x" * 32).decode(), "k 1", "LAKESPACE_ASSERTION_KEY_ID"),
        (base64.b64encode(b"x" * 32).decode(), "k" * 65, "LAKESPACE_ASSERTION_KEY_ID"),
    ],
)
def test_a_missing_or_malformed_signing_key_fails_closed(encoded, kid, setting) -> None:
    from app.common.secret_keys import MissingSecretError
    from app.sql_frontend.engine.assertion import load_assertion_key

    with pytest.raises(MissingSecretError) as refused:
        load_assertion_key(encoded, kid)
    assert setting in str(refused.value)
    if encoded:
        assert encoded not in str(refused.value)  # never the key material
