"""The signed-in client of a MySQL proxy connection.

The proxy signs a client in over TLS against LakeSpace's user store, with the
same ``LakeSpaceSignIn`` the HTTP sign-in uses (``app/proxy/engine_login.py``);
nothing here talks to StarRocks.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class AuthenticatedUser:
    """A client the user store accepted."""

    username: str
    database: str | None = None
    roles: list[str] | None = None


__all__ = ["AuthenticatedUser"]
