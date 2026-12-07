"""Which engine this process runs governed SQL on (``current_engine()``).

``LAKESPACE_ENGINE`` names it. ``starrocks`` is the default until the W5 cutover.
``nova`` builds ``LakeSpaceEngine`` over the Rust gateway and fails closed when its
configuration is incomplete. The first call, which every process makes at
startup, raises ``EngineConfigurationError`` for a missing gateway location,
plain ``grpc://`` to a host that is not loopback or an unreadable CA file,
and ``MissingSecretError`` for a missing or invalid assertion key. Nothing
falls back to StarRocks. A process that still sets a ``NOVA_GATEWAY_*``
variable, renamed ``LAKESPACE_GATEWAY_*`` in rebrand R1, refuses to start.

LakeSpace's own control metadata (``admin`` purposes) stays on StarRocks under
either setting until each domain's verified cutover.
"""

from __future__ import annotations

import ipaddress
import os
import threading
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from app.core.config import Settings
    from app.sql_frontend.engine.port import Engine


class EngineConfigurationError(RuntimeError):
    """The configured engine cannot be built. The message names the setting, never its value."""


#: Prefix of the gateway settings before rebrand R1. There is no fallback.
_RENAMED_PREFIX = "NOVA_GATEWAY_"  # rebrand-r1: keep

_ENGINE: Engine | None = None
_LOCK = threading.Lock()


def _loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def gateway_location(location: str) -> str:
    """``location`` checked: ``grpc+tls`` anywhere, plain ``grpc`` on loopback only."""
    if not location:
        raise EngineConfigurationError(
            "LAKESPACE_GATEWAY_LOCATION is required for the LakeSpace engine"
        )
    try:
        parts = urlsplit(location)
        host, port = parts.hostname or "", parts.port
    except ValueError:
        raise EngineConfigurationError(
            "LAKESPACE_GATEWAY_LOCATION is not a valid address"
        ) from None
    if not host or port is None or parts.path not in ("", "/") or parts.query or parts.username:
        raise EngineConfigurationError(
            "LAKESPACE_GATEWAY_LOCATION must be grpc+tls://host:port"
        )
    if parts.scheme == "grpc+tls" or (parts.scheme == "grpc" and _loopback(host)):
        return location
    raise EngineConfigurationError(
        "LAKESPACE_GATEWAY_LOCATION must use grpc+tls:// unless the gateway is on loopback"
    )


def _tls_root_certs(path: str) -> bytes | None:
    if not path:
        return None
    try:
        return Path(path).read_bytes()
    except OSError:
        raise EngineConfigurationError("LAKESPACE_GATEWAY_TLS_ROOT_CERTS cannot be read") from None


def refuse_renamed_settings(environ: Mapping[str, str]) -> None:
    """``EngineConfigurationError`` naming any old gateway variable still set."""
    old = sorted(name for name in environ if name.startswith(_RENAMED_PREFIX))
    if old:
        raise EngineConfigurationError(
            f"{', '.join(old)} renamed to LAKESPACE_GATEWAY_*: rename it in the deployment file"
        )


def build_engine(settings: Settings) -> Engine:
    """The engine ``settings`` name, with its configuration checked."""
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    refuse_renamed_settings(os.environ)
    if settings.LAKESPACE_ENGINE == "starrocks":
        return StarRocksEngine()
    from app.sql_frontend.engine.assertion import load_assertion_key
    from app.sql_frontend.engine.gateway import GatewayClient
    from app.sql_frontend.engine.lakespace import LakeSpaceEngine

    location = gateway_location(settings.LAKESPACE_GATEWAY_LOCATION)
    # Raises MissingSecretError, naming the setting, for a missing or bad key.
    key = load_assertion_key(
        settings.LAKESPACE_ASSERTION_SIGNING_KEY.get_secret_value(),
        settings.LAKESPACE_ASSERTION_KEY_ID,
    )
    client = GatewayClient(
        location,
        tls_root_certs=_tls_root_certs(settings.LAKESPACE_GATEWAY_TLS_ROOT_CERTS),
        timeout_seconds=settings.LAKESPACE_GATEWAY_TIMEOUT_SECONDS,
    )
    return LakeSpaceEngine(client, key, system=StarRocksEngine())


def current_engine() -> Engine:
    """The engine this process runs governed SQL on, built once from its settings."""
    global _ENGINE
    engine = _ENGINE
    if engine is not None:
        return engine
    with _LOCK:
        if _ENGINE is None:
            from app.core.config import settings

            _ENGINE = build_engine(settings)
        return _ENGINE
