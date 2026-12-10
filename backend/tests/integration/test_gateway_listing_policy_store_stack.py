"""Listings on a gateway whose grants come from the policy store.

The gateway runs on the CI catalog stack with the policy store on the
disposable PG17 metadata fixture. A table created through SQL is listed by
``SHOW SCHEMAS``, ``SHOW TABLES`` and Flight SQL ``GetTables`` for a role
that may read it, and by none of them for a role that may not. A role with
no ``USAGE`` on the database sees neither the database (``SHOW DATABASES``,
``GetCatalogs``) nor its schema (``GetDbSchemas``). The role that created
a table lists it with no grant, as its owner reads it. Before the
fix, a listing kept only tables the gateway configuration granted, and with
the policy store the configuration grants nothing, so every listing was
empty while reads by name worked.
"""

from __future__ import annotations

from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from uuid import uuid4

import pyarrow.flight as flight
import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.pipes import migration as m
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient, _any, _bytes_field
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from . import policy_store_seed as seed
from .test_access_control_policy_store_stack import _until
from .test_lakespace_gateway_e2e import KEY, running_gateway
from .test_users_lakespace_privileges_stack import _config

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


def _names(rows: list[dict[str, Any]]) -> set[str]:
    """The ``name`` column of a ``SHOW`` result."""
    return {str(row["name"]) for row in rows}


async def test_show_and_get_tables_list_a_table_created_through_sql(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    suffix = uuid4().hex[:12]
    database, space, orders = f"lst_{suffix}", f"s_{suffix}", f"orders_{suffix}"
    table = f"{database}.{space}.{orders}"
    reader_role, outsider_role = f"reader_{suffix[:8]}", f"outsider_{suffix[:8]}"
    stranger_role = f"stranger_{suffix[:8]}"
    reader, outsider, stranger = f"rea_{suffix[:8]}", f"out_{suffix[:8]}", f"str_{suffix[:8]}"

    await seed.roles(store, reader_role, outsider_role, stranger_role)
    await seed.user(store, reader, [reader_role])
    await seed.user(store, outsider, [outsider_role])
    await seed.user(store, stranger, [stranger_role])  # no grant at all
    config = await _config(store, database)
    await seed.on_database(store, database, reader_role, "USAGE")
    await seed.on_database(store, database, outsider_role, "USAGE")

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        client = GatewayClient("grpc://" + address, timeout_seconds=30)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        cleanup.callback(client.close)
        cleanup.callback(engine._client.close)

        admin = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(admin, f"{database}.{space}")
        await admin(f"CREATE TABLE {table} (id BIGINT NOT NULL)")
        cleanup.push_async_callback(admin, f"DROP TABLE {table}")
        await admin(f"INSERT INTO {table} VALUES (1)")
        await seed.until_accepted(admin, f"GRANT USAGE ON SCHEMA {database}.{space} "
                                         f"TO ROLE {reader_role}")
        await seed.until_accepted(admin, f"GRANT SELECT ON TABLE {table} TO ROLE {reader_role}")

        def assertion(principal: str, role: str) -> str:
            return sign_assertion(KEY, principal=principal, role=role,
                                  security_context_version=1, session=uuid4().hex)

        def listed_by_flight(principal: str, role: str) -> set[str]:
            with client.open_session(assertion(principal, role)) as session:
                return {f"{t.database}.{t.schema}.{t.name}"
                        for t in session.tables(database=database)}

        def flight_rows(principal: str, role: str, command: bytes) -> list[dict[str, Any]]:
            """The rows of a Flight SQL metadata command (GetCatalogs, GetDbSchemas)."""
            with client.open_session(assertion(principal, role)) as session:
                options = session._options()
                descriptor = flight.FlightDescriptor.for_command(command)
                info = client._flight.get_flight_info(descriptor, options)
                return [row for endpoint in info.endpoints
                        for row in client._flight.do_get(endpoint.ticket, options)
                        .read_all().to_pylist()]

        def catalogs(principal: str, role: str) -> set[str]:
            return {str(r["catalog_name"]) for r in
                    flight_rows(principal, role, _any("CommandGetCatalogs", b""))}

        def db_schemas(principal: str, role: str) -> set[str]:
            command = _any("CommandGetDbSchemas", _bytes_field(1, database.encode("utf-8")))
            return {f'{r["catalog_name"]}.{r["db_schema_name"]}'
                    for r in flight_rows(principal, role, command)}

        seen: dict[str, Any] = {}

        async def lists(run: Any, principal: str, role: str) -> bool:
            schemas = _names(await run(f"SHOW SCHEMAS IN DATABASE {database}"))
            tables = _names(await run(f"SHOW TABLES IN SCHEMA {database}.{space}"))
            flight_tables = listed_by_flight(principal, role)
            seen.update(role=role, schemas=schemas, tables=tables, flight=flight_tables)
            return space in schemas and orders in tables and table in flight_tables

        async def until_listed(run: Any, principal: str, role: str, what: str) -> None:
            """Wait for every listing to show the table; on a timeout, say what
            the listings last showed and what the gateway logged about them."""
            try:
                await _until(lambda: lists(run, principal, role), what)
            except AssertionError as timeout:
                audit = (tmp_path / "audit.log").read_text(errors="replace").splitlines()
                logged = [line for line in audit if "lakespace-gateway:" in line]
                raise AssertionError(
                    f"{timeout}; last listed {seen!r}; gateway stderr {logged[-10:]!r}"
                ) from None

        # The administrator and a role granted SELECT see the table in every
        # listing once the grants reach the gateway's snapshot of the store.
        await until_listed(admin, ADMIN.principal, "accountadmin",
                           "the administrator's listings show the table")
        as_reader = m._gateway(SecurityContext(reader, reader_role, session_id="login-" + reader))
        await until_listed(as_reader, reader, reader_role,
                           "the reader's listings show the table")
        assert await as_reader(f"SELECT COUNT(*) AS n FROM {table}") == [{"n": 1}]

        # A role with no grant on the table lists nothing of it.
        as_outsider = m._gateway(
            SecurityContext(outsider, outsider_role, session_id="login-" + outsider))
        shown = _names(await as_outsider(f"SHOW TABLES IN DATABASE {database}"))
        assert orders not in shown
        assert table not in listed_by_flight(outsider, outsider_role)
        assert space not in _names(
            await as_outsider(f"SHOW SCHEMAS IN DATABASE {database}"))
        assert f"{database}.{space}" not in db_schemas(outsider, outsider_role)

        # The reader holds USAGE on the database, so it is listed for them.
        assert database in _names(await as_reader("SHOW DATABASES"))
        assert database in catalogs(reader, reader_role)
        assert f"{database}.{space}" in db_schemas(reader, reader_role)

        # A role with no USAGE on the database sees neither it nor its schema.
        as_stranger = m._gateway(
            SecurityContext(stranger, stranger_role, session_id="login-" + stranger))
        assert database not in _names(await as_stranger("SHOW DATABASES"))
        assert database not in catalogs(stranger, stranger_role)
        assert not {s for s in db_schemas(stranger, stranger_role)
                    if s.startswith(database + ".")}
        assert table not in listed_by_flight(stranger, stranger_role)


async def test_the_creator_lists_its_table_with_no_grant(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    """The role that creates a schema and a table owns them in the policy
    store, and an owner reads its table with no grant, so ``SHOW TABLES``,
    ``information_schema.tables`` and ``GetTables`` list it for that role
    (smoke test, 7 December) and for no role without a grant."""
    suffix = uuid4().hex[:12]
    database, space, orders = f"own_{suffix}", f"s_{suffix}", f"orders_{suffix}"
    table = f"{database}.{space}.{orders}"
    builder_role, outsider_role = f"builder_{suffix[:8]}", f"outsider_{suffix[:8]}"
    builder, outsider = f"bld_{suffix[:8]}", f"out_{suffix[:8]}"

    await seed.roles(store, builder_role, outsider_role)
    await seed.user(store, builder, [builder_role])
    await seed.user(store, outsider, [outsider_role])
    config = await _config(store, database)
    await seed.on_database(store, database, builder_role, "USAGE", "CREATE SCHEMA")
    await seed.on_database(store, database, outsider_role, "USAGE")

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log")
        )
        client = GatewayClient("grpc://" + address, timeout_seconds=30)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        cleanup.callback(client.close)
        cleanup.callback(engine._client.close)

        as_builder = m._gateway(
            SecurityContext(builder, builder_role, session_id="login-" + builder))
        await as_builder(f"CREATE SCHEMA {database}.{space}")
        await as_builder(f"CREATE TABLE {table} (id BIGINT NOT NULL)")
        cleanup.push_async_callback(as_builder, f"DROP TABLE {table}")

        def listed_by_flight(principal: str, role: str) -> set[str]:
            assertion = sign_assertion(KEY, principal=principal, role=role,
                                       security_context_version=1, session=uuid4().hex)
            with client.open_session(assertion) as session:
                return {f"{t.database}.{t.schema}.{t.name}"
                        for t in session.tables(database=database)}

        async def in_information_schema(run: Any) -> bool:
            rows = await run(f"SELECT name FROM {database}.information_schema.tables "
                             f"WHERE schema_name = '{space}'")
            return orders in _names(rows)

        async def lists(run: Any, principal: str, role: str) -> bool:
            tables = _names(await run(f"SHOW TABLES IN SCHEMA {database}.{space}"))
            return (orders in tables and await in_information_schema(run)
                    and table in listed_by_flight(principal, role))

        # No GRANT SELECT is issued: ownership alone lists the table once the
        # store's owner of the new table reaches the gateway's snapshot.
        await _until(lambda: lists(as_builder, builder, builder_role),
                     "the creator's listings show its table")

        as_outsider = m._gateway(
            SecurityContext(outsider, outsider_role, session_id="login-" + outsider))
        assert orders not in _names(await as_outsider(f"SHOW TABLES IN DATABASE {database}"))
        assert not await in_information_schema(as_outsider)
        assert table not in listed_by_flight(outsider, outsider_role)
