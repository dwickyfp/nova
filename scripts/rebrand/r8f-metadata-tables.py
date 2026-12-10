#!/usr/bin/env python3
"""Rebrand R8f: the policy store's objects in lakespace_meta lose the nova
prefix in the code, tests and docs that name them. Idempotent; run from the
repository root.

The tables (nova_users, nova_user_roles, nova_roles, nova_role_grants,
nova_object_ownership, nova_object_privileges, nova_scope_privileges,
nova_policy_revision, nova_policy_attachments, nova_data_policies,
nova_impersonation_grants), their indexes, constraints, row policies,
triggers and functions (audit_nova_*), and the audit object types the
triggers write (nova_user, nova_role, nova_privilege, nova_impersonation,
nova_data_policy) become lakespace_*. Migration 0130 renames them in the
database. Applied migrations and their rollbacks, reports, design history and
the rebrand tooling keep what they recorded; a line marked
``rebrand-<phase>: keep`` is left as it is. Runs ``cargo fmt`` in ``engine/``.
"""

import re
import subprocess
from pathlib import Path

NAME = re.compile(
    r"(?<![A-Za-z0-9_$])(audit_)?nova_("
    r"impersonation_grants_by_user|policy_attachments_by_policy|impersonation_grants_audit|impersonation_grants_owner|object_privileges_by_role|policy_attachments_audit|policy_attachments_owner|scope_privileges_by_role|object_privileges_audit|object_privileges_owner|user_default_role_check|object_ownership_audit|object_ownership_owner|policy_revision_reader|role_grants_by_granted|scope_privileges_audit|scope_privileges_grant|scope_privileges_owner|user_roles_role_exists|object_ownership_read|policy_revision_owner|impersonation_grants|policy_revision_read|data_policies_audit|data_policies_owner|policy_attachments|user_roles_by_role|object_privileges|role_grants_audit|role_grants_owner|user_default_role|user_role_default|user_roles_revoke|object_ownership|scope_privileges|user_roles_grant|user_roles_owner|policy_revision|user_role_audit|user_role_guard|user_roles_read|user_role_rows|data_policies|impersonation|users_change|users_create|users_remove|data_policy|role_grants|roles_audit|roles_owner|users_owner|user_audit|user_guard|user_roles|users_read|privilege|user_rows|roles|users|role|user"
    r")((?:_\w+)?)(?![A-Za-z0-9_$])"
)
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep")
HISTORY = re.compile(
    r"^(?:backend/metadata_migrations/(?:rollback/)?0(?:0\d\d|1[01]\d|12\d|130)_[^/]+\.sql"
    r"|docs/reports/|docs/benchmarks/|docs/design/|docs/research/|docs/proposals/"
    r"|docs/architecture/[^ ]*/source/|scripts/rebrand/|\.github/rebrand-guard/)"
)


def rename(line: str) -> str:
    if KEEP.search(line):
        return line
    return NAME.sub(lambda m: (m.group(1) or "") + "lakespace_" + m.group(2) + m.group(3), line)


def main() -> None:
    files = subprocess.run(["git", "grep", "-lI", "nova_"],
                           capture_output=True, text=True, check=False).stdout.split()
    changed = 0
    for name in files:
        if HISTORY.match(name):
            continue
        path = Path(name)
        text = path.read_text(encoding="utf-8")
        result = "".join(rename(line) for line in text.splitlines(keepends=True))
        if result != text:
            path.write_text(result, encoding="utf-8")
            changed += 1
    subprocess.run(["cargo", "fmt", "--all"], cwd="engine", check=True)
    print(f"r8f: {changed} files changed")


if __name__ == "__main__":
    main()
