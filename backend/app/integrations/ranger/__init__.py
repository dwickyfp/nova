"""Apache Ranger integration.

Ranger is LakeSpace's authorization policy store and the runtime authority used by
the StarRocks FE plugin.  This package is deliberately an infrastructure
adapter; LakeSpace's security rules live in :mod:`app.modules.access_control`.
"""

from .client import RangerClient, RangerError, RangerUnavailableError

__all__ = ["RangerClient", "RangerError", "RangerUnavailableError"]
