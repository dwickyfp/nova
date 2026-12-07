"""Tests for strict single-role assignment parsing."""

from app.modules.access_control.role_activation import (
    parse_assigned_roles,
)


def test_parse_all_roles_from_one_show_grants_assignment() -> None:
    rows = [
        (
            "'alice'@'%'",
            None,
            "GRANT 'marketing', 'finance', 'regional_manager' TO 'alice'@'%'",
        )
    ]
    assert parse_assigned_roles(rows) == ["marketing", "finance", "regional_manager"]


def test_ignore_object_privileges_and_role_privilege_targets() -> None:
    rows = [
        ("'alice'@'%'", None, "GRANT SELECT ON analytics.sales TO 'alice'@'%'"),
        (None, None, "GRANT ALL ON *.* TO ROLE ACCOUNTADMIN WITH GRANT OPTION"),
    ]
    assert parse_assigned_roles(rows) == []


def test_unescape_quoted_role_name() -> None:
    rows = [("'alice'@'%'", None, "GRANT 'sales''ops' TO 'alice'@'%'")]
    assert parse_assigned_roles(rows) == ["sales'ops"]
