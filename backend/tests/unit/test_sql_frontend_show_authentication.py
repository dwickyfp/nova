"""SHOW [ALL] AUTHENTICATION [FOR user] runs as a read-only engine listing.

The grammar labels its two alternatives, so the parser produces
``ShowAllAuthenticationContext`` and ``ShowAuthenticationForUserContext``
instead of a ``...StatementContext``; without explicit builders the frontend
refused them with "No AST builder registered for SQL extension".
"""

import pytest

from app.sql_frontend.ast.builder import ast_builders
from app.sql_frontend.ast.statements import NativeStatement
from app.sql_frontend.parser import parse_statement
from app.sql_frontend.planning.planner import SQLPlanner

FORMS = [
    "SHOW AUTHENTICATION",
    "SHOW ALL AUTHENTICATION",
    "SHOW AUTHENTICATION FOR root",
    "SHOW AUTHENTICATION FOR 'alice'@'%'",
]


@pytest.mark.parametrize("sql", FORMS)
def test_builds_a_read_only_native_statement(sql):
    statement = ast_builders.build(parse_statement(sql))
    assert type(statement) is NativeStatement
    analysis = SQLPlanner().preflight(statement)
    assert analysis.effects.reads_data
    assert not (
        analysis.effects.writes_metadata
        or analysis.effects.changes_security
        or analysis.requires_confirmation
    )
