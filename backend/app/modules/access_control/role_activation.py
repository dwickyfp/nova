"""Single-role activation: its refusal, its result, and StarRocks grant parsing.

The gateway session activates a role (``EngineSession.activate_role``) against
the user store. ``parse_assigned_roles`` still reads StarRocks ``SHOW GRANTS``
rows for the Routine Load module until that module leaves StarRocks.
"""

from __future__ import annotations

import re
from dataclasses import dataclass


class RoleActivationError(PermissionError):
    """The requested role cannot become the session's sole active role."""


@dataclass(frozen=True, slots=True)
class RoleAssignments:
    assigned_roles: tuple[str, ...]
    default_role: str | None


_ROLE_GRANT = re.compile(
    r"^GRANT\s+(?P<roles>'(?:[^']|'')+'(?:\s*,\s*'(?:[^']|'')+')*)\s+TO\s+'",
    re.IGNORECASE,
)
_QUOTED_ROLE = re.compile(r"'((?:[^']|'')+)'")


def parse_assigned_roles(grant_rows: object) -> list[str]:
    """Extract only StarRocks role-marker assignments from SHOW GRANTS rows."""
    roles: list[str] = []
    for row in grant_rows if isinstance(grant_rows, (list, tuple)) else ():
        grant_text = str(row[2]) if isinstance(row, (list, tuple)) and len(row) >= 3 else str(row)
        match = _ROLE_GRANT.match(grant_text.strip())
        if match:
            roles.extend(
                name.replace("''", "'")
                for name in _QUOTED_ROLE.findall(match.group("roles"))
            )
    return roles

