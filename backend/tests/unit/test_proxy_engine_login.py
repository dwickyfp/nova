"""The MySQL proxy's sign-in on the LakeSpace engine: TLS-only ``caching_sha2_password``.

The proxy listens on loopback with a certificate generated for the test. The
user store and the gateway are replaced at their boundaries (``LakeSpaceSignIn``
and the engine's ``connect_as_caller``); the real store and gateway are
exercised by ``tests/integration/test_lakespace_proxy_e2e.py``.
"""

from __future__ import annotations

import asyncio
import datetime
import ipaddress
import logging
import ssl
import struct
from contextlib import asynccontextmanager

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from app.core.metadata_db import MetadataUnavailable
from app.modules.access_control.role_activation import RoleActivationError, RoleAssignments
from app.modules.auth.user_store import SignInRefused, StoredUser
from app.proxy import engine_login
from app.proxy import server as server_module
from app.proxy.executor import ProxyQueryExecutor
from app.proxy.protocol import (
    CLIENT_CONNECT_ATTRS,
    CLIENT_PLUGIN_AUTH,
    CLIENT_PROTOCOL_41,
    CLIENT_SECURE_CONNECTION,
    CLIENT_SSL,
    encode_length_encoded_str,
    encode_packet,
)
from app.proxy.server import MySQLProxyServer
from app.proxy.session import SessionState
from app.sql_frontend.engine.lakespace import EngineIdentityRefused

PASSWORD = "correct horse battery staple"


def _certificate(directory) -> tuple[str, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.datetime.now(datetime.UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=1))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    cert_path = directory / "proxy.crt"
    key_path = directory / "proxy.key"
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return str(cert_path), str(key_path)


class Store:
    """``LakeSpaceSignIn`` at its boundary: what it was asked and what it answers."""

    def __init__(self) -> None:
        self.users = {
            "alice": (PASSWORD, StoredUser("alice", frozenset({"analyst", "reader"}), "analyst",
                                           must_change_password=False)),
            "newbie": (PASSWORD, StoredUser("newbie", frozenset({"analyst"}), "analyst",
                                            must_change_password=True)),
        }
        self.locked: set[str] = set()
        self.attempts: list[tuple[str, bool]] = []
        self.down = False

    def __call__(self, _database):
        return self

    async def authenticate(self, name: str, password: str, *, request_id: str = "") -> StoredUser:
        if self.down:
            raise MetadataUnavailable()
        stored = self.users.get(name)
        matched = stored is not None and stored[0] == password and name not in self.locked
        self.attempts.append((name, matched))
        if not matched:
            raise SignInRefused()
        return stored[1]


class Session:
    is_engine_session = True

    def __init__(self, role: str) -> None:
        self.role = role
        self.closed = False
        self.pinned = False

    def pin_to_client(self) -> None:
        self.pinned = True

    async def activate_role(self, requested, *, known_default_role=None):
        if requested != self.role:
            raise RoleActivationError("This session's active role is fixed")
        return self.role, RoleAssignments((self.role,), self.role)


class Engine:
    name = "lakespace"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.opened: list[tuple[str, str, str | None]] = []
        self.sessions: list[Session] = []
        self.refuse: Exception | None = None

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        assert password == ""  # the engine never receives the password

        @asynccontextmanager
        async def opened():
            if self.refuse is not None:
                raise self.refuse
            self.opened.append(
                (identity.principal, identity.active_role, identity.session_id)
            )
            session = Session(identity.active_role)
            self.sessions.append(session)
            try:
                yield session
            finally:
                session.closed = True

        return opened()


@pytest.fixture
def certificate(tmp_path):
    return _certificate(tmp_path)


@pytest.fixture
def store(monkeypatch) -> Store:
    held = Store()
    monkeypatch.setattr(engine_login, "LakeSpaceSignIn", held)
    monkeypatch.setattr(engine_login, "metadata_db", lambda: None)
    return held


@pytest.fixture
def engine(monkeypatch) -> Engine:
    held = Engine()
    monkeypatch.setattr(engine_login, "current_engine", lambda: held, raising=False)
    monkeypatch.setattr(server_module, "current_engine", lambda: held, raising=False)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: held, raising=False)
    return held


@pytest.fixture
async def proxy(monkeypatch, certificate, store, engine):
    from app.core.config import settings

    monkeypatch.setattr(settings, "PROXY_TLS_CERT_FILE", certificate[0])
    monkeypatch.setattr(settings, "PROXY_TLS_KEY_FILE", certificate[1])
    server = MySQLProxyServer(host="127.0.0.1", port=0, read_timeout=5.0)
    await server.start()
    try:
        yield server
    finally:
        await server.stop()


def _client_tls(certificate) -> ssl.SSLContext:
    return ssl.create_default_context(cafile=certificate[0])


class Refused(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(code, message)
        self.code, self.message = code, message


# ── A raw client, for the exchanges a driver hides ───────────────────────


class Raw:
    def __init__(self, reader, writer) -> None:
        self.reader, self.writer = reader, writer

    async def read(self) -> tuple[int, bytes]:
        header = await asyncio.wait_for(self.reader.readexactly(4), 5)
        length = int.from_bytes(header[:3], "little")
        return header[3], await self.reader.readexactly(length)

    async def write(self, payload: bytes, sequence: int) -> None:
        self.writer.write(encode_packet(payload, sequence))
        await self.writer.drain()


_CLIENT_FLAGS = CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH


def _response(
    user: str,
    auth: bytes,
    plugin: bytes,
    *,
    flags: int = _CLIENT_FLAGS,
    role_attribute: bytes = b"lakespace_role",
) -> bytes:
    body = struct.pack("<IIB", flags, 1 << 24, 45) + b"\x00" * 23
    body += user.encode() + b"\x00" + bytes([len(auth)]) + auth + plugin + b"\x00"
    if flags & CLIENT_CONNECT_ATTRS:
        attrs = encode_length_encoded_str(role_attribute) + encode_length_encoded_str(b"reader")
        body += encode_length_encoded_str(attrs)
    return body


async def _raw(proxy, certificate, *, tls: bool = True) -> tuple[Raw, bytes]:
    reader, writer = await asyncio.open_connection("127.0.0.1", proxy.bound_port)
    raw = Raw(reader, writer)
    _, handshake = await raw.read()
    if tls:
        await raw.write(struct.pack("<IIB", _CLIENT_FLAGS | CLIENT_SSL, 1 << 24, 45)
                        + b"\x00" * 23, 1)
        await writer.start_tls(_client_tls(certificate), server_hostname="localhost")
    return raw, handshake


def _error(payload: bytes) -> tuple[int, str]:
    assert payload[0] == 0xFF, payload
    code = int.from_bytes(payload[1:3], "little")
    return code, payload[9:].decode()


async def _connect(proxy, certificate, user: str, password: str) -> None:
    """Sign in as a ``caching_sha2_password`` client over TLS, then quit.

    Raises ``Refused`` with the server's error. (asyncmy cannot be used: it
    never marks a TLS connection secure and asks for the RSA key instead.)
    """
    raw, _ = await _raw(proxy, certificate)
    try:
        await raw.write(
            _response(user, b"\x07" * 32 if password else b"", b"caching_sha2_password"), 2
        )
        _, answer = await raw.read()
        if answer == engine_login.PERFORM_FULL_AUTHENTICATION:
            await raw.write(password.encode() + b"\x00", 4)
            _, answer = await raw.read()
        if answer[0] == 0xFF:
            raise Refused(*_error(answer))
        assert answer[0] == 0x00, answer
        await raw.write(b"\x01", 0)  # COM_QUIT
    finally:
        raw.writer.close()


# ── Driver logins ────────────────────────────────────────────────────────


async def test_a_user_signs_in_over_tls_with_the_default_role(proxy, certificate, store, engine):
    await _connect(proxy, certificate, "alice", PASSWORD)
    assert store.attempts == [("alice", True)]
    principal, role, session_id = engine.opened[0]
    assert (principal, role) == ("alice", "analyst") and session_id
    assert engine.sessions[0].pinned  # never renewed under the client's transaction
    for _ in range(50):  # the connection closes its gateway session
        if engine.sessions[0].closed:
            break
        await asyncio.sleep(0.01)
    assert engine.sessions[0].closed


async def test_the_handshake_offers_tls_and_caching_sha2_only(proxy, certificate):
    raw, handshake = await _raw(proxy, certificate, tls=False)
    raw.writer.close()
    assert handshake.endswith(b"caching_sha2_password\x00")
    lower = int.from_bytes(handshake[handshake.index(b"\x00", 1) + 13:][:2], "little")
    assert lower & CLIENT_SSL


async def test_a_plaintext_client_is_refused_before_it_sends_a_password(
    proxy, certificate, store
):
    raw, _ = await _raw(proxy, certificate, tls=False)
    await raw.write(_response("alice", b"\x01" * 32, b"caching_sha2_password"), 1)
    sequence, payload = await raw.read()
    assert sequence == 2
    assert _error(payload) == (3159, engine_login.TLS_REQUIRED)
    assert store.attempts == []
    assert await raw.reader.read() == b""  # and the connection is closed


@pytest.mark.parametrize(
    ("user", "password", "code"),
    [
        ("alice", "not the password", 1045),
        ("nobody", PASSWORD, 1045),
        ("newbie", PASSWORD, 1862),
    ],
)
async def test_a_refused_password_never_opens_a_gateway_session(
    proxy, certificate, store, engine, user, password, code
):
    with pytest.raises(Refused) as refused:
        await _connect(proxy, certificate, user, password)
    assert refused.value.code == code
    assert engine.opened == []


async def test_a_disabled_user_is_refused_and_the_attempt_counts(
    proxy, certificate, store, engine
):
    store.locked.add("alice")
    with pytest.raises(Refused) as refused:
        await _connect(proxy, certificate, "alice", PASSWORD)
    assert refused.value.code == 1045
    assert store.attempts == [("alice", False)] and engine.opened == []


async def test_an_empty_password_is_checked_by_the_store(proxy, certificate, store, engine):
    with pytest.raises(Refused) as refused:
        await _connect(proxy, certificate, "alice", "")
    assert refused.value.code == 1045
    assert store.attempts == [("alice", False)]  # it counts toward lockout


async def test_a_user_store_outage_is_not_reported_as_a_wrong_password(
    proxy, certificate, store
):
    store.down = True
    with pytest.raises(Refused) as refused:
        await _connect(proxy, certificate, "alice", PASSWORD)
    assert refused.value.code == 1045
    assert engine_login.UNAVAILABLE in refused.value.message


@pytest.mark.parametrize(
    "failure", [EngineIdentityRefused(), RoleActivationError("no grant")]
)
async def test_an_identity_the_gateway_refuses_is_refused(
    proxy, certificate, engine, failure
):
    engine.refuse = failure
    with pytest.raises(Refused) as refused:
        await _connect(proxy, certificate, "alice", PASSWORD)
    assert refused.value.code == 1045


async def test_the_password_is_never_logged(proxy, certificate, store, caplog):
    caplog.set_level(logging.DEBUG)
    await _connect(proxy, certificate, "alice", PASSWORD)
    with pytest.raises(Refused):
        await _connect(proxy, certificate, "alice", PASSWORD + " wrong")
    assert PASSWORD not in caplog.text


# ── Exchanges a driver hides ─────────────────────────────────────────────


async def test_a_client_on_another_plugin_is_switched_then_asked_for_its_password(
    proxy, certificate, store, engine
):
    raw, _ = await _raw(proxy, certificate)
    flags = _CLIENT_FLAGS | CLIENT_SSL | CLIENT_CONNECT_ATTRS
    await raw.write(_response("alice", b"\x02" * 20, b"mysql_native_password", flags=flags), 2)
    sequence, switch = await raw.read()
    assert sequence == 3 and switch.startswith(b"\xfecaching_sha2_password\x00")
    await raw.write(b"\x03" * 32, 4)  # the fast-auth scramble, which is ignored
    sequence, more = await raw.read()
    assert (sequence, more) == (5, engine_login.PERFORM_FULL_AUTHENTICATION)
    await raw.write(PASSWORD.encode() + b"\x00", 6)
    sequence, verdict = await raw.read()
    raw.writer.close()
    assert sequence == 7 and verdict[0] == 0x00
    assert engine.opened[0][:2] == ("alice", "reader")  # the lakespace_role attribute


async def test_the_old_role_attribute_is_refused_before_a_password_is_asked(
    proxy, certificate, store, engine
):
    raw, _ = await _raw(proxy, certificate)
    flags = _CLIENT_FLAGS | CLIENT_SSL | CLIENT_CONNECT_ATTRS
    old = b"nova_role"  # rebrand-r1a: keep, rebrand-r8a: keep, rebrand-r8: keep
    response = _response(
        "alice", b"\x02" * 32, b"caching_sha2_password", flags=flags, role_attribute=old
    )
    await raw.write(response, 2)
    _, verdict = await raw.read()
    raw.writer.close()
    code, message = _error(verdict)
    assert code == 1045 and "lakespace_role" in message
    assert engine.opened == [] and store.attempts == []


async def test_a_request_for_the_rsa_public_key_is_refused(proxy, certificate, store):
    raw, _ = await _raw(proxy, certificate)
    await raw.write(_response("alice", b"\x02" * 32, b"caching_sha2_password"), 2)
    _, more = await raw.read()
    assert more == engine_login.PERFORM_FULL_AUTHENTICATION
    await raw.write(b"\x02", 4)
    _, verdict = await raw.read()
    raw.writer.close()
    assert _error(verdict)[0] == 1045
    assert store.attempts == []


async def test_a_role_the_user_does_not_hold_is_refused(proxy, certificate, store, engine):
    raw, _ = await _raw(proxy, certificate)
    store.users["alice"] = (PASSWORD, StoredUser("alice", frozenset({"analyst"}), "analyst",
                                                 must_change_password=False))
    flags = _CLIENT_FLAGS | CLIENT_SSL | CLIENT_CONNECT_ATTRS
    await raw.write(_response("alice", b"\x02" * 32, b"caching_sha2_password", flags=flags), 2)
    await raw.read()
    await raw.write(PASSWORD.encode() + b"\x00", 4)
    _, verdict = await raw.read()
    raw.writer.close()
    assert _error(verdict)[0] == 1045 and engine.opened == []


# ── Configuration ────────────────────────────────────────────────────────


async def test_the_proxy_does_not_start_on_lakespace_without_a_certificate(monkeypatch, engine):
    from app.core.config import settings

    monkeypatch.setattr(settings, "PROXY_TLS_CERT_FILE", "")
    monkeypatch.setattr(settings, "PROXY_TLS_KEY_FILE", "")
    with pytest.raises(engine_login.ProxyTLSError) as refused:
        await MySQLProxyServer(host="127.0.0.1", port=0).start()
    assert "PROXY_TLS_CERT_FILE" in str(refused.value)


def test_an_unreadable_certificate_is_refused_without_its_path(tmp_path) -> None:
    missing = str(tmp_path / "missing.pem")
    with pytest.raises(engine_login.ProxyTLSError) as refused:
        engine_login.tls_context(missing, missing)
    assert str(tmp_path) not in str(refused.value)


@pytest.mark.parametrize("payload", [b"", b"secret", b"a\x00b\x00", b"\xff\xfe\x00"])
def test_only_a_nul_terminated_utf8_password_is_accepted(payload: bytes) -> None:
    if payload == b"":
        assert not engine_login.is_ssl_request(payload)
    with pytest.raises(engine_login.LoginRefused):
        engine_login.password_from_full_authentication(payload)


# ── Role statements on a fixed-role session ──────────────────────────────


async def test_set_role_cannot_leave_the_role_a_lakespace_connection_signed_in_with() -> None:
    state = SessionState()
    state.establish_security(
        principal="alice", assigned_roles=("analyst", "reader"),
        default_role="analyst", active_role="analyst",
    )
    executor = ProxyQueryExecutor(state)
    session = Session("analyst")
    same = await executor.execute("SET ROLE analyst", username="alice", connection=session)
    assert same.error is None
    other = await executor.execute("SET ROLE reader", username="alice", connection=session)
    assert other.error_code == 1235 and "reconnect" in other.error
    assert state.active_role == "analyst" and state.security_context_version == 1


# ── System variables a driver reads while it connects ────────────────────

_CONNECTOR_J = (
    "/* mysql-connector-j-8.4.0 */SELECT @@session.auto_increment_increment AS "
    "auto_increment_increment, @@character_set_client AS character_set_client, "
    "@@character_set_results AS character_set_results, @@license AS license, "
    "@@lower_case_table_names AS lower_case_table_names, @@max_allowed_packet AS "
    "max_allowed_packet, @@sql_mode AS sql_mode, @@time_zone AS time_zone, "
    "@@transaction_isolation AS transaction_isolation, @@wait_timeout AS wait_timeout"
)


def _executor() -> ProxyQueryExecutor:
    state = SessionState()
    state.establish_security(
        principal="alice", assigned_roles=("analyst",), default_role="analyst",
        active_role="analyst",
    )
    return ProxyQueryExecutor(state)


async def test_a_drivers_variable_read_is_answered_on_the_gateway_engine() -> None:
    from app.core.config import settings

    result = await _executor().execute(
        _CONNECTOR_J, username="alice", connection=Session("analyst")
    )
    assert result.error is None
    assert [column.name for column in result.columns] == [
        "auto_increment_increment", "character_set_client", "character_set_results",
        "license", "lower_case_table_names", "max_allowed_packet", "sql_mode", "time_zone",
        "transaction_isolation", "wait_timeout",
    ]
    assert result.rows == [[
        1, "utf8mb4", None, "Apache-2.0", 0, result.rows[0][5], "STRICT_TRANS_TABLES", "+00:00",
        "REPEATABLE-READ", int(settings.PROXY_READ_TIMEOUT),
    ]]
    cli = await _executor().execute(
        "select @@version_comment limit 1", username="alice", connection=Session("analyst")
    )
    assert cli.columns[0].name == "@@version_comment" and cli.rows == [["MySQL protocol proxy"]]


async def test_an_unknown_variable_is_refused_as_mysql_does() -> None:
    result = await _executor().execute(
        "SELECT @@innodb_buffer_pool_size", username="alice", connection=Session("analyst")
    )
    assert result.error_code == 1193 and "innodb_buffer_pool_size" in result.error


@pytest.mark.parametrize(
    ("statement", "unchanged"),
    [
        ("SET autocommit=1", True),
        ("SET @@session.autocommit = ON", True),
        ("SET character_set_results = NULL", True),
        ("SET SESSION sql_mode = 'STRICT_TRANS_TABLES'", True),
        ("SET SESSION sql_mode = ''", False),
        ("SET autocommit=0", False),
        ("SET time_zone = '+07:00'", False),
        ("SET @autocommit = 1", False),  # a user variable
        ("SET innodb_lock_wait_timeout = 5", False),
    ],
)
def test_only_a_setting_to_its_current_value_is_a_no_op(statement: str, unchanged: bool) -> None:
    from app.proxy import system_variables

    assert system_variables.unchanged_setting(statement) is unchanged


@pytest.mark.parametrize(
    "statement",
    ["SELECT 1", "SELECT @@version, 1", "SELECT name FROM t", "SELECT @x"],
)
def test_anything_but_a_pure_variable_read_goes_to_the_engine(statement: str) -> None:
    from app.proxy import system_variables

    assert system_variables.select(statement) is None
