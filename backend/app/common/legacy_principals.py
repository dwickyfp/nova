"""The bootstrap administrator's earlier name stays protected (rebrand R8).

A deployment installed before the rename may hold the administrator account
under its earlier name. That account keeps the protection the current one has:
it is never deleted, demoted, delegated to or impersonated, and it may run the
first-login setup. Nothing creates an account with the earlier name. This module
is the only place that names it.
"""

from __future__ import annotations

#: The bootstrap administrator.
ADMIN = "lakespace_admin"
#: Its earlier name, read only.
LEGACY_ADMIN = "nova_admin"  # rebrand-r8b: keep, rebrand-r8: keep
#: Accounts no workload may act as and no administrator may remove.
PRIVILEGED = frozenset({"root", ADMIN, LEGACY_ADMIN})
