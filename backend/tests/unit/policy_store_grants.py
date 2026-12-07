"""Grant rows as ``AccessControlService.visible_grants`` returns them.

The shape is ``users.lakespace_roles._privilege`` of one ``SHOW GRANTS TO
ROLE`` row, plus ``VIA`` (the inherited role it came from) and
``GRANTED_ON``. ``OBJECT_CATALOG`` is the LakeSpace database and
``OBJECT_DATABASE`` the schema, as the Access Control pages name them.
"""

from __future__ import annotations

from typing import Any


def grant(privilege: str, object_type: str, catalog: str = "", database: str = "",
          name: str = "", *, grantee: str = "analyst", via: str | None = None) -> dict[str, Any]:
    if object_type.startswith(("ALL ", "FUTURE ")):
        granted_on = object_type.lower()  # "all table", as the gateway lists it
    else:
        granted_on = {"CATALOG": "database", "DATABASE": "schema", "SYSTEM": "account"}.get(
            object_type, object_type.lower().replace(" ", "_"))
    return {
        "GRANTEE": grantee, "OBJECT_CATALOG": catalog, "OBJECT_DATABASE": database,
        "OBJECT_NAME": name, "OBJECT_TYPE": object_type, "PRIVILEGE_TYPE": privilege,
        "IS_GRANTABLE": "NO", "POLICY_NAME": None, "AUTHORIZATION_PROVIDER": "LakeSpace",
        "VIA": via, "GRANTED_ON": granted_on,
    }
