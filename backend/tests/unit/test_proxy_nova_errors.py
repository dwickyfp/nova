"""Nova errors as MySQL ERR packets (NSQL-ERR-004, MySQL half)."""

from __future__ import annotations

import re
import struct
from pathlib import Path

import pytest

from app.proxy.nova_errors import (
    ER_UNKNOWN_ERROR,
    NOVA_ERRNO,
    error_packet,
    mysql_error,
)
from app.proxy.protocol import ER_ACCESS_DENIED_ERROR
from app.sql_frontend.engine.gateway import GatewayFailure, GatewaySignInRefused

CATALOG = Path(__file__).resolve().parents[3] / "engine/crates/nova-sql/src/error.rs"


def _catalog() -> dict[str, str]:
    """Nova code → SQLSTATE, read from the engine's error catalog."""
    rows = re.findall(
        r'^\s*\w+ => "(NOVA_[A-Z_]+)", "([0-9A-Z]{5})", \w+;$',
        CATALOG.read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    assert rows, "the error catalog format changed; update this parser"
    return dict(rows)


def test_every_catalog_code_has_exactly_one_mysql_errno() -> None:
    assert set(NOVA_ERRNO) == set(_catalog())


def _failure(code: str, sqlstate: str, **fields: str) -> GatewayFailure:
    return GatewayFailure(
        fields.pop("message", "column amout does not exist in sales.public.orders"),
        {"code": code, "sqlstate": sqlstate, **fields},
    )


@pytest.mark.parametrize("code, sqlstate", sorted(_catalog().items()))
def test_each_code_keeps_its_sqlstate_unchanged(code: str, sqlstate: str) -> None:
    error = mysql_error(_failure(code, sqlstate, **{"query-id": "01b2c3d4"}))
    assert error.sqlstate == sqlstate
    assert error.errno == NOVA_ERRNO[code]
    assert error.message.endswith(f"[{code}, query 01b2c3d4]")


def test_the_packet_carries_errno_sqlstate_message_hint_and_query_id() -> None:
    failure = _failure(
        "NOVA_COLUMN_NOT_FOUND", "42703", hint="did you mean amount?", **{"query-id": "q-7"}
    )
    payload = error_packet(failure)
    assert payload[0] == 0xFF
    assert struct.unpack("<H", payload[1:3])[0] == 1054
    assert payload[3:9] == b"#42703"
    assert payload[9:].decode() == (
        "column amout does not exist in sales.public.orders Hint: did you mean amount? "
        "[NOVA_COLUMN_NOT_FOUND, query q-7]"
    )


def test_a_non_ascii_hint_reaches_the_client_as_utf8() -> None:
    payload = error_packet(_failure("NOVA_OBJECT_NOT_FOUND", "42P01", hint='did you mean "café"?'))
    assert 'Hint: did you mean "café"?'.encode() in payload


def test_a_code_without_a_row_maps_to_unknown_error_and_keeps_its_sqlstate() -> None:
    error = mysql_error(_failure("NOVA_SOMETHING_NEW", "22000"))
    assert (error.errno, error.sqlstate) == (ER_UNKNOWN_ERROR, "22000")
    assert error.message.endswith("[NOVA_SOMETHING_NEW]")  # no query ID: none sent


def test_a_malformed_or_missing_sqlstate_falls_back_to_the_general_state() -> None:
    assert mysql_error(_failure("NOVA_INTERNAL_ERROR", "bad")).sqlstate == "HY000"
    bare = mysql_error(GatewayFailure("engine unavailable"))
    assert (bare.errno, bare.sqlstate, bare.message) == (
        ER_UNKNOWN_ERROR, "HY000", "engine unavailable"
    )


def test_a_refused_sign_in_never_says_whether_the_user_exists() -> None:
    refused = GatewaySignInRefused(
        "The gateway refused the identity assertion", {"code": "anything"}
    )
    error = mysql_error(refused, username="alice")
    assert (error.errno, error.sqlstate) == (ER_ACCESS_DENIED_ERROR, "28000")
    assert error.message == "Access denied for user 'alice'"


def test_a_multiline_message_stays_on_one_line() -> None:
    payload = error_packet(_failure("NOVA_SYNTAX_ERROR", "42601", message="bad\n  token"))
    assert b"\n" not in payload and b"bad token" in payload
