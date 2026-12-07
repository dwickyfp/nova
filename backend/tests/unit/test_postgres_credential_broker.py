"""Only a gateway callback for this tenant and operation reaches the credential store."""

import base64
import time
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.modules.catalog.credential_broker import (
    AUDIENCE,
    ISSUER,
    OPERATION,
    TOKEN_TYPE,
    VendRefused,
    verify,
)


def signed_request(**changes):
    private = Ed25519PrivateKey.generate()
    keys = {"gateway": base64.b64encode(private.public_key().public_bytes_raw()).decode()}
    now = int(time.time())
    claims = {
        "iss": ISSUER, "aud": AUDIENCE, "op": OPERATION, "sub": "reader", "role": "analyst",
        "sid": "session-1", "scv": 1, "iat": now, "exp": now + 15, "tenant": "test",
        "jti": str(uuid4()), "connection": "sales", "connection_id": str(uuid4()),
        "endpoint_revision": 2, "host": "sales.example", "port": 5432, "database": "sales",
        "linked_database": "linked_sales", **changes,
    }
    return jwt.encode(claims, private, algorithm="EdDSA",
                      headers={"kid": "gateway", "typ": TOKEN_TYPE}), keys


def test_gateway_signature_binds_actor_and_destination():
    token, keys = signed_request()
    claims = verify(token, keys, "test")
    assert (claims.sub, claims.role, claims.host, claims.database) == (
        "reader", "analyst", "sales.example", "sales",
    )


@pytest.mark.parametrize("changes", [
    {"iss": "notebook"}, {"aud": "other"}, {"tenant": "other"}, {"op": "write"},
    {"database": "lakespace_control"}, {"exp": 0}, {"scv": 0}, {"endpoint_revision": 0},
])
def test_callbacks_for_another_workload_or_context_are_refused(changes):
    token, keys = signed_request(**changes)
    with pytest.raises(VendRefused):
        verify(token, keys, "test")


def test_another_signer_cannot_claim_gateway_identity():
    token, _ = signed_request()
    _, other_keys = signed_request()
    with pytest.raises(VendRefused):
        verify(token, other_keys, "test")
