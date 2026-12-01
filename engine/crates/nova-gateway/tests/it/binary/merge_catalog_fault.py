"""Loopback catalog relay for the native Flight MERGE recovery test."""
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit

origin = urlsplit(sys.argv[1])
directory = Path(sys.argv[2])
hop_headers = {"connection", "content-length", "transfer-encoding", "host"}


class CatalogRelay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def relay(self):
        connection = HTTPConnection(origin.hostname, origin.port, timeout=30)
        try:
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            headers = {k: v for k, v in self.headers.items() if k.lower() not in hop_headers}
            path = urlsplit(self.path).path
            if self.command == "POST" and "/tables/" in path:
                with (directory / "table-posts").open("a") as posts:
                    print(path.rsplit("/tables/", 1)[1], file=posts)
            connection.request(self.command, self.path, data or None, headers)
            reply = connection.getresponse()
            body = reply.read()
            barrier = directory / "barrier"
            try:
                gate = barrier.read_text()
            except FileNotFoundError:
                gate = ""
            if gate and reply.status == 200:
                method, table, token = gate.split()
                if self.command == method and urlsplit(self.path).path.endswith("/tables/" + table):
                    (directory / "reached").touch()
                    while not (directory / token).exists():
                        time.sleep(0.01)
            self.send_response(reply.status)
            for k, v in reply.getheaders():
                if k.lower() not in hop_headers:
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            connection.close()

    do_GET = do_HEAD = do_POST = do_DELETE = relay


with ThreadingHTTPServer(("127.0.0.1", 0), CatalogRelay) as server:
    print(f"http://127.0.0.1:{server.server_port}{origin.path}", flush=True)
    server.serve_forever()
