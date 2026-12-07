"""StarRocks-backed user and role administration service."""

import logging
import secrets
import string
from collections import defaultdict

import asyncmy
import asyncmy.cursors

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters
from app.common import roles
from app.common.metadata_audit import AuditReader, audit_filter
from app.common.sql_guard import normalize_role_name
from app.common.user_flags import set_must_change_password
from app.core.metadata_scope import independent_transaction, scoped_transaction
from app.core.redis import session_store
from app.modules.access_control.role_activation import parse_assigned_roles
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.passwords import validate_new_password
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.sql_frontend.engine import current_engine

logger = logging.getLogger(__name__)

PROTECTED_USERS = {"root", "nova_admin"}
PROTECTED_ROLES = {"ACCOUNTADMIN"}
BUILT_IN_ROLES = {
    "db_admin",
    "cluster_admin",
    "user_admin",
    "security_admin",
    "public",
    "root",
    "ACCOUNTADMIN",
}
def _admin():
    return current_engine().admin("access_administration")


class UserService:
    """Manage StarRocks users, roles, memberships, and privileges."""

    @staticmethod
    async def _root_connect() -> asyncmy.Connection:
        return await current_engine().admin("access_administration").open_root_connection(
            autocommit=True, connect_timeout=10
        )

    @staticmethod
    def _escape(value: str) -> str:
        return value.replace("\\", "\\\\").replace("'", "\\'")

    @classmethod
    def _quote_ident(cls, value: str) -> str:
        safe = value.replace("`", "``")
        return f"`{safe}`"

    @classmethod
    def _user_identity(cls, username: str, host: str = "%") -> str:
        return f"'{cls._escape(username)}'@'{cls._escape(host)}'"

    @staticmethod
    def _parse_identity(raw: str) -> dict[str, str]:
        identity = raw.strip()
        if "@" not in identity:
            username = identity.strip("'`\"")
            return {
                "username": username,
                "host": "%",
                "identity": f"'{username}'@'%'",
            }

        user_part, host_part = identity.split("@", 1)
        username = user_part.strip("'`\"")
        host = host_part.strip("'`\"")
        return {
            "username": username,
            "host": host or "%",
            "identity": f"'{username}'@'{host or '%'}'",
        }

    @staticmethod
    def _normalize_auth_mode(plugin: str | None, password_enabled: bool) -> str:
        normalized = (plugin or "").upper()
        if normalized == "AUTHENTICATION_LDAP_SIMPLE":
            return "ldap_simple"
        if normalized == "MYSQL_NATIVE_PASSWORD":
            return "mysql_native_password"
        if normalized == "AUTHENTICATION_JWT":
            return "jwt"
        if normalized == "AUTHENTICATION_OAUTH2":
            return "oauth2"
        if password_enabled:
            return "native_password"
        return "none"

    @staticmethod
    def _normalize_properties(rows: list[list]) -> dict[str, str]:
        properties: dict[str, str] = {}
        for row in rows:
            if len(row) >= 2:
                properties[str(row[0])] = "" if row[1] is None else str(row[1])
        return properties

    def _normalize_role_name(self, role: str) -> str:
        """Reduce a role name to its bare identifier form.

        Delegates to the guard's own unquoting rather than re-deriving the
        rules: this value is compared against ``PROTECTED_ROLES``, and a second
        spelling of ``ACCOUNTADMIN`` that only this side knows about would be a
        mismatch between SQL guards and administration metadata.
        """
        return normalize_role_name(role)

    def _protect_user(self, username: str) -> None:
        if username in PROTECTED_USERS:
            raise PermissionError(f"Cannot modify protected user '{username}'")

    def _role_flags(self, role_name: str) -> dict[str, bool]:
        normalized = role_name.lower()
        is_builtin = normalized in {role.lower() for role in BUILT_IN_ROLES}
        is_protected = self._normalize_role_name(role_name).upper() in PROTECTED_ROLES
        return {
            "is_builtin": is_builtin,
            "is_protected": is_protected,
            "is_mutable": not is_builtin and not is_protected,
        }

    async def list_identities(self) -> list[dict]:
        """Every StarRocks user with its granted and default roles, from StarRocks only.

        Unlike ``list_users`` it reads no LakeSpace metadata (no last sign-in) and
        raises when a user's roles cannot be read, so the user import's export
        never records a user without them. ``information_schema.applicable_roles``
        shows only the session user's own rows, so the default roles are what
        sign-in activates: ``CURRENT_ROLE()`` on a root connection that runs
        ``EXECUTE AS`` the user, one connection per user.
        """
        conn = await self._root_connect()
        try:
            async with conn.cursor(asyncmy.cursors.DictCursor) as cur:
                await cur.execute("SHOW USERS")
                user_rows = await cur.fetchall()
                await cur.execute(
                    "SELECT FROM_ROLE, TO_USER FROM sys.role_edges WHERE TO_USER IS NOT NULL"
                )
                role_edges = await cur.fetchall()
        finally:
            conn.close()
        roles_by_identity = self._roles_by_identity(role_edges)
        identities: list[dict] = []
        for row in user_rows:
            parsed = self._parse_identity(
                str(row.get("User") or row.get("user") or list(row.values())[0])
            )
            identities.append({
                **parsed,
                "roles": sorted(set(roles_by_identity.get(parsed["identity"], []))),
                "default_roles": await self._activated_roles(parsed["identity"]),
            })
        return identities

    async def _activated_roles(self, identity: str) -> list[str]:
        """The roles ``identity`` signs in with: its default roles."""
        conn = await self._root_connect()
        try:
            async with conn.cursor() as cur:
                # The session becomes the user's; the connection is closed after.
                await cur.execute(f"EXECUTE AS {identity} WITH NO REVERT")
                await cur.execute("SELECT CURRENT_ROLE()")
                row = await cur.fetchone()
        finally:
            conn.close()
        text = str(row[0] if row else "").strip()
        if not text or text.upper() == "NONE":
            return []
        return sorted({self._normalize_role_name(r.strip()) for r in text.split(",") if r.strip()})

    def _roles_by_identity(self, role_edges: list[dict]) -> dict[str, list[str]]:
        roles_by_identity: dict[str, list[str]] = defaultdict(list)
        for row in role_edges:
            identity_raw = str(row.get("TO_USER") or "")
            role_raw = row.get("FROM_ROLE")
            if not identity_raw or not role_raw:
                continue
            roles_by_identity[identity_raw].append(self._normalize_role_name(str(role_raw)))
        return roles_by_identity

    async def list_users(self) -> list[dict]:
        conn = await self._root_connect()
        try:
            async with conn.cursor(asyncmy.cursors.DictCursor) as cur:
                await cur.execute("SHOW USERS")
                user_rows = await cur.fetchall()

                await cur.execute("SHOW ALL AUTHENTICATION")
                auth_rows = await cur.fetchall()

                await cur.execute(
                    "SELECT FROM_ROLE, TO_USER FROM sys.role_edges WHERE TO_USER IS NOT NULL"
                )
                role_edges = await cur.fetchall()


        finally:
            conn.close()

        auth_map: dict[str, dict] = {}
        for row in auth_rows:
            identity_raw = str(row.get("UserIdentity") or row.get("useridentity") or "")
            if not identity_raw:
                continue
            auth_map[identity_raw] = {
                "password_enabled": str(row.get("Password") or "").upper() == "YES",
                "auth_plugin": (
                    None if row.get("AuthPlugin") in (None, "NULL") else str(row.get("AuthPlugin"))
                ),
                "plugin_user": None
                if row.get("UserForAuthPlugin") in (None, "NULL")
                else str(row.get("UserForAuthPlugin")),
            }

        roles_by_identity = self._roles_by_identity(role_edges)

        async with scoped_transaction(read_only=True) as scope:
            last_logins = await AuditReader(scope.connection).latest_by_user(
                audit_filter(event_type="login", status="SUCCESS")
            )
        last_login_by_user = {name: str(stamp) for name, stamp in last_logins.items()}

        users: list[dict] = []
        for row in user_rows:
            raw_identity = str(row.get("User") or row.get("user") or list(row.values())[0])
            parsed = self._parse_identity(raw_identity)
            auth = auth_map.get(parsed["identity"], {})
            properties = await self.get_user_properties(parsed["username"])
            default_roles = await self.get_user_default_roles(parsed["username"], parsed["host"])

            users.append(
                {
                    **parsed,
                    "is_protected": parsed["username"] in PROTECTED_USERS,
                    "roles": sorted(set(roles_by_identity.get(parsed["identity"], []))),
                    "default_roles": default_roles["roles"],
                    "default_role_mode": default_roles["mode"],
                    "auth_plugin": auth.get("auth_plugin"),
                    "auth_mode": self._normalize_auth_mode(
                        auth.get("auth_plugin"),
                        bool(auth.get("password_enabled")),
                    ),
                    "password_enabled": bool(auth.get("password_enabled")),
                    "last_login": last_login_by_user.get(parsed["username"]),
                    "properties": {
                        "max_user_connections": properties.get("max_user_connections", ""),
                        "catalog": properties.get("catalog", ""),
                        "database": properties.get("database", ""),
                    },
                }
            )

        return sorted(users, key=lambda item: (item["username"].lower(), item["host"].lower()))

    async def user_exists(self, username: str, host: str = "%") -> bool:
        users = await self.list_users()
        return any(
            entry["username"] == username and entry["host"] == host
            for entry in users
        )

    async def reset_password(
        self, username: str, *, host: str, actor: SecurityContext, password: str | None = None,
        require_change: bool | None = None,
    ) -> str | None:
        self._protect_user(username)
        generated = password is None
        if password is None:
            password = "".join(
                secrets.choice(string.ascii_letters + string.digits) for _ in range(15)
            )
            password += secrets.choice(string.digits)
        validate_new_password(password)
        native = current_engine().name == "nova"
        if native and host != "%":
            raise ValueError("The account does not exist on this host")
        async with independent_transaction(actor) as scope:
            # Serialize changes to the same login, including separate StarRocks host identities.
            await scope.connection.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                ("password-reset:" + username,),
            )
            repo = LakeSpaceUserRepository(scope.connection, actor)
            row = (
                await repo.user(username) if native else await self.get_user_detail(username, host)
            )
            if not row:
                raise ValueError("User not found")
            if row.get("is_protected") or any(roles.is_account_admin(r) for r in row["roles"]):
                raise PermissionError("Protected user")
            token = await session_store.begin_password_reset(username)
            if native:
                await repo.set_password(
                    username,
                    password,
                    expected_revision=row["revision"],
                    must_change_password=require_change
                    if require_change is not None
                    else row["must_change_password"],
                )
            else:
                if require_change is not None:
                    await set_must_change_password(username, required=require_change, actor=actor)
                identity = self._user_identity(username, host)
                await _admin().change(
                    f"ALTER USER {identity} IDENTIFIED BY %s", params=[password],
                    action="reset_password", object_type="user", object_name=identity,
                )
        # Until both stores confirm, new and existing sessions stay invalid.
        await session_store.finish_password_reset(username, token)
        return password if generated else None

    async def get_user_grants(self, username: str, host: str = "%") -> list[str]:
        """Return the user's role-marker assignments as GRANT statements.

        Native object privileges authorize nothing on the LakeSpace engine, so
        they are not reported as the user's grants; role access lives in the policy store.
        """
        identity = self._user_identity(username, host)
        result = await _admin().execute(f"SHOW GRANTS FOR {identity}")
        return [
            str(row[2]) if len(row) >= 3 else str(row[-1])
            for row in result["rows"]
            if row and parse_assigned_roles([row])
        ]

    def _role_assignment_grants(self, grant_rows: list[str]) -> list[dict]:
        return [
            {
                "name": role_name,
                "granted_at": None,
                "granted_to": "USER",
                "granted_on": "ROLE",
                "granted_by": "SYSTEM",
                "grant_type": "ROLE",
            }
            for role_name in parse_assigned_roles(grant_rows)
            if role_name.lower() != "root"
        ]

    async def get_user_detail(self, username: str, host: str = "%") -> dict:
        users = await self.list_users()
        user_entry = next(
            (
                entry
                for entry in users
                if entry["username"] == username and entry["host"] == host
            ),
            None,
        )

        if user_entry is None:
            raise ValueError(f"User '{username}@{host}' not found")

        grants = self._role_assignment_grants(await self.get_user_grants(username, host=host))

        return {
            **user_entry,
            "unique_login": sum(row["username"] == username for row in users) == 1,
            "grants": grants,
        }

    async def get_user_properties(self, username: str) -> dict[str, str]:
        safe_user = self._escape(username)
        result = await _admin().execute(f"SHOW PROPERTY FOR '{safe_user}'")
        return self._normalize_properties(result["rows"])

    async def get_user_authentication(self, username: str, host: str = "%") -> dict:
        safe_user = self._escape(username)
        result = await _admin().execute(f"SHOW AUTHENTICATION FOR {safe_user}")

        row = result["rows"][0] if result["rows"] else []
        password_enabled = bool(row and str(row[1]).upper() == "YES")
        auth_plugin = None if not row or row[2] in (None, "NULL") else str(row[2])
        plugin_user = None if not row or row[3] in (None, "NULL") else str(row[3])
        identity = str(row[0]) if row else self._user_identity(username, host)
        parsed = self._parse_identity(identity)
        return {
            "username": parsed["username"],
            "host": parsed["host"],
            "identity": parsed["identity"],
            "password_enabled": password_enabled,
            "auth_plugin": auth_plugin,
            "auth_mode": self._normalize_auth_mode(auth_plugin, password_enabled),
            "plugin_user": plugin_user,
        }

    async def get_user_default_roles(self, username: str, host: str = "%") -> dict:
        safe_user = self._escape(username)
        safe_host = self._escape(host)

        try:
            result = await _admin().execute(
                "SELECT ROLE_NAME, IS_DEFAULT, IS_MANDATORY "
                "FROM information_schema.applicable_roles "
                f"WHERE USER = '{safe_user}' AND HOST = '{safe_host}'"
            )
        except Exception:
            logger.exception(
                "Failed to query information_schema.applicable_roles for %s@%s", username, host
            )
            return {
                "username": username,
                "host": host,
                "identity": self._user_identity(username, host),
                "mode": "none",
                "roles": [],
            }

        default_roles: list[str] = []
        assigned_roles = 0
        for row in result["rows"]:
            if len(row) < 2:
                continue
            assigned_roles += 1
            role_name = str(row[0])
            is_default = str(row[1]).upper() == "YES"
            is_mandatory = len(row) >= 3 and str(row[2]).upper() == "YES"
            if is_default or is_mandatory:
                default_roles.append(role_name)

        mode: str = "none"
        if assigned_roles and default_roles:
            mode = "all" if len(default_roles) == assigned_roles else "explicit"

        return {
            "username": username,
            "host": host,
            "identity": self._user_identity(username, host),
            "mode": mode,
            "roles": sorted(set(default_roles)),
        }

    async def create_user(
        self,
        username: str,
        password: str,
        host: str = "%",
        max_user_connections: int | None = None,
        catalog: str | None = None,
        database: str | None = None,
        session_properties: dict[str, str] | None = None,
    ) -> None:
        session_properties = session_properties or {}

        identity = self._user_identity(username, host)
        validate_new_password(password)
        safe_pass = self._escape(password)
        await _admin().change(
            f"CREATE USER {identity} IDENTIFIED BY '{safe_pass}'",
            action="create_user", object_type="user", object_name=identity,
        )

        await self._apply_user_properties(
            username=username,
            host=host,
            max_user_connections=max_user_connections,
            catalog=catalog,
            database=database,
            session_properties=session_properties,
            clear_properties=[],
        )

    async def update_user(
        self,
        username: str,
        host: str = "%",
        password: str | None = None,
        default_role_mode: str | None = None,
        default_roles: list[str] | None = None,
        max_user_connections: int | None = None,
        catalog: str | None = None,
        database: str | None = None,
        session_properties: dict[str, str] | None = None,
        clear_properties: list[str] | None = None,
    ) -> list[str]:
        self._protect_user(username)

        executed: list[str] = []
        default_roles = default_roles or []
        session_properties = session_properties or {}
        clear_properties = clear_properties or []
        identity = self._user_identity(username, host)

        if password is not None:
            validate_new_password(password)
            safe_pass = self._escape(password)
            await _admin().change(
                f"ALTER USER {identity} IDENTIFIED BY '{safe_pass}'",
                action="set_password", object_type="user", object_name=identity,
            )
            executed.append("ALTER USER IDENTIFIED BY")

        if default_role_mode is not None:
            await self._apply_default_roles(username, host, default_role_mode, default_roles)
            executed.append(f"SET DEFAULT ROLE {default_role_mode}")

        property_sql = await self._apply_user_properties(
            username=username,
            host=host,
            max_user_connections=max_user_connections,
            catalog=catalog,
            database=database,
            session_properties=session_properties,
            clear_properties=clear_properties,
        )
        executed.extend(property_sql)

        if not executed:
            raise ValueError("No update fields provided")

        return executed

    async def drop_user(self, username: str, host: str = "%") -> None:
        self._protect_user(username)
        if not await self.user_exists(username, host=host):
            logger.info("Skip DROP USER because %s@%s does not exist", username, host)
            return
        identity = self._user_identity(username, host)
        await _admin().change(
            f"DROP USER {identity}", action="drop_user", object_type="user",
            object_name=identity,
        )

    async def list_roles(self) -> list[dict]:
        result = await _admin().execute("SHOW ROLES")
        roles: list[dict] = []
        for row in result["rows"]:
            if not row:
                continue
            name = str(row[0])
            flags = self._role_flags(name)
            roles.append({"name": name, **flags})
        return sorted(roles, key=lambda item: item["name"].lower())

    async def get_role_members(self, name: str) -> dict:
        safe_name = self._escape(name)
        granted_to_users_result = await _admin().execute(
            "SELECT TO_USER FROM sys.role_edges "
            f"WHERE FROM_ROLE = '{safe_name}' AND TO_USER IS NOT NULL"
        )
        nested_roles_result = await _admin().execute(
            "SELECT FROM_ROLE FROM sys.role_edges "
            f"WHERE TO_ROLE = '{safe_name}'"
        )
        parent_roles_result = await _admin().execute(
            "SELECT TO_ROLE FROM sys.role_edges "
            f"WHERE FROM_ROLE = '{safe_name}' AND TO_ROLE IS NOT NULL"
        )

        users = []
        for row in granted_to_users_result["rows"]:
            if not row or not row[0]:
                continue
            parsed = self._parse_identity(str(row[0]))
            users.append(parsed)

        nested_roles = [str(row[0]) for row in nested_roles_result["rows"] if row and row[0]]
        parent_roles = [str(row[0]) for row in parent_roles_result["rows"] if row and row[0]]

        return {
            "users": users,
            "nested_roles": sorted(set(nested_roles)),
            "parent_roles": sorted(set(parent_roles)),
        }

    async def get_role_detail(self, name: str) -> dict:
        flags = self._role_flags(name)
        members = await self.get_role_members(name)

        return {
            "name": name,
            **flags,
            "members": members,
        }

    async def list_databases(self) -> list[str]:
        result = await _admin().execute("SHOW DATABASES")
        return [str(row[0]) for row in result["rows"]]

    async def list_tables(self, database: str) -> list[str]:
        result = await _admin().execute(f"SHOW TABLES FROM {self._quote_ident(database)}")
        return [str(row[0]) for row in result["rows"]]

    async def _apply_default_roles(
        self,
        username: str,
        host: str,
        mode: str,
        roles: list[str],
    ) -> None:
        from .schemas import validate_explicit_default

        validate_explicit_default(mode, roles)
        identity = self._user_identity(username, host)
        joined_roles = ", ".join(self._quote_ident(role) for role in roles)
        await _admin().change(
            f"SET DEFAULT ROLE {joined_roles} TO {identity}",
            action="set_default_roles", object_type="user", object_name=identity,
        )

    async def set_default_roles(
        self, username: str, host: str, mode: str, roles: list[str]
    ) -> None:
        """Set marker-role defaults after centralized membership provisioning."""
        await self._apply_default_roles(username, host, mode, roles)

    async def _apply_user_properties(
        self,
        username: str,
        host: str,
        max_user_connections: int | None,
        catalog: str | None,
        database: str | None,
        session_properties: dict[str, str],
        clear_properties: list[str],
    ) -> list[str]:
        identity = self._user_identity(username, host)
        executed: list[str] = []

        if max_user_connections is not None:
            await _admin().change(
                f"SET PROPERTY FOR '{self._escape(username)}' "
                f"'max_user_connections'='{int(max_user_connections)}'",
                action="set_user_property", object_type="user", object_name=identity,
            )
            executed.append("SET PROPERTY max_user_connections")

        property_pairs: list[tuple[str, str]] = []
        if catalog is not None:
            property_pairs.append(("catalog", catalog))
        if database is not None:
            property_pairs.append(("database", database))
        for key, value in session_properties.items():
            normalized_key = key if key.startswith("session.") else f"session.{key}"
            property_pairs.append((normalized_key, value))
        for key in clear_properties:
            property_pairs.append((key, ""))

        if property_pairs:
            rendered = ", ".join(
                f"\"{self._escape(key)}\" = \"{self._escape(value)}\""
                for key, value in property_pairs
            )
            await _admin().change(
                f"ALTER USER {identity} SET PROPERTIES ({rendered})",
                action="set_user_properties", object_type="user", object_name=identity,
            )
            executed.append("ALTER USER SET PROPERTIES")

        return executed


user_service = UserService()
