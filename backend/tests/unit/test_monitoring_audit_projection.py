import pytest

from app.modules.monitoring.audit_projection import audit_statement


@pytest.mark.parametrize("sql", [
    "SELECT 'private-value', 0xabcde, 1234567, TRUE, NULL FROM t",
    "SELECT CAST('private-value' AS VARCHAR) FROM t /* private-value */ LIMIT 1234567",
    "SELECT 'unterminated-private-value",
    "SELECT $$private-value$$",
    "SET PASSWORD = 'private-value'",
    "SELECT 1; SELECT 'private-value'",
])
def test_audit_statement_excludes_literals_and_comments(sql):
    projected = audit_statement(sql)
    assert projected
    hidden = ("private-value", "1234567", "0xabcde", "TRUE", "NULL")
    assert all(value not in projected for value in hidden)


def test_audit_grant_hides_target_and_keeps_resource():
    assert audit_statement("GRANT SELECT ON finance_db.* TO ROLE finance_steward;") == (
        "GRANT SELECT ON finance_db.* TO ROLE ?;"
    )
