"""Gateway-only vend of a bound PostgreSQL read credential over TLS."""

from __future__ import annotations

import base64
import binascii
import time
from uuid import UUID

import jwt
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.common.audit import write_audit_log
from app.core.config import settings
from app.core.metadata_schema import metadata_database
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext

from .metadata_repository import catalog_transaction
from .postgres_binding import PostgresBinding

router = APIRouter()
ISSUER = "lakespace-gateway"
AUDIENCE = "lakespace-control/catalog/postgres-reader"
TOKEN_TYPE = "lakespace-service+jwt"
OPERATION = "vend_postgres_reader"


class Vend(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    iss: str
    aud: str
    op: str
    tenant: str = Field(min_length=1, max_length=128)
    sub: str = Field(min_length=1, max_length=128)
    role: str = Field(min_length=1, max_length=128)
    sid: str = Field(min_length=1, max_length=64)
    scv: int = Field(ge=1)
    iat: int
    exp: int
    jti: str = Field(min_length=32, max_length=36)
    connection: str = Field(pattern=r"^[a-zA-Z_][a-zA-Z0-9_]{0,127}$")
    connection_id: str = Field(max_length=36)
    endpoint_revision: int = Field(ge=1)
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535)
    database: str = Field(min_length=1, max_length=128)
    linked_database: str = Field(min_length=1, max_length=128)


class VendRefused(ValueError):
    pass


def verify(token: str, keys: dict[str, str], tenant: str) -> Vend:
    try:
        if not tenant or len(token) > 8192:
            raise VendRefused
        header = jwt.get_unverified_header(token)
        kid = header["kid"]
        if header != {"alg": "EdDSA", "typ": TOKEN_TYPE, "kid": kid}:
            raise VendRefused
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(keys[kid], validate=True))
        claims = Vend.model_validate(
            jwt.decode(
                token,
                key,
                algorithms=["EdDSA"],
                audience=AUDIENCE,
                issuer=ISSUER,
                leeway=5,
                options={"strict_aud": True},
            )
        )
        if (
            claims.op != OPERATION
            or claims.tenant != tenant
            or claims.exp <= time.time()
            or claims.database.casefold() == metadata_database()
            or not 0 < claims.exp - claims.iat <= 60
        ):
            raise VendRefused
        UUID(claims.jti)
        UUID(claims.connection_id)
        return claims
    except (
        jwt.InvalidTokenError,
        KeyError,
        TypeError,
        ValueError,
        binascii.Error,
        ValidationError,
    ):
        raise VendRefused from None


async def audit(claim: Vend | None, status: str) -> None:
    await write_audit_log(
        event_type="CATALOG",
        action="VEND_POSTGRES_READER",
        status=status,
        object_type="CATALOG_CONNECTION",
        object_name=claim.connection_id if claim else "-",
        user_name=claim.sub if claim else "",
        active_role=claim.role if claim else None,
        session_id=claim.sid if claim else None,
        security_context_version=claim.scv if claim else None,
        database_name=claim.linked_database if claim else None,
    )


@router.post("/postgres-reader", include_in_schema=False)
async def vend_postgres_reader(request: Request) -> Response:
    claim: Vend | None = None
    try:
        if request.url.scheme != "https":
            raise VendRefused
        scheme, _, token = request.headers.get("Authorization", "").partition(" ")
        if scheme != "Bearer":
            raise VendRefused
        claim = verify(token, settings.LAKESPACE_GATEWAY_CALLBACK_KEYS, settings.LAKESPACE_TENANT)
        actor = SecurityContext(
            principal=claim.sub,
            active_role=claim.role,
            session_id=claim.sid,
            security_context_version=claim.scv,
        )
        redis = session_store._redis
        if redis is None or not await redis.set(
            f"lakespace:postgres-reader:spent:{UUID(claim.jti)}",
            "1",
            nx=True,
            ex=65,
        ):
            raise VendRefused
        binding = PostgresBinding(
            UUID(claim.connection_id),
            claim.endpoint_revision,
            claim.host,
            claim.port,
            claim.database,
        )
        async with catalog_transaction(actor, read_only=True) as repo:
            credentials = await repo.gateway_read_credentials(claim.connection, binding)
        if not credentials:
            raise VendRefused
    except (VendRefused, ValueError):
        await audit(claim, "DENIED")
        raise HTTPException(403, "PostgreSQL credential request refused") from None
    except Exception:
        await audit(claim, "ERROR")
        raise HTTPException(503, "PostgreSQL credential service unavailable") from None
    await audit(claim, "SUCCESS")
    username, password = (value.encode() for value in credentials)
    return Response(
        len(username).to_bytes(4, "big") + username + password,
        media_type="application/octet-stream",
        headers={"Cache-Control": "no-store"},
    )
