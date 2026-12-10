"""Connections created before the rename stay readable (rebrand R8f2).

A credential entered through LakeSpace is referenced as ``lakespace://<name>``.
Metadata migration 0131 moves the references the metadata store holds; the
engine keeps the reference a connection was created with, so a connection
created before the rename may still report the earlier scheme. It is read as
the current one and never written. This module is the only place that names it.
"""

from __future__ import annotations

#: The scheme of a credential entered through LakeSpace.
MANAGED_SCHEME = "lakespace://"
#: The earlier scheme, read only.
LEGACY_SCHEME = "nova://"  # rebrand-r8: keep, rebrand-r8b: keep


def managed_name(reference: str) -> str | None:
    """The connection a LakeSpace-managed reference names, in either scheme, else None."""
    for scheme in (MANAGED_SCHEME, LEGACY_SCHEME):
        if reference.startswith(scheme):
            return reference[len(scheme):]
    return None
