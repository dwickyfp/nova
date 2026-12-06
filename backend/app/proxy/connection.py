"""One client connection, from handshake to ``COM_QUIT``.

The loop here is intentionally sequential: MySQL's text protocol is
request/response, a connection carries one in-flight command, and the proxy has
no state that needs interleaving to stay consistent. Concurrency lives one
level up, in the server's per-connection tasks (``app/proxy/server.py``).

Three ordering rules are load-bearing, and each is a bug the MySQL handshake
protocol will punish immediately:

* The handshake is written **before** anything is read from the client.
* A failed login is an ``ERR`` packet **then** a close — never an ``OK`` and
  never a silent drop. ``auth.authenticate`` raises ``AuthenticationError``
  with a client-safe message, and no traceback ever reaches the wire.
* Sequence ids restart at 1 for every command response. A client counts them.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import ssl
import struct
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING

from app.common.audit import write_audit_log
from app.common.audit_origin import AUDIT_CLIENT
from app.core.security import decrypt_password
from app.modules.access_control import data_tokens
from app.modules.access_control.role_activation import RoleActivationError
from app.observability.metrics import PROXY_QUERIES
from app.proxy import engine_login
from app.proxy.auth import (
    AuthenticatedUser,
    AuthenticationError,
    StarRocksLogin,
    open_starrocks_login,
)
from app.proxy.executor import PrepareRefused, ProxyQueryExecutor, WireResult
from app.proxy.protocol import (
    CLIENT_DEPRECATE_EOF,
    CLIENT_MULTI_RESULTS,
    COM_CHANGE_USER,
    COM_FIELD_LIST,
    COM_INIT_DB,
    COM_PING,
    COM_QUERY,
    COM_QUIT,
    COM_SET_OPTION,
    COM_STMT_CLOSE,
    COM_STMT_EXECUTE,
    COM_STMT_FETCH,
    COM_STMT_PREPARE,
    COM_STMT_RESET,
    COM_STMT_SEND_LONG_DATA,
    DEFAULT_SERVER_STATUS,
    ER_ACCESS_DENIED_ERROR,
    ER_NO_DB_ERROR,
    ER_NOT_SUPPORTED_YET,
    ER_UNKNOWN_COM_ERROR,
    ER_UNKNOWN_STMT_HANDLER,
    MAX_COMMAND_SIZE,
    MAX_FRAME_PAYLOAD,
    SERVER_CAPABILITIES,
    SERVER_MORE_RESULTS_EXISTS,
    ColumnDefinition,
    ProtocolError,
    build_auth_switch_request,
    build_binary_row,
    build_column_definition,
    build_eof_packet,
    build_error_packet,
    build_handshake_packet,
    build_ok_packet,
    build_prepare_ok,
    build_text_row,
    encode_length_encoded_int,
    encode_packet,
    frame_payload,
    generate_scramble,
    parse_handshake_response,
    parse_stmt_execute,
    scramble_native_password,
)
from app.proxy.session import (
    SessionState,
    activate_client_role,
    bind_placeholders,
    connect_database,
    parse_prepared_statement,
    placeholder_spans,
    quote_database_target,
    split_statements,
    sql_literal,
)
from app.proxy.tls_stream import TLSStream

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from app.proxy.protocol import HandshakeResponse
    from app.sql_frontend.engine.port import EngineSession

logger = logging.getLogger(__name__)

#: Commands that touch the engine. On a data-token connection each one first
#: re-checks the LakeSpace session the connection is bound to.
_TOKEN_CHECKED_COMMANDS = frozenset(
    {
        COM_QUERY,
        COM_INIT_DB,
        COM_STMT_PREPARE,
        COM_STMT_EXECUTE,
        COM_STMT_FETCH,
        COM_FIELD_LIST,
        COM_CHANGE_USER,
    }
)


class PreparedStatement:
    """A ``COM_STMT_PREPARE`` statement held by the proxy until it is closed."""

    def __init__(self, sql: str, num_params: int) -> None:
        self.sql = sql
        self.num_params = num_params
        self.types: list[tuple[int, int]] | None = None
        self.long_data: dict[int, bytes] = {}


@dataclass
class ConnectionContext:
    """Everything one connection needs for the length of its life."""

    connection_id: int
    peer: str
    session: SessionState
    capabilities: int = SERVER_CAPABILITIES
    user: AuthenticatedUser | None = None
    session_id: str | None = None
    connection: EngineSession | None = None
    upstream: StarRocksLogin | None = None
    #: Set when a sandbox client logged in with a data token: the LakeSpace
    #: session, role and context version the connection is bound to.
    token_binding: data_tokens.TokenBinding | None = None


class ProxyConnection:
    """Handles one accepted socket."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        *,
        connection_id: int,
        read_timeout: float = 300.0,
        tls: ssl.SSLContext | None = None,
    ) -> None:
        self._socket = (reader, writer)
        #: The socket's streams, or a ``TLSStream`` over them once upgraded.
        self._reader: asyncio.StreamReader | TLSStream = reader
        self._writer: asyncio.StreamWriter | TLSStream = writer
        self._read_timeout = read_timeout
        #: Set on the gateway engine: the login is then TLS-only
        #: ``caching_sha2_password`` against the user store.
        self._tls = tls
        self._ctx = ConnectionContext(
            connection_id=connection_id,
            peer=self._peer_name(writer),
            session=SessionState(),
        )
        self._peer_host = self._peer_name(writer).rsplit(":", 1)[0]
        self._sessions = contextlib.AsyncExitStack()
        self._executor = ProxyQueryExecutor(self._ctx.session)
        self._closing = False
        #: Sequence id the next response starts at: one past the client's
        #: last frame of the current command.
        self._response_sequence = 1
        #: Binary-protocol prepared statements of this connection.
        self._statements: dict[int, PreparedStatement] = {}
        self._next_statement_id = 0

    @staticmethod
    def _peer_name(writer: asyncio.StreamWriter) -> str:
        try:
            peer = writer.get_extra_info("peername")
        except Exception:
            peer = None
        if isinstance(peer, tuple) and peer:
            return f"{peer[0]}:{peer[1]}"
        return str(peer or "unknown")

    # ── Socket helpers ────────────────────────────────────────────────────

    async def _read_packet(self) -> bytes:
        """Read one logical packet, reassembling continuation frames.

        A client splits a payload longer than 0xFFFFFF bytes into frames of
        exactly that length followed by a shorter (possibly empty) one. Each
        header is read first and the running total bounded before the body is
        read, so a peer cannot make the proxy allocate an arbitrary buffer.
        The response to this packet continues the client's sequence numbers.
        """
        payload = bytearray()
        while True:
            header = await asyncio.wait_for(
                self._reader.readexactly(4), timeout=self._read_timeout
            )
            length = int.from_bytes(header[:3], "little")
            if len(payload) + length > MAX_COMMAND_SIZE:
                total = len(payload) + length
                raise ProtocolError(f"packet of {total} bytes exceeds the proxy limit")
            if length:
                payload += await asyncio.wait_for(
                    self._reader.readexactly(length), timeout=self._read_timeout
                )
            self._response_sequence = (header[3] + 1) % 256
            if length < MAX_FRAME_PAYLOAD:
                return bytes(payload)

    async def _write_payloads(
        self, payloads: list[bytes], *, start_sequence: int | None = None
    ) -> int:
        """Write payloads as consecutive packets; returns the next sequence id."""
        sequence = self._response_sequence if start_sequence is None else start_sequence
        # One write per batch: a transport write per packet costs a syscall per
        # result row.
        buffer = bytearray()
        for payload in payloads:
            frames, sequence = frame_payload(payload, sequence)
            buffer += frames
        self._writer.write(bytes(buffer))
        await self._writer.drain()
        return sequence

    async def _write_error(self, code: int, message: str, *, sequence: int | None = None) -> None:
        """Write an ERR packet.

        ``sequence`` defaults to the command's response sequence (1 for a
        single-frame command, which was sequence 0). Handshake-phase failures are sequence
        2 instead — the server handshake was 0 and the client's response was 1
        — so those call sites pass it explicitly. A sequence the client does not
        expect makes it discard the packet and report a lost connection instead
        of the error LakeSpace actually sent.
        """
        payload = build_error_packet(code, message, capabilities=self._ctx.capabilities)
        await self._write_payloads([payload], start_sequence=sequence)

    # ── Lifecycle ─────────────────────────────────────────────────────────

    async def run(self) -> None:
        client_token = AUDIT_CLIENT.set("sql")
        try:
            if not await self._handshake():
                return
            await self._command_loop()
        except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError):
            logger.debug("[%s] client %s disconnected", self._ctx.connection_id, self._ctx.peer)
        except TimeoutError:
            logger.info("[%s] client %s timed out", self._ctx.connection_id, self._ctx.peer)
        except ProtocolError as exc:
            logger.info(
                "[%s] protocol error from %s: %s", self._ctx.connection_id, self._ctx.peer, exc
            )
        except Exception:
            # Never let an unhandled error take the listener down with it.
            logger.exception(
                "[%s] unexpected error for %s", self._ctx.connection_id, self._ctx.peer
            )
        finally:
            AUDIT_CLIENT.reset(client_token)
            await self._close()

    async def _close(self) -> None:
        if self._closing:
            return
        self._closing = True
        # Before authentication finishes the relay still owns the handshake socket.
        if self._ctx.upstream is not None:
            with contextlib.suppress(Exception):
                await self._ctx.upstream.close()
        with contextlib.suppress(Exception):
            await self._sessions.aclose()
        try:
            self._writer.close()
            await self._writer.wait_closed()
        except Exception:
            pass

    # ── Handshake ─────────────────────────────────────────────────────────

    async def _handshake(self) -> bool:
        """Negotiate, authenticate, and answer ``OK`` or ``ERR``.

        The negotiated capability set is the intersection of what LakeSpace offers
        and what the client asks for. The intersection is what every later
        packet shape is computed from — in particular whether result sets are
        ``EOF``-delimited or ``OK``-delimited — so it is stored on the context
        rather than recomputed at each write site.
        """
        if self._tls is not None:
            return await self._handshake_tls(self._tls)
        # StarRocks' own challenge, relayed. The proxy never sees a password:
        # the client derives its response from this scramble, the proxy passes
        # the response back on the same upstream socket, and StarRocks — which
        # holds the hash — decides. A fresh upstream login per client gives a
        # fresh scramble, which is what makes the relayed response single-use.
        # See app/proxy/auth.py for why the other designs fail.
        try:
            upstream = await open_starrocks_login()
        except AuthenticationError as exc:
            logger.error(
                "[%s] cannot open a StarRocks login: %s",
                self._ctx.connection_id,
                exc.message,
            )
            await self._write_error(
                ER_ACCESS_DENIED_ERROR,
                "Authentication service unavailable",
                sequence=0,
            )
            return False

        self._ctx.upstream = upstream
        if upstream.connection_id:
            self._ctx.connection_id = upstream.connection_id
        handshake = build_handshake_packet(self._ctx.connection_id, upstream.scramble)
        self._writer.write(encode_packet(handshake, 0))
        await self._writer.drain()

        try:
            response_payload = await self._read_packet()
        except asyncio.IncompleteReadError:
            logger.debug(
                "[%s] client %s left before the handshake response",
                self._ctx.connection_id,
                self._ctx.peer,
            )
            return False

        try:
            response = parse_handshake_response(response_payload)
        except ProtocolError as exc:
            await self._write_error(ER_ACCESS_DENIED_ERROR, f"Access denied: {exc}", sequence=2)
            return False

        self._ctx.capabilities = response.capabilities & SERVER_CAPABILITIES

        auth_response = response.auth_response
        delegated: data_tokens.TokenSession | None = None
        binding = await self._match_data_token(
            lambda purpose: data_tokens.match(
                response.username, upstream.scramble, response.auth_response, purpose=purpose
            )
        )
        if binding is not None:
            try:
                token_session = await data_tokens.verify_binding(binding)
            except data_tokens.DataTokenError as exc:
                await self._audit_token_refusal(response.username, binding, str(exc))
                await self._write_error(
                    ER_ACCESS_DENIED_ERROR,
                    f"Access denied for user '{response.username}'",
                    sequence=2,
                )
                return False
            self._ctx.token_binding = binding
            if token_session.delegated:
                # A background run has no password: the engine session is
                # opened below through the worker account's impersonation.
                delegated = token_session
            else:
                # The token proved the client is a sandbox acting for this
                # LakeSpace session. The engine login is then completed with the
                # session's own credential against StarRocks' scramble, so
                # the engine authenticates the principal as for a relay.
                auth_response = scramble_native_password(
                    decrypt_password(token_session.encrypted_password), upstream.scramble
                )

        try:
            if delegated is None:
                await upstream.finish(
                    username=response.username,
                    auth_response=auth_response,
                    database=response.database,
                )
        except AuthenticationError as exc:
            logger.info(
                "[%s] authentication failed for %r from %s",
                self._ctx.connection_id,
                response.username,
                self._ctx.peer,
            )
            # ERR then close, in that order. No OK packet, no traceback.
            await self._write_error(exc.code, exc.message, sequence=2)
            return False

        self._ctx.session_id = str(uuid.uuid4())
        if delegated is not None:
            await upstream.close()
            self._ctx.upstream = None
            if not await self._open_delegated_session(delegated, sequence=2):
                return False
        else:
            # The upstream stays owned by _close() until the session stack holds it.
            self._ctx.connection = await self._sessions.enter_async_context(
                upstream.client_session(session_id=self._ctx.session_id)
            )
            self._ctx.upstream = None

        connection = self._ctx.connection
        if connection is not None and getattr(connection, "is_engine_session", False) is True:
            connection.pin_to_client()

        requested_role = response.connect_attrs.get("nova_role") or None
        if self._ctx.token_binding is not None:
            requested_role = self._ctx.token_binding.active_role
        try:
            active_role, assignments = await activate_client_role(
                self._ctx.connection,
                principal=response.username,
                requested_role=requested_role,
            )
        except RoleActivationError as exc:
            logger.info(
                "[%s] role activation failed for %r from %s",
                self._ctx.connection_id,
                response.username,
                self._ctx.peer,
            )
            await self._write_error(ER_ACCESS_DENIED_ERROR, str(exc), sequence=2)
            return False

        binding = self._ctx.token_binding
        if binding is not None and active_role != binding.active_role:
            await self._write_error(
                ER_ACCESS_DENIED_ERROR,
                "The LakeSpace session's active role is unavailable",
                sequence=2,
            )
            return False

        self._ctx.session.establish_security(
            principal=response.username,
            assigned_roles=assignments.assigned_roles,
            default_role=assignments.default_role or "",
            active_role=active_role,
        )
        self._ctx.session.role_locked = self._ctx.token_binding is not None
        self._ctx.session.notebook_connection = bool(
            self._ctx.token_binding is not None and self._ctx.token_binding.notebook
        )

        # The handshake used sequence 0 and the client's response used 1, so the
        # login verdict continues at 2. Starting at 1 makes the client see a
        # replayed sequence number and drop the connection before it ever sends
        # a command.
        await self._accept_login(
            response.username, response.database, session_id=self._ctx.session_id, sequence=2
        )
        return True

    async def _accept_login(
        self, username: str, requested_database: str | None, *, session_id: str | None,
        sequence: int,
    ) -> None:
        """Record the signed-in user and answer the login with ``OK``."""
        database = connect_database(requested_database)
        self._ctx.user = AuthenticatedUser(username=username, database=database)
        if database:
            self._ctx.session.set_database(database)
        self._ctx.session_id = session_id
        logger.info(
            "[%s] user %r connected from %s (database=%s)",
            self._ctx.connection_id,
            username,
            self._ctx.peer,
            self._ctx.session.database or "-",
        )
        await self._write_payloads(
            [build_ok_packet(0, 0, capabilities=self._ctx.capabilities)],
            start_sequence=sequence,
        )

    async def _handshake_tls(self, tls: ssl.SSLContext) -> bool:
        """Sign in against the user store over TLS (see ``engine_login``).

        Sequence ids run on from the client's packets: handshake 0, SSL request
        1, handshake response 2, then each exchange one step further.
        """
        scramble = generate_scramble()
        self._ctx.capabilities = engine_login.TLS_CAPABILITIES
        handshake = build_handshake_packet(
            self._ctx.connection_id,
            scramble,
            capabilities=engine_login.TLS_CAPABILITIES,
            auth_plugin=engine_login.CACHING_SHA2_PASSWORD,
        )
        self._writer.write(encode_packet(handshake, 0))
        await self._writer.drain()
        try:
            first = await self._read_packet()
        except asyncio.IncompleteReadError:
            return False
        if not engine_login.is_ssl_request(first):
            # Refused before the client sends a credential in clear.
            logger.info(
                "[%s] plaintext login refused from %s", self._ctx.connection_id, self._ctx.peer
            )
            await self._write_error(
                engine_login.ER_SECURE_TRANSPORT_REQUIRED,
                engine_login.TLS_REQUIRED,
                sequence=self._response_sequence,
            )
            return False
        stream = TLSStream(*self._socket, tls)
        try:
            await stream.handshake(min(self._read_timeout, 30.0))
        except (ssl.SSLError, OSError, TimeoutError):
            logger.info(
                "[%s] TLS handshake failed with %s", self._ctx.connection_id, self._ctx.peer
            )
            return False
        self._reader = self._writer = stream

        try:
            response = parse_handshake_response(await self._read_packet())
        except ProtocolError as exc:
            await self._write_error(
                ER_ACCESS_DENIED_ERROR, f"Access denied: {exc}", sequence=self._response_sequence
            )
            return False
        self._ctx.capabilities = response.capabilities & engine_login.TLS_CAPABILITIES

        try:
            password = await self._full_password(
                response.auth_plugin, response.auth_response, scramble
            )
            # A sandbox's data token is matched before the user store, so a
            # token never counts as a failed sign-in towards a lockout.
            binding = await self._match_data_token(
                lambda purpose: data_tokens.match_password(
                    response.username, password, purpose=purpose
                )
            )
            if binding is not None:
                return await self._token_login_tls(response, binding)
            user = await engine_login.sign_in(response.username, password)
            session_id = str(uuid.uuid4())
            self._ctx.connection, identity = await engine_login.open_engine_session(
                self._sessions,
                user,
                requested_role=response.connect_attrs.get("nova_role") or None,
                session_id=session_id,
            )
        except engine_login.LoginRefused as refused:
            logger.info(
                "[%s] login refused for %r from %s",
                self._ctx.connection_id,
                response.username,
                self._ctx.peer,
            )
            await self._write_error(
                refused.code, refused.message, sequence=self._response_sequence
            )
            return False

        roles = tuple(sorted(user.roles))
        self._ctx.session.establish_security(
            principal=user.name,
            assigned_roles=roles,
            default_role=user.default_role,
            active_role=identity.active_role,
        )
        await self._accept_login(
            user.name, response.database, session_id=session_id,
            sequence=self._response_sequence,
        )
        return True

    async def _token_login_tls(
        self, response: HandshakeResponse, binding: data_tokens.TokenBinding
    ) -> bool:
        """Sign a sandbox in with its data token on the gateway engine.

        The connection runs as the web session the token was minted for, with
        that session's role pinned, until the binding stops holding. A
        scheduled run's token runs as its owner under its signed run grant.
        """
        from app.modules.task_orchestration.delegation import DelegationError, check_principal

        try:
            token_session = await data_tokens.verify_binding(binding)
            if token_session.delegated:
                # A scheduled run: verify_binding has checked its signed run
                # grant. Privileged and service accounts are never delegated to.
                check_principal(token_session.username)
            self._ctx.connection = await engine_login.open_token_session(self._sessions, binding)
        except (data_tokens.DataTokenError, DelegationError, engine_login.LoginRefused) as exc:
            await self._audit_token_refusal(response.username, binding, str(exc))
            await self._write_error(
                ER_ACCESS_DENIED_ERROR,
                f"Access denied for user '{response.username}'",
                sequence=self._response_sequence,
            )
            return False
        self._ctx.token_binding = binding
        self._ctx.session.establish_security(
            principal=binding.username,
            assigned_roles=(binding.active_role,),
            default_role=binding.active_role,
            active_role=binding.active_role,
        )
        self._ctx.session.role_locked = True
        self._ctx.session.notebook_connection = binding.notebook
        await self._accept_login(
            binding.username, response.database, session_id=str(uuid.uuid4()),
            sequence=self._response_sequence,
        )
        return True

    async def _full_password(
        self, plugin: str | None, auth_response: bytes, scramble: bytes
    ) -> str:
        """Ask the client for its password; the fast-auth scramble is ignored.

        A client that started with another plugin is switched to
        ``caching_sha2_password`` first. An empty answer is an empty password:
        the client sends nothing more, and the store refuses it.
        """
        answer = auth_response
        if plugin != engine_login.CACHING_SHA2_PASSWORD.decode():
            await self._write_payloads(
                [build_auth_switch_request(engine_login.CACHING_SHA2_PASSWORD, scramble)]
            )
            answer = await self._read_packet()
        if not answer or answer == b"\x00":
            return ""
        await self._write_payloads([engine_login.PERFORM_FULL_AUTHENTICATION])
        return engine_login.password_from_full_authentication(await self._read_packet())

    async def _match_data_token(
        self,
        find: Callable[[data_tokens.TokenPurpose], Awaitable[data_tokens.TokenBinding | None]],
    ) -> data_tokens.TokenBinding | None:
        """Return the data token the client signed in with, if any.

        A notebook or task token is considered only from a sandbox network.
        Anything else, or any lookup failure, falls through to the ordinary
        login: the StarRocks relay, which refuses a token it has never seen,
        or the user store on the gateway engine.
        """
        if not data_tokens.sandbox_peer_allowed(self._peer_host):
            return None
        for purpose in (data_tokens.NOTEBOOK, data_tokens.TASK):
            try:
                binding = await find(purpose)
            except Exception:
                logger.warning("[%s] data token lookup failed", self._ctx.connection_id)
                continue
            if binding is not None:
                AUDIT_CLIENT.set("notebook" if binding.notebook else None)
                return binding
        return None

    async def _open_delegated_session(
        self, token_session: data_tokens.TokenSession, *, sequence: int
    ) -> bool:
        """Open the owner's engine session for a delegated (background) login."""
        from app.modules.task_orchestration.delegation import DelegationError, owner_session

        try:
            self._ctx.connection = await self._sessions.enter_async_context(
                owner_session(
                    token_session.username, token_session.active_role, token_session.run
                )
            )
        except DelegationError as exc:
            assert self._ctx.token_binding is not None
            await self._audit_token_refusal(
                token_session.username, self._ctx.token_binding, str(exc)
            )
            await self._write_error(
                ER_ACCESS_DENIED_ERROR,
                f"Access denied for user '{token_session.username}'",
                sequence=sequence,
            )
            return False
        return True

    async def _audit_token_refusal(
        self, username: str, binding: data_tokens.TokenBinding, reason: str
    ) -> None:
        logger.info(
            "[%s] Notebook login refused for %r: %s",
            self._ctx.connection_id,
            username,
            reason,
        )
        with contextlib.suppress(Exception):
            await write_audit_log(
                event_type="notebook_proxy_login",
                user_name=username,
                action="NOTEBOOK_PROXY_LOGIN",
                object_type="NOTEBOOK",
                object_name=binding.active_role or "-",
                status="DENIED",
                error_message=reason,
                session_id=binding.session_id,
                active_role=binding.active_role or None,
                security_context_version=binding.security_context_version,
            )

    async def _token_binding_holds(self) -> bool:
        """For a data-token connection, re-check its LakeSpace session before a command.

        A role switch, logout, expired session or stopped runtime ends the
        connection: the sandbox reconnects with a fresh token if it may.
        """
        binding = self._ctx.token_binding
        if binding is None:
            return True
        try:
            await data_tokens.verify_binding(binding)
        except data_tokens.DataTokenError as exc:
            assert self._ctx.user is not None
            await self._audit_token_refusal(self._ctx.user.username, binding, str(exc))
            await self._write_error(ER_ACCESS_DENIED_ERROR, str(exc))
            return False
        return True

    # ── Command loop ──────────────────────────────────────────────────────

    async def _command_loop(self) -> None:
        while True:
            payload = await self._read_packet()
            if not payload:
                # Zero-length packet outside a terminator position: the client
                # is gone or confused. Closing is the only safe answer.
                return

            command = payload[0]
            body = payload[1:]

            if command in _TOKEN_CHECKED_COMMANDS and not await self._token_binding_holds():
                return

            if command == COM_QUIT:
                logger.debug("[%s] COM_QUIT", self._ctx.connection_id)
                return
            if command == COM_PING:
                await self._write_payloads(
                    [build_ok_packet(0, 0, capabilities=self._ctx.capabilities)]
                )
                continue
            if command == COM_QUERY:
                await self._on_query(body)
                continue
            if command == COM_INIT_DB:
                await self._on_init_db(body)
                continue
            if command == COM_STMT_PREPARE:
                await self._on_stmt_prepare(body)
                continue
            if command == COM_STMT_EXECUTE:
                await self._on_stmt_execute(body)
                continue
            if command == COM_STMT_SEND_LONG_DATA:
                # No response, by protocol.
                self._on_stmt_long_data(body)
                continue
            if command == COM_STMT_CLOSE:
                # No response, by protocol.
                if len(body) >= 4:
                    self._statements.pop(int.from_bytes(body[:4], "little"), None)
                continue
            if command == COM_STMT_RESET:
                statement = self._statements.get(int.from_bytes(body[:4], "little"))
                if statement is None:
                    await self._write_error(ER_UNKNOWN_STMT_HANDLER, "Unknown prepared statement")
                else:
                    statement.long_data.clear()
                    await self._write_payloads(
                        [build_ok_packet(0, 0, capabilities=self._ctx.capabilities)]
                    )
                continue
            if command == COM_FIELD_LIST:
                await self._on_field_list(body)
                continue
            if command == COM_SET_OPTION:
                # Connection-level option changes (multi-statement toggle).
                # Acknowledged, not applied: the proxy already handles multi
                # statements through its own splitter and one response shape.
                await self._write_payloads([build_eof_packet_payload(self._ctx.capabilities)])
                continue

            await self._on_unsupported(command)

    async def _on_query(self, body: bytes) -> None:
        assert self._ctx.user is not None
        assert self._ctx.connection is not None
        sql = body.decode("utf-8", errors="surrogateescape")
        sink = WireSink(self)
        try:
            await self._executor.execute_to(
                sql,
                sink,
                username=self._ctx.user.username,
                connection=self._ctx.connection,
                session_id=self._ctx.session_id,
            )
        except (ConnectionError, asyncio.IncompleteReadError):
            raise
        except Exception:
            logger.exception("[%s] query dispatch failed", self._ctx.connection_id)
            if sink.complete:
                return
            sink.errored = True
            await sink.emit(WireResult(error="Query execution failed"), more=False)
        PROXY_QUERIES.labels(status="error" if sink.errored else "success").inc()

    async def _on_init_db(self, body: bytes) -> None:
        """``COM_INIT_DB`` — what the mysql CLI sends for ``use <db>``.

        It is answered by running ``USE`` through the same path as a ``USE``
        statement, so the engine validates the database before the session
        records it; an unknown database is refused here rather than failing
        every later statement.
        """
        database = body.decode("utf-8", errors="surrogateescape").strip()
        if not database:
            await self._write_error(ER_NO_DB_ERROR, "No database selected")
            return
        statement = f"USE {quote_database_target(database)}"
        await self._on_query(statement.encode("utf-8", errors="surrogateescape"))

    async def _on_stmt_prepare(self, body: bytes) -> None:
        """``COM_STMT_PREPARE``: keep the text; nothing reaches the engine yet.

        The statement is syntax-checked with its markers in place (the grammar
        accepts ``?``). Execution binds the parameters as literals and runs the
        text through the same pipeline as ``COM_QUERY``.
        """
        sql = body.decode("utf-8", errors="surrogateescape").strip().rstrip(";").strip()
        from app.modules.query.repository import _runs_its_own_statements

        num_params = len(placeholder_spans(sql))
        if _runs_its_own_statements(self._ctx.connection):
            try:
                assert self._ctx.connection is not None
                analysis = await self._ctx.connection.analyze(sql)
            except Exception:
                await self._write_error(1064, "The engine could not check the prepared statement")
                return
            if (analysis.error or len(analysis.statements) != 1 or analysis.statements[0].error
                    or analysis.statements[0].positional_parameters != num_params
                    or analysis.statements[0].named_parameters):
                await self._write_error(1064, "A prepared statement requires one valid statement")
                return
        else:
            if len(split_statements(sql)) != 1 or parse_prepared_statement(sql) is not None:
                await self._write_error(1064, "A prepared statement holds exactly one statement")
                return
            try:
                from app.sql_frontend.parser import parse_statement_async

                await parse_statement_async(sql)
            except ValueError as exc:
                await self._write_error(1064, str(exc))
                return
        try:
            columns = await self._describe_prepared(sql, num_params)
        except PrepareRefused as refused:
            await self._write_error(refused.part.error_code, refused.part.error or "Access denied")
            return
        self._next_statement_id += 1
        statement_id = self._next_statement_id
        self._statements[statement_id] = PreparedStatement(sql, num_params)
        await self._write_payloads(
            build_prepare_ok(
                statement_id, num_params, capabilities=self._ctx.capabilities, columns=columns
            )
        )

    async def _describe_prepared(self, sql: str, num_params: int) -> list:
        """Announce a prepared query's columns; parameters describe as NULL."""
        if self._ctx.user is None:
            return []
        try:
            described = bind_placeholders(sql, ["NULL"] * num_params) if num_params else sql
        except (ValueError, IndexError):
            return []
        return await self._executor.describe_columns(
            described,
            username=self._ctx.user.username,
            connection=self._ctx.connection,
            session_id=self._ctx.session_id,
        )

    def _on_stmt_long_data(self, body: bytes) -> None:
        if len(body) < 6:
            return
        statement = self._statements.get(int.from_bytes(body[:4], "little"))
        if statement is not None:
            index = int.from_bytes(body[4:6], "little")
            statement.long_data[index] = statement.long_data.get(index, b"") + body[6:]

    async def _on_stmt_execute(self, body: bytes) -> None:
        assert self._ctx.user is not None
        statement_id = int.from_bytes(body[:4], "little") if len(body) >= 4 else -1
        statement = self._statements.get(statement_id)
        if statement is None:
            await self._write_error(ER_UNKNOWN_STMT_HANDLER, "Unknown prepared statement")
            return
        try:
            request = parse_stmt_execute(
                body,
                num_params=statement.num_params,
                previous_types=statement.types,
                long_data=statement.long_data,
            )
            sql = bind_placeholders(statement.sql, [sql_literal(value) for value in request.values])
        except (ProtocolError, ValueError, IndexError, struct.error) as exc:
            await self._write_error(1210, f"Incorrect arguments to EXECUTE: {exc}")
            return
        statement.types = request.types
        statement.long_data.clear()
        sink = WireSink(self, row_encoder=build_binary_row)
        try:
            await self._executor.execute_to(
                sql,
                sink,
                username=self._ctx.user.username,
                connection=self._ctx.connection,
                session_id=self._ctx.session_id,
            )
        except (ConnectionError, asyncio.IncompleteReadError):
            raise
        except Exception:
            logger.exception("[%s] prepared execution failed", self._ctx.connection_id)
            if not sink.complete:
                sink.errored = True
                await sink.emit(WireResult(error="Query execution failed"), more=False)
        PROXY_QUERIES.labels(status="error" if sink.errored else "success").inc()

    async def _on_field_list(self, body: bytes) -> None:
        """``COM_FIELD_LIST``: the column list the mysql CLI uses for completion."""
        assert self._ctx.user is not None
        table, _, _ = body.partition(b"\x00")
        name = table.decode("utf-8", errors="surrogateescape")
        if not name:
            await self._write_error(ER_NO_DB_ERROR, "No table name")
            return
        result = await self._executor.execute(
            "SHOW COLUMNS FROM `" + name.replace("`", "``") + "`",
            username=self._ctx.user.username,
            connection=self._ctx.connection,
            session_id=self._ctx.session_id,
        )
        if result.error is not None:
            await self._write_error(result.error_code, result.error)
            return
        payloads = [
            build_column_definition(ColumnDefinition(name=str(row[0])))
            for row in result.rows
            if row
        ]
        payloads.append(
            build_ok_packet(0, 0, capabilities=self._ctx.capabilities)
            if self._ctx.capabilities & CLIENT_DEPRECATE_EOF
            else build_eof_packet()
        )
        await self._write_payloads(payloads)

    async def _on_unsupported(self, command: int) -> None:
        """Refuse a command LakeSpace does not implement, in MySQL's own idiom.

        ``COM_STMT_PREPARE`` and friends get ``ER_NOT_SUPPORTED_YET`` rather
        than a generic unknown-command error, because that is the code clients
        interpret as "use text protocol instead" — MySQL Connector/J and
        friends fall back cleanly on it. Anything genuinely unknown gets 1047.
        """
        if command == COM_STMT_FETCH:
            await self._write_error(
                ER_NOT_SUPPORTED_YET,
                "Server-side cursors are not supported by the LakeSpace MySQL proxy; "
                "results are returned in full",
            )
            return
        if command == COM_CHANGE_USER:
            await self._write_error(
                ER_NOT_SUPPORTED_YET,
                "COM_CHANGE_USER is not supported by the LakeSpace MySQL proxy; "
                "open a new connection",
            )
            return
        await self._write_error(ER_UNKNOWN_COM_ERROR, f"Unknown command {command}")


class WireSink:
    """Writes the responses of one command to the client, in order.

    Sequence ids run on across every packet of the command. A client that did
    not negotiate ``CLIENT_MULTI_RESULTS`` can read one response per command,
    so responses flagged ``more`` are dropped for it and it receives the final
    one, as a single-result server would answer. ``row_encoder`` switches the
    result rows to the binary protocol for prepared statements.
    """

    def __init__(self, connection: ProxyConnection, *, row_encoder=None):
        self._connection = connection
        self._capabilities = connection._ctx.capabilities
        self._multi = bool(self._capabilities & CLIENT_MULTI_RESULTS)
        self._sequence = connection._response_sequence
        self._row_encoder = row_encoder or build_text_row
        self._suppressed = False
        self.errored = False
        self.complete = False

    def _status(self, more: bool) -> int:
        return DEFAULT_SERVER_STATUS | (SERVER_MORE_RESULTS_EXISTS if more else 0)

    async def _write(self, payloads: list[bytes]) -> None:
        self._sequence = await self._connection._write_payloads(
            payloads, start_sequence=self._sequence
        )

    def _terminator(self, more: bool) -> bytes:
        if self._capabilities & CLIENT_DEPRECATE_EOF:
            return build_ok_packet(
                0, 0, status_flags=self._status(more), capabilities=self._capabilities
            )
        return build_eof_packet(status_flags=self._status(more))

    async def emit(self, part: WireResult, *, more: bool) -> None:
        if part.error is not None:
            self.errored = True
            self.complete = True
            await self._write(
                [build_error_packet(part.error_code, part.error, capabilities=self._capabilities)]
            )
            return
        if not more:
            self.complete = True
        elif not self._multi:
            return
        if part.is_resultset:
            await self.columns(part.columns, more=more)
            await self.rows(part.rows, part.columns)
            await self.end_rows(more=more)
            return
        await self._write(
            [
                build_ok_packet(
                    part.ok_affected,
                    0,
                    status_flags=self._status(more),
                    capabilities=self._capabilities,
                )
            ]
        )

    async def columns(self, columns: list[ColumnDefinition], *, more: bool) -> None:
        self._suppressed = more and not self._multi
        if self._suppressed:
            return
        payloads = [encode_length_encoded_int(len(columns))]
        payloads.extend(build_column_definition(column) for column in columns)
        if not self._capabilities & CLIENT_DEPRECATE_EOF:
            payloads.append(build_eof_packet())
        await self._write(payloads)

    async def rows(self, rows: list[list], columns: list[ColumnDefinition]) -> None:
        if self._suppressed or not rows:
            return
        await self._write([self._row_encoder(list(row), columns) for row in rows])

    async def end_rows(self, *, more: bool) -> None:
        if self._suppressed:
            self._suppressed = False
            return
        if not more:
            self.complete = True
        await self._write([self._terminator(more)])


def build_eof_packet_payload(capabilities: int) -> bytes:
    """``COM_SET_OPTION``'s acknowledgement.

    With ``CLIENT_DEPRECATE_EOF`` negotiated the acknowledgement is an OK
    packet; otherwise it is the classic EOF packet.
    """
    if capabilities & CLIENT_DEPRECATE_EOF:
        return build_ok_packet(0, 0, capabilities=capabilities)
    from app.proxy.protocol import build_eof_packet

    return build_eof_packet()


__all__ = ["ConnectionContext", "ProxyConnection"]
