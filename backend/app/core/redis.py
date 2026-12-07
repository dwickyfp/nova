"""Redis-backed session store. Stores encrypted DB passwords per session."""

import uuid
from collections.abc import Mapping
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

import redis.asyncio as aioredis
from redis.typing import EncodableT, FieldT

from app.core import legacy_redis_keys
from app.core.config import settings
from app.core.exceptions import SessionExpiredError

console_device: ContextVar[str] = ContextVar("console_device", default="Console session")

SESSION_PREFIX = "lakespace:session:"
#: Worksheet session state (settings and user variables) per sign-in session:
#: one hash per session, one field per worksheet file. Values are encrypted by
#: their owner (``app.modules.query.worksheet_session``).
WORKSHEET_SESSION_PREFIX = "lakespace:worksheet_session:"
#: Files uploaded to the Astro panel and not sent yet (A7): one hash per sign-in
#: session, one field per upload, kept for an hour. Values are encrypted by
#: their owner (``app.modules.assistant.uploads``) and taken once on send.
ASSISTANT_UPLOAD_PREFIX = "lakespace:assistant_upload:"

# Session existence, membership, revision and TTL change in one Redis operation.
# A concurrent logout must never leave a new partial session behind.
_SWITCH_ROLE = """
if not redis.call('HGET', KEYS[1], 'username') then return -1 end
local roles = redis.call('HGET', KEYS[1], 'assigned_roles')
if not roles or roles == '' then roles = redis.call('HGET', KEYS[1], 'roles') or '' end
local assigned = false
for role in string.gmatch(roles, '[^,]+') do
    if role == ARGV[1] then assigned = true end
end
if not assigned then return -2 end
local revision = redis.call('HGET', KEYS[1], 'security_context_version') or '1'
if not string.match(revision, '^[1-9]%d*$') then return -3 end
if tonumber(revision) >= 9007199254740991 then return -3 end
if redis.call('HEXISTS', KEYS[1], 'security_context_version') == 0 then
    redis.call('HSET', KEYS[1], 'security_context_version', '1')
end
redis.call('HINCRBY', KEYS[1], 'security_context_version', 1)
redis.call('HSET', KEYS[1], 'active_role', ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return redis.call('HGET', KEYS[1], 'security_context_version')
"""


class SessionStore:
    """Redis session store for authenticated user sessions.

    Each session stores:
    - username: StarRocks user
    - encrypted_password: Fernet-encrypted DB password on StarRocks; empty on
      the gateway engine, which signs callers in by identity assertion
    - roles: comma-separated StarRocks roles
    """

    def __init__(self):
        self._redis: aioredis.Redis | None = None

    async def init(self) -> None:
        """Initialize Redis connection. Call once at startup."""
        self._redis = aioredis.from_url(settings.REDIS_URL, decode_responses=True)

    async def close(self) -> None:
        """Close Redis connection. Call at shutdown."""
        if self._redis:
            await self._redis.aclose()
            self._redis = None

    async def credential_epoch(self, username: str) -> str:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        value = await self._redis.get(f"lakespace:session_epoch:{username}")
        return value.decode() if isinstance(value, bytes) else value or "0"

    async def begin_password_reset(self, username: str) -> str:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        token = uuid.uuid4().hex
        await self._redis.set(f"lakespace:session_epoch:{username}", f"pending:{token}")
        return token

    async def finish_password_reset(self, username: str, token: str) -> None:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        result = await self._redis.eval(
            "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end "
            "redis.call('SET',KEYS[1],ARGV[2]); return 1",
            1, f"lakespace:session_epoch:{username}", f"pending:{token}", token,
        )
        if not result:
            raise RuntimeError("A newer password reset has started")

    async def create(
        self,
        username: str,
        encrypted_password: str,
        roles: list[str],
        *,
        default_role: str | None = None,
        active_role: str | None = None,
        credential_epoch: str | None = None,
    ) -> str:
        """Create a new session. Returns session_id (UUID)."""
        if not self._redis:
            raise RuntimeError("SessionStore not initialized. Call init() first.")

        if credential_epoch is not None and (
            credential_epoch.startswith("pending:")
            or credential_epoch != await self.credential_epoch(username)
        ):
            raise SessionExpiredError()
        session_id = str(uuid.uuid4())
        if not default_role or default_role not in roles:
            raise ValueError("A valid explicit default role is required")
        if not active_role or active_role not in roles:
            raise ValueError("A valid active role is required")
        data: Mapping[FieldT, EncodableT] = {
            "username": username,
            "encrypted_password": encrypted_password,
            "roles": ",".join(roles),
            "assigned_roles": ",".join(roles),
            "default_role": default_role or "",
            "active_role": active_role or "",
            "security_context_version": "1",
            "credential_epoch": credential_epoch or "0",
            "device_label": console_device.get(),
            # Shown as "signed in 2 h ago" on the phone Menu (frame P12).
            "signed_in_at": datetime.now(UTC).isoformat(timespec="seconds"),
        }
        key = f"{SESSION_PREFIX}{session_id}"
        await self._redis.hset(key, mapping=data)
        await self._redis.expire(key, settings.SESSION_TTL_SECONDS)
        return session_id

    async def get(self, session_id: str) -> dict | None:
        """Retrieve session data. Returns None if expired or missing."""
        if not self._redis:
            return None

        key = f"{SESSION_PREFIX}{session_id}"
        raw = await self._redis.hgetall(key)
        if not raw:
            await legacy_redis_keys.adopt(self._redis, key)
            raw = await self._redis.hgetall(key)
        if not raw:
            return None
        data: dict[str, Any] = {
            key.decode() if isinstance(key, bytes) else key: value.decode()
            if isinstance(value, bytes)
            else value
            for key, value in raw.items()
        }
        if not data.get("username") or (
            data.get("credential_epoch", "0") != await self.credential_epoch(data["username"])
        ):
            return None
        roles_value = data.get("assigned_roles") or data.get("roles", "")
        data["roles"] = roles_value.split(",") if roles_value else []
        data["assigned_roles"] = list(data["roles"])
        data["default_role"] = data.get("default_role") or None
        data["active_role"] = data.get("active_role") or None
        data["security_context_version"] = int(data.get("security_context_version") or 1)
        return data

    async def set_active_role(self, session_id: str, active_role: str) -> int:
        """Commit a verified active role and advance the security boundary."""
        if not self._redis:
            raise RuntimeError("SessionStore not initialized. Call init() first.")

        key = f"{SESSION_PREFIX}{session_id}"
        await legacy_redis_keys.adopt(self._redis, key)
        version = int(
            await self._redis.eval(_SWITCH_ROLE, 1, key, active_role, settings.SESSION_TTL_SECONDS)
        )
        if version == -1:
            raise ValueError("Session is missing or expired")
        if version == -2:
            raise ValueError("Role is not assigned to this session")
        if version < 1:
            raise ValueError("Session security revision is invalid")
        # Worksheet settings and variables belong to the previous role.
        await self._redis.delete(
            *legacy_redis_keys.with_legacy(f"{WORKSHEET_SESSION_PREFIX}{session_id}")
        )
        return version

    async def delete(self, session_id: str) -> None:
        """Delete a session (logout) and the worksheet state it owns."""
        if self._redis:
            await self._redis.delete(
                *legacy_redis_keys.with_legacy(
                    f"{SESSION_PREFIX}{session_id}", f"{WORKSHEET_SESSION_PREFIX}{session_id}"
                ),
                f"{ASSISTANT_UPLOAD_PREFIX}{session_id}",
            )

    async def owned_by(self, sid: str, username: str) -> bool:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        owner, revision = await self._redis.hmget(
            SESSION_PREFIX + sid, ["username", "credential_epoch"]
        )
        return owner == username and (revision or "0") == await self.credential_epoch(username)

    async def console_work_revoked(self, sid: str) -> bool:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        return bool(await self._redis.exists("lakespace:console_revoked:" + sid))

    async def console_sessions(self, username: str) -> list[tuple[str, dict[str, str]]]:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        epoch = await self.credential_epoch(username)
        sessions = []
        async for key in self._redis.scan_iter(match=f"{SESSION_PREFIX}*", count=128):
            owner, role, at, label, revision = await self._redis.hmget(
                key, ["username", "active_role", "signed_in_at", "device_label", "credential_epoch"]
            )
            if owner == username and (revision or "0") == epoch:
                sessions.append((str(key)[len(SESSION_PREFIX):], {
                    "active_role": str(role or ""), "signed_in_at": str(at or ""),
                    "device": str(label or "Console session"),
                }))
        return sorted(sessions, key=lambda item: item[1]["signed_in_at"], reverse=True)

    async def revoke_other(self, username: str, caller_sid: str, target_sid: str) -> int:
        if self._redis is None:
            raise RuntimeError("Session store is unavailable")
        return int(await self._redis.eval(
            "if KEYS[1]==KEYS[2] or redis.call('HGET',KEYS[1],'username')~=ARGV[1] "
            "or redis.call('HGET',KEYS[2],'username')~=ARGV[1] then return 0 end "
            "redis.call('SET',KEYS[5],'1','EX',ARGV[2]); "
            "redis.call('DEL',KEYS[2],KEYS[3],KEYS[4]); return 1", 5,
            SESSION_PREFIX + caller_sid, SESSION_PREFIX + target_sid,
            WORKSHEET_SESSION_PREFIX + target_sid, ASSISTANT_UPLOAD_PREFIX + target_sid,
            "lakespace:console_revoked:" + target_sid,
            username,
            max(60, settings.SESSION_TTL_SECONDS),
        ))

    async def put_assistant_upload(
        self, session_id: str, upload_id: str, value: str, ttl_seconds: int
    ) -> bool:
        """Keep one staged upload until it is sent or ``ttl_seconds`` pass."""
        if not self._redis:
            return False
        key = f"{ASSISTANT_UPLOAD_PREFIX}{session_id}"
        async with self._redis.pipeline(transaction=True) as pipe:
            pipe.hset(key, upload_id, value)
            pipe.expire(key, ttl_seconds)
            await pipe.execute()
        return True

    async def take_assistant_upload(self, session_id: str, upload_id: str) -> str | None:
        """Read and remove one staged upload, so a file is sent once."""
        if not self._redis:
            return None
        key = f"{ASSISTANT_UPLOAD_PREFIX}{session_id}"
        async with self._redis.pipeline(transaction=True) as pipe:
            pipe.hget(key, upload_id)
            pipe.hdel(key, upload_id)
            value, _ = await pipe.execute()
        return value.decode() if isinstance(value, bytes) else value

    async def get_worksheet_state(self, session_id: str, file_id: str) -> str | None:
        """The stored (encrypted) session state of one worksheet, or ``None``."""
        if not self._redis:
            return None
        key = f"{WORKSHEET_SESSION_PREFIX}{session_id}"
        value = await self._redis.hget(key, file_id)
        if value is None:
            await legacy_redis_keys.adopt(self._redis, key)
            value = await self._redis.hget(key, file_id)
        return value.decode() if isinstance(value, bytes) else value

    async def set_worksheet_state(self, session_id: str, file_id: str, value: str) -> bool:
        """Store one worksheet's state for as long as the sign-in session lives."""
        if not self._redis:
            return False
        key = f"{WORKSHEET_SESSION_PREFIX}{session_id}"
        # Keep the other worksheets' state written before the upgrade.
        await legacy_redis_keys.adopt(self._redis, key)
        await self._redis.hset(key, file_id, value)
        await self._redis.expire(key, settings.SESSION_TTL_SECONDS)
        return True

    async def clear_worksheet_state(self, session_id: str, file_id: str) -> None:
        if self._redis:
            key = f"{WORKSHEET_SESSION_PREFIX}{session_id}"
            await legacy_redis_keys.adopt(self._redis, key)
            await self._redis.hdel(key, file_id)

    async def refresh(self, session_id: str) -> None:
        """Refresh session TTL on activity."""
        if self._redis:
            key = f"{SESSION_PREFIX}{session_id}"
            refreshed = await self._redis.expire(key, settings.SESSION_TTL_SECONDS)
            if not refreshed:
                await legacy_redis_keys.adopt(self._redis, key)
                await self._redis.expire(key, settings.SESSION_TTL_SECONDS)


# Singleton — initialized in main.py lifespan
session_store = SessionStore()
