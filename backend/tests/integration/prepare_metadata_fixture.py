"""Write a private PG17/TLS test configuration; never start or stop containers."""

from __future__ import annotations

import argparse
import json
import os
import secrets
import subprocess
from pathlib import Path

import yaml
from psycopg.conninfo import make_conninfo

PG_IMAGE = (
    "postgres:17-bookworm@sha256:665dc7b37ac52a17e298511414c21d23ffa4e6a6ef6225b3e5d59c7afb35e994"
)


def _openssl(*arguments: str) -> None:
    subprocess.run(["openssl", *arguments], check=True, capture_output=True, timeout=30)


def _issue_server_certificate(directory: Path) -> None:
    """A throwaway CA (``ca.crt``) and a server certificate it signs.

    The server certificate is an end-entity certificate, not the CA itself:
    libpq accepts a self-signed CA as the server certificate, but strict
    verifiers such as rustls (the engine's policy store client) refuse a CA
    used as an end entity. The CA key is deleted once it has signed.
    """
    ca_key, request = directory / "ca.key", directory / "server.csr"
    extensions = directory / "server.ext"
    try:
        _openssl(
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "7",
            "-subj",
            "/CN=LakeSpace metadata fixture CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
            "-keyout",
            str(ca_key),
            "-out",
            str(directory / "ca.crt"),
        )
        _openssl(
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=localhost",
            "-keyout",
            str(directory / "server.key"),
            "-out",
            str(request),
        )
        extensions.write_text(
            "basicConstraints=critical,CA:FALSE\n"
            "keyUsage=critical,digitalSignature,keyEncipherment\n"
            "extendedKeyUsage=serverAuth\n"
            "subjectAltName=DNS:localhost,DNS:lakespace-metadata-db,IP:127.0.0.1\n"
        )
        _openssl(
            "x509",
            "-req",
            "-in",
            str(request),
            "-CA",
            str(directory / "ca.crt"),
            "-CAkey",
            str(ca_key),
            "-CAcreateserial",
            "-days",
            "7",
            "-sha256",
            "-extfile",
            str(extensions),
            "-out",
            str(directory / "server.crt"),
        )
    finally:
        for leftover in (ca_key, request, extensions, directory / "ca.srl"):
            leftover.unlink(missing_ok=True)


def prepare(directory: Path, *, port: int = 55432) -> None:
    directory = directory.resolve()
    repository = Path(__file__).resolve().parents[3]
    if directory.is_relative_to(repository):
        raise ValueError("Fixture credentials must be outside the repository")
    if not 1024 <= port <= 65535:
        raise ValueError("Fixture port must be an unprivileged TCP port")
    directory.mkdir(mode=0o700, parents=False, exist_ok=False)
    password = secrets.token_urlsafe(32)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::add-mask::{password}")
    _issue_server_certificate(directory)
    (directory / "server.key").chmod(0o600)
    configuration = {
        "services": {
            "lakespace-metadata-db": {
                "image": PG_IMAGE,
                "environment": {
                    "POSTGRES_USER": "lakespace_fixture_owner",
                    "POSTGRES_PASSWORD": password,
                    "POSTGRES_DB": "lakespace_control",
                    "POSTGRES_INITDB_ARGS": "--data-checksums",
                },
                "ports": [f"127.0.0.1:{port}:5432"],
                "cpus": 1,
                "mem_limit": "512m",
                "entrypoint": [
                    "bash",
                    "-ceu",
                    "install -d -o postgres -g postgres -m 0700 /run/nova-tls; "
                    "install -o postgres -g postgres -m 0600 /certs/server.key /run/nova-tls/key; "
                    "install -o postgres -g postgres -m 0644 /certs/server.crt /run/nova-tls/cert; "
                    "exec docker-entrypoint.sh postgres -c ssl=on "
                    "-c ssl_key_file=/run/nova-tls/key -c ssl_cert_file=/run/nova-tls/cert",
                ],
                "volumes": [
                    "lakespace_control_pg:/var/lib/postgresql/data",
                    f"{directory}/server.key:/certs/server.key:ro",
                    f"{directory}/server.crt:/certs/server.crt:ro",
                ],
                "healthcheck": {
                    "test": [
                        "CMD-SHELL",
                        "pg_isready -U lakespace_fixture_owner -d lakespace_control",
                    ],
                    "interval": "2s",
                    "timeout": "3s",
                    "retries": 30,
                },
                "logging": {"driver": "json-file", "options": {"max-size": "5m", "max-file": "2"}},
            },
        },
        "volumes": {
            "lakespace_control_pg": {"name": "${COMPOSE_PROJECT_NAME}_lakespace_control_pg"},
        },
    }
    dsn = make_conninfo(
        host="localhost",
        port=str(port),
        dbname="lakespace_control",
        user="lakespace_fixture_owner",
        password=password,
        sslmode="verify-full",
        sslrootcert=str(directory / "ca.crt"),
    )
    for name, content in (
        ("compose.yaml", yaml.safe_dump(configuration, sort_keys=False)),
        ("connection.json", json.dumps({"admin_dsn": dsn}) + "\n"),
    ):
        with (directory / name).open("x") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(content)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--port", type=int, default=55432)
    args = parser.parse_args()
    prepare(args.directory, port=args.port)
