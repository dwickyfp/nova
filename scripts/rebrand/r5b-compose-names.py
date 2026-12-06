#!/usr/bin/env python3
"""Reapply R5b to tracked deployment files and their callers from the repository root."""

import ast
import re
import subprocess
from pathlib import Path

# Keep explicit lists so an engine principal, an object-store bucket or a
# fixture credential cannot accidentally become a service-name replacement.
SERVICES = """
automation-worker autopilot-worker backend blackbox-exporter catalog-db catalog-test-postgres
engine-bootstrap frontend gateway grafana iceberg-minio-init iceberg-rest ingestion-worker
kafka lake lake-init maintenance-worker metadata-db metadata-test mig-src-be mig-src-fe minio
minio-init ml-worker node-exporter notebook-runtime notebook-worker opensandbox-server
outbox-worker polaris polaris-bootstrap prometheus proxy query ranger-admin ranger-bootstrap
ranger-db ranger-policy-proxy ranger-solr redis redis-exporter scheduler sr-be sr-fe starrocks-be
starrocks-fe starrocks-init worker
""".split()
NAMES = re.compile(r"(?:(?<![\w-])|(?<=:-))nova-(" + "|".join(sorted(SERVICES, key=len, reverse=True))
                   + r")(?![\w-])")
EXCLUDE = (
    "scripts/rebrand/**", ".github/rebrand-guard/**", ".github/scripts/*rebrand_guard.py",
    "docs/reports/**", "docs/benchmarks/**", "docs/testing/**", "docs/research/**",
    "docs/specs/**", "docs/proposals/**", "docs/architecture/*/source/**",
    "docs/architecture/**/*REPORT*.md", "docs/*-20??-??-??*.md", "backend/coverage.xml",
    "backend/metadata_migrations/**", "backend/migrations/**", "engine/crates/*/migrations/**",
)
MOVES = (
    ("docker/nova.yaml", "docker/lakespace.yaml"),
    ("docker/nova-gateway.Dockerfile", "docker/lakespace-gateway.Dockerfile"),
)


def rename_line(line: str) -> str:
    if "nova" not in line or re.search(r"rebrand-r\w+: keep", line):
        return line
    line = line.replace("/opt/nova", "/opt/lakespace")
    line = re.sub(r"(?<![\w.-])nova\.yaml\b", "lakespace.yaml", line)
    # Profiles are selected by Compose and by the operator's scripts.
    line = re.sub(r'(?<=--profile )nova-engine\b|(?<=profiles: \[")nova-engine(?=")'
                  r'|(?<=`)nova-engine(?=` profile)|(?<=the )nova-engine(?= profile)',
                  "lakespace-engine", line)
    if "uid" in line and "nova-prometheus" in line:
        return line
    line = line.replace("profile `nova-engine`", "profile `lakespace-engine`")
    line = line.replace("`nova-engine` Compose profile", "`lakespace-engine` Compose profile")
    if any(marker in line for marker in (
        "mc admin policy", "role/nova-lake", "s3://nova-lake", "LAKE_BUCKET", 'user_name=', 'source="nova-gateway"',
        'capabilities.source) == ("nova", "nova-gateway")',
    )):
        return line
    return NAMES.sub(r"lakespace-\1", line)


def rename_split_queries(source: str) -> str:
    """Rename service names split across adjacent PromQL string literals."""
    lines = source.splitlines(keepends=True)
    nodes = [node for node in ast.walk(ast.parse(source))
             if isinstance(node, ast.Constant) and isinstance(node.value, str)
             and node.end_lineno != node.lineno and NAMES.search(node.value)]
    for node in sorted(nodes, key=lambda item: item.lineno, reverse=True):
        start = node.lineno - 1
        end = node.end_lineno - 1
        prefix = lines[start][:node.col_offset]
        suffix = lines[end][node.end_col_offset:]
        query = NAMES.sub(r"lakespace-\1", node.value)
        # Break only at PromQL separators to keep a host name in one literal.
        chunks = []
        chunk = ""
        for part in re.split(r"(?<=[|, ])", query):
            if chunk and len(prefix) + len(chunk) + len(part) > 96:
                chunks.append(chunk)
                chunk = ""
            chunk += part
        chunks.append(chunk)
        lines[start:end + 1] = ["\n".join(prefix + repr(c) for c in chunks) + suffix]
    return "".join(lines)


def pin_compose_volumes() -> None:
    for pattern in ("backend/docker-compose*.yml", "docker/docker-compose*.yml",
                    "engine/*-stack/compose.yaml", "deploy/production/compose.yaml"):
        for path in Path(".").glob(pattern):
            source = path.read_text()
            # A bare volume inherits <project>_<key>. Keep this true for -p overrides.
            def pin(section: re.Match) -> str:
                return re.sub(
                    r"^  ([\w-]+):(?: \{\})?\n(?!    )",
                    r'  \1:\n    name: "${COMPOSE_PROJECT_NAME}_\1"\n',
                    section.group(), flags=re.M,
                )

            result = re.sub(r"^volumes:\n(?:[ \t#].*\n|\n)*", pin, source, flags=re.M)
            if result != source:
                path.write_text(result)


def main() -> None:
    pin_compose_volumes()
    for old, new in MOVES:
        if Path(old).exists():
            subprocess.run(["git", "mv", old, new], check=True)
    matches = subprocess.run(
        ["git", "grep", "-Ilz", "-e", "nova", "--", ".", *[":!" + p for p in EXCLUDE]],
        capture_output=True,
    )
    if matches.returncode not in (0, 1):
        matches.check_returncode()
    for filename in matches.stdout.split(b"\0"):
        if not filename:
            continue
        path = Path(filename.decode())
        if path.is_symlink():
            continue
        original = path.read_bytes()
        lines = original.decode("utf-8", errors="surrogateescape").splitlines(keepends=True)
        source = "".join(rename_line(line) for line in lines)
        if path.as_posix() == "docker/observability/build_dashboards.py":
            source = rename_split_queries(source)
        renamed = source.encode("utf-8", errors="surrogateescape")
        if renamed != original:
            path.write_bytes(renamed)


if __name__ == "__main__":
    main()
