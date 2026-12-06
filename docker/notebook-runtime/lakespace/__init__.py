"""``import lakespace``: this notebook's DuckDB, connected to LakeSpace.

See :mod:`lakespace_runtime.lakespace` for what the connection adds.
"""

from lakespace_runtime.lakespace import LakeSpaceConnection, LakeSpaceError, connect

__all__ = ["LakeSpaceConnection", "LakeSpaceError", "connect"]
