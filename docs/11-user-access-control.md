# Module 11: User & Access Control

> Manage users, roles, privileges, and authentication.

Users and their roles live in the PG user store and roles, privileges and data
policies in the policy store, both in `lakespace_control.lakespace_meta`
([user store](architecture/native-engine/USER_STORE.md),
[policy store](architecture/native-engine/POLICY_STORE.md)). The LakeSpace
gateway enforces them. StarRocks users and StarRocks RBAC were removed at the
W5 cutover (7 December 2026); see [Module 29](29-ranger-access-control.md).

---

## User Management

### Operations

| Action | How |
|--------|-----|
| Create user | Users page, or `CREATE USER [IF NOT EXISTS] name DEFAULT_ROLE = role [MUST_CHANGE_PASSWORD = TRUE] [DISABLED = FALSE]` |
| Alter user | `ALTER USER name SET DEFAULT_ROLE = ... / MUST_CHANGE_PASSWORD = ... / DISABLED = ...` |
| Drop user | Users page, or `DROP USER [IF EXISTS] name` |
| Set or reset password | Users page only (`POST /api/v1/users/{username}/reset-password`); SQL never carries a password |
| Lock or unlock | Users page (`PUT /api/v1/users/{username}/account-lock`), or `ALTER USER name SET DISABLED = TRUE` |
| Grant or revoke a role | Users page or Roles page (role members) |

A user created in SQL cannot sign in until an administrator sets a password on
the Users page. A new user and a reset password must be changed at the next
sign-in. Only administrators (active role `ACCOUNTADMIN`, `SECURITYADMIN`,
`user_admin` or `security_admin`) manage users, and only an `ACCOUNTADMIN`
actor changes a user who holds `accountadmin`. `root` and `lakespace_admin`
are protected.

---

## Role Management

| Action | How |
|--------|-----|
| Create role | Roles page (`POST /api/v1/users/roles`) |
| Drop role | Roles page; refused while a user holds the role or it owns an object |
| Role hierarchy | Roles page: a role can inherit the privileges of another role; cycles are refused |
| Show grants | `SHOW GRANTS TO ROLE role` / `SHOW GRANTS TO USER name` / `SHOW GRANTS ON TABLE t` |
| Effective access | `SHOW EFFECTIVE ACCESS TO ROLE role ON TABLE t` (Data Access page, Check access) |
| Default role | Each user has exactly one default role, which is one of their roles |

Every session has exactly one active role. `ACCOUNTADMIN` cannot be dropped,
commented or have roles revoked from it.

---

## Privilege Types

Privileges are granted to roles only (`GRANT ... TO ROLE`), following the
[governance grammar](architecture/native-engine/grammar/governance.md#2-grants-v1):

| Object | Privileges |
|--------|-----------|
| **Database, Schema** | USAGE, CREATE \<kind\>, MONITOR |
| **Table** | SELECT, INSERT, UPDATE, DELETE |
| **View, Dynamic Table, Stream, Semantic View** | SELECT |
| **Stage** | READ, WRITE, USAGE |
| **Task, Pipe, Dynamic Table** | OPERATE, MONITOR |
| **Connection, Model** | USAGE |
| **Function** | USAGE |
| **Row Access Policy, Masking Policy** | APPLY |
| **User** | IMPERSONATE (granted in the policy store only) |
| **Account** | CREATE DATABASE, CREATE ROLE, CREATE USER, CREATE CONNECTION, MONITOR |

`ALL` and `FUTURE` grants cover every object of a kind in a database or
schema. The role that owns an object (`OWNERSHIP`, recorded when it creates the
object or given with `GRANT OWNERSHIP`) holds every privilege on it but still
needs `USAGE` on its database and schema.

---

## Authentication

| Method | Description |
|--------|-------------|
| Native | User name + password, checked against the PG user store (Argon2id hashes) |
| Data token | Notebook and task sandboxes only, through the MySQL proxy |

LDAP, OAuth 2.0 and external security integrations were StarRocks features and
are not available. See [Module 18](18-authentication.md) for sign-in, sessions
and the MySQL proxy login.

---

## User Management UI

### User List

```
┌─ Users ─────────────────────────────────────────────────┐
│                                                          │
│  [+ Create User]                                         │
│                                                          │
│  User      Default role  Other roles  Last sign-in Status│
│  admin     accountadmin  -            2 min ago    Active│
│  analyst   read_only     -            1 hour ago   Active│
│  etl_user  etl_writer    read_only    5 min ago    Active│
│  readonly  read_only     -            3 hours ago  Locked│
└──────────────────────────────────────────────────────────┘
```

### Create User

```
┌─ Create User ───────────────────────────────────────────┐
│                                                          │
│  Username: [analyst                           ]          │
│  Password: [••••••••••••                      ] 🔒       │
│                                                          │
│  Roles:                                                  │
│  [✓] read_only                                          │
│  [ ] etl_writer                                         │
│  [ ] admin                                              │
│                                                          │
│  [Create User]                                           │
└──────────────────────────────────────────────────────────┘
```

### Grant Matrix

```
┌─ Privileges: etl_writer ────────────────────────────────┐
│                                                          │
│  Database: DATALAKE                                      │
│  ┌──────────┬────────┬────────┬────────┬────────┐       │
│  │ Object   │ SELECT │ INSERT │ UPDATE │ DELETE │       │
│  ├──────────┼────────┼────────┼────────┼────────┤       │
│  │ orders   │   ✓    │   ✓    │        │        │       │
│  │ payments │   ✓    │   ✓    │   ✓    │        │       │
│  │ staging  │   ✓    │   ✓    │   ✓    │   ✓    │       │
│  └──────────┴────────┴────────┴────────┴────────┘       │
│  [+ Grant Privilege]                                     │
└──────────────────────────────────────────────────────────┘
```
