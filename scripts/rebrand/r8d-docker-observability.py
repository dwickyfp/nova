#!/usr/bin/env python3
"""Rebrand R8d: Docker, the deployment template and observability lose nova.
Idempotent; run from the repository root.

Renames ``nova`` to ``lakespace`` (keeping case) in ``docker/`` (outside the
notebook kernel, which R8b owns), ``deploy/`` and ``scripts/prod-local-up.sh``,
and moves the files whose names carry it:

* Grafana: dashboard files, UIDs and slugs (``lakespace-overview``), the
  Prometheus datasource UID, the dashboard folder and its provisioning file,
  and the Prometheus ``cluster`` label;
* the edge gateway's nginx upstreams and include paths;
* the backend image's entrypoint and the Compose anchors;
* the development engine profile's defaults (Redis password, object store and
  lake users, the lake bucket, the catalog-test logins), its volumes
  (``docker_lakespace_catalog_db``, ``docker_lakespace_engine_state``) and the
  engine state mount ``/lakespace-engine``, as in production;
* CI's report directories and the engine Compose job.

Kept: the Polaris realm an existing deployment was created with (a realm
cannot be renamed; lines marked ``rebrand-r7c: keep``), the backend test
modules that R8a renames, StarRocks names (W5 B2), ticket IDs and docs pages
R8e renames. ``LAKESPACE_ENGINE``, which nothing reads any more, leaves the
production template.

The production deployment's volumes and secret files already carry no old
name, so ``scripts/prod-local-up.sh`` needs no upgrade step: it renders the
template again on every run.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

OWNED = ("docker", "deploy", "scripts/prod-local-up.sh", ".github/workflows")
SKIP = re.compile(r"^docker/notebook-runtime/")

PROTECT = re.compile(
    "|".join(
        (
            # Backend test modules R8a renames.
            r"test_(?:metadata_)?nova_\w+\.py",
            # The policy store's tables, renamed by R8f.
            r"lakespace_meta\.nova_\w+",
            # Names of earlier deployments that the docs describe.
            r"then `nova` if that exists|had the `nova_` prefix|were `nova_\*` before"
            r"|docker_nova_lake\b",
            # The engine catalog stack's own project (R8c).
            r"nova-engine-catalog",
            # StarRocks names (W5 B2), tickets, docs pages (R8e) and history.
            r"NOVA_(?:SYSTEM|DEMO|CATALOG|ANALYTICS|SALES|RETAIL_FIELD)\b",
            r"\bnova_(?:admin|starrocks|system)\b|init_nova_system",
            r"\bNOVA-\d+\b|\bNOVA-[A-Z]+-\d{3}\b",
            r"arch-\d+-nova-[\w-]+\.md|\d+-nova-[\w-]+\.md",
            r"docs/(?:benchmarks|reports|research|specs|testing|proposals)/[\w./-]*",
            # The realm a deployment created before the setting keeps.
            r"LAKESPACE_POLARIS_REALM=nova|realm `nova`|&polaris-realm nova"
            r"|`nova` for a stack created before|before this setting: nova"
            r"|nova\. Polaris cannot rename",
            r"github\.com/dwickyfp/nova\b",
            r"(?i:\w*supernova\w*|\b(?:in|re)novat\w*|unevaluat\w*)",
        )
    )
)
#: The three spellings; ``noValue`` and the like are other words.
OLD = re.compile(r"nova|Nova|NOVA")


def _case(old: str) -> str:
    if old.isupper():
        return "LAKESPACE"
    return "LakeSpace" if old[0].isupper() else "lakespace"


def _rename_line(text: str) -> str:
    out, last = [], 0
    for kept in PROTECT.finditer(text):
        out.append(OLD.sub(lambda m: _case(m.group()), text[last:kept.start()]))
        out.append(kept.group())
        last = kept.end()
    out.append(OLD.sub(lambda m: _case(m.group()), text[last:]))
    return "".join(out)


def rename(text: str) -> str:
    return "".join(
        line if "rebrand-" in line else _rename_line(line)
        for line in text.splitlines(keepends=True)
    )


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in out.split("\0") if name and not SKIP.search(name)]


#: Lines about the engine setting that nothing reads any more.
DEAD_SETTING = re.compile(r"^\s*LAKESPACE_ENGINE: nova\n", re.M)


def main() -> None:
    for name in tracked(*OWNED):
        base = Path(name).name
        if OLD.search(base) and rename(base) != base:
            subprocess.run(["git", "mv", name, str(Path(name).with_name(rename(base)))], check=True)
    for name in tracked(*OWNED):
        path = Path(name)
        raw = path.read_bytes()
        if b"\0" in raw[:8192]:
            continue
        text = raw.decode()
        new = rename(DEAD_SETTING.sub("", text))
        if new != text:
            path.write_bytes(new.encode())


if __name__ == "__main__":
    main()
