"""A server-side TLS upgrade of an asyncio stream that is already being read.

MySQL negotiates TLS inside its own protocol: the client sends a 32-byte SSL
request and its TLS ClientHello straight behind it, without waiting for an
answer. By the time the proxy has read the request, the ClientHello is often
already sitting in the ``StreamReader``'s buffer, where
``StreamWriter.start_tls`` never looks, and the handshake stalls until it
times out. ``TLSStream`` instead runs TLS over memory BIOs fed from the same
reader, so bytes already buffered are the first bytes TLS sees.

It offers the subset of the reader and writer interfaces the proxy uses.
"""

from __future__ import annotations

import asyncio
import contextlib
import ssl

_CHUNK = 64 * 1024


class TLSStream:
    """Reader and writer of a TLS session over an accepted connection."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        context: ssl.SSLContext,
    ) -> None:
        self._reader = reader
        self._writer = writer
        self._incoming = ssl.MemoryBIO()
        self._outgoing = ssl.MemoryBIO()
        self._tls = context.wrap_bio(self._incoming, self._outgoing, server_side=True)
        self._plain = bytearray()

    async def handshake(self, timeout: float) -> None:
        """Complete the TLS handshake; raises ``ssl.SSLError``, ``TimeoutError``
        or ``ConnectionError``."""
        async with asyncio.timeout(timeout):
            while True:
                try:
                    self._tls.do_handshake()
                except ssl.SSLWantReadError:
                    await self._flush()
                    await self._receive()
                    continue
                await self._flush()
                return

    async def _flush(self) -> None:
        pending = self._outgoing.read()
        if pending:
            self._writer.write(pending)
            await self._writer.drain()

    async def _receive(self) -> None:
        data = await self._reader.read(_CHUNK)
        if not data:
            raise ConnectionResetError("The client closed the connection during TLS")
        self._incoming.write(data)

    async def readexactly(self, n: int) -> bytes:
        while len(self._plain) < n:
            try:
                chunk = self._tls.read(_CHUNK)
            except ssl.SSLWantReadError:
                # TLS 1.3 sends session tickets after the handshake.
                await self._flush()
                data = await self._reader.read(_CHUNK)
                if not data:
                    raise asyncio.IncompleteReadError(bytes(self._plain), n) from None
                self._incoming.write(data)
                continue
            except ssl.SSLZeroReturnError:
                chunk = b""
            if not chunk:
                raise asyncio.IncompleteReadError(bytes(self._plain), n)
            self._plain += chunk
        data = bytes(self._plain[:n])
        del self._plain[:n]
        return data

    def write(self, data: bytes) -> None:
        self._tls.write(data)
        pending = self._outgoing.read()
        if pending:
            self._writer.write(pending)

    async def drain(self) -> None:
        await self._writer.drain()

    def close(self) -> None:
        with contextlib.suppress(ssl.SSLError, ValueError):
            self._tls.unwrap()  # close_notify; the client's answer is not awaited
        pending = self._outgoing.read()
        if pending and not self._writer.is_closing():
            self._writer.write(pending)
        self._writer.close()

    async def wait_closed(self) -> None:
        await self._writer.wait_closed()

    def get_extra_info(self, name: str, default=None):
        return self._writer.get_extra_info(name, default)


__all__ = ["TLSStream"]
