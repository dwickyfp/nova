"""Render deploy/production/compose.yaml into a local deployment file.

    python3 render.py TEMPLATE OUT --tag TAG --host HOST --https-port PORT \
        --schema N --epoch UUID --deployment-id UUID --release SHA --cpus N \
        --worker USER --notebook-proxy-address IP --metadata-database NAME \
        --polaris-realm NAME

Fills every __REQUIRED__ the way an owner would and fits the stack on one
small machine (a laptop's Docker VM): it caps each service's `cpus` at the
VM's CPU count, publishes the edge on 127.0.0.1 only (HTTPS on --https-port,
MySQL on 4406) and shrinks the gateway's query memory, spill and container
limit together so check-compose.py's rules still hold. Nothing else in the
template changes. The output holds no secret: those stay in secrets/.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

#: The gateway on a laptop: 1 GiB query memory, 1 GiB spill in a 2 GiB /tmp,
#: inside a 3 GiB container (memory + /tmp + 1 GiB headroom would be 4 GiB on
#: a server; the tmpfs only takes what is written, so 3 GiB is the ceiling
#: the VM can actually give).
GATEWAY = {
    "LAKESPACE_GATEWAY_POOL_MEMORY_BYTES": "1073741824",
    "LAKESPACE_GATEWAY_POOL_SPILL_BYTES": "1073741824",
    "LAKESPACE_GATEWAY_POOL_MAX_CONCURRENT": "4",
}

#: Settings only a stack on one's own computer takes; the production template
#: leaves them unset. Docker Desktop, which runs this stack on a laptop,
#: resolves host.docker.internal in every container.
LOCAL_ENVIRONMENT = {
    "AI_PROVIDER_LOOPBACK_HOST": "host.docker.internal",
}


def render(text: str, args: argparse.Namespace) -> str:
    def sub(pattern: str, replacement: str, count: int = 0) -> None:
        nonlocal text
        text, found = re.subn(pattern, replacement, text, count=count, flags=re.MULTILINE)
        if not found:
            sys.exit(f"render.py: the template has no match for {pattern!r}")

    sub(r"(image: lakespace-[a-z-]+):__REQUIRED__", rf"\1:{args.tag}")
    sub(r"lakespace-notebook-runtime:__REQUIRED__", f"lakespace-notebook-runtime:{args.tag}")
    sub(r"&public-host __REQUIRED__", f"&public-host {args.host}")
    sub(r"LAKESPACE_PROXY_TLS_NAMES: __REQUIRED__,",
        f"LAKESPACE_PROXY_TLS_NAMES: {args.host},{args.notebook_proxy_address},")
    sub(r"&schema-version __REQUIRED__", f"&schema-version '{args.schema}'")
    sub(r"LAKESPACE_METADATA_EPOCH: __REQUIRED__", f"LAKESPACE_METADATA_EPOCH: {args.epoch}")
    sub(r"LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID: __REQUIRED__",
        f"LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID: {args.deployment_id}")
    sub(r"LAKESPACE_RELEASE: __REQUIRED__", f"LAKESPACE_RELEASE: {args.release}")
    sub(r"NOTEBOOK_PROXY_ADDRESS: __REQUIRED__",
        f"NOTEBOOK_PROXY_ADDRESS: {args.notebook_proxy_address}")
    sub(r"WORKER_IMPERSONATION_USER: __REQUIRED__", f"WORKER_IMPERSONATION_USER: {args.worker}")
    sub(r"WORKER_IMPERSONATION_ROLE: __REQUIRED__", f"WORKER_IMPERSONATION_ROLE: {args.worker}")
    sub(r"&metadata-database lakespace_control$", f"&metadata-database {args.metadata_database}")
    sub(r"&polaris-realm lakespace$", f"&polaris-realm {args.polaris_realm}")
    sub(r'- "443:8443"', f'- "127.0.0.1:{args.https_port}:8443"', 1)
    sub(r'- "4406:4406"', '- "127.0.0.1:4406:4406"', 1)
    # An AI provider at localhost is a model server on this computer, not
    # the container: provider calls go to the host (LOCAL_ENVIRONMENT).
    for name, value in LOCAL_ENVIRONMENT.items():
        sub(r"^(x-app-environment: &app-environment\n)", rf"\1  {name}: {value}\n", 1)

    def cap(match: re.Match[str]) -> str:
        return f"{match.group(1)}{min(float(match.group(2)), args.cpus):.2f}"

    text = re.sub(r"^(\s+cpus: )([0-9.]+)\s*$", cap, text, flags=re.MULTILINE)
    for name, value in GATEWAY.items():
        sub(rf'({name}: )"[0-9]+".*$', rf'\1"{value}"', 1)
    gateway = text.index("  lakespace-gateway:\n")
    head, tail = text[:gateway], text[gateway:]
    tail = tail.replace("- /tmp:size=4g,mode=1777", "- /tmp:size=2g,mode=1777", 1)
    tail = tail.replace("mem_limit: 8g", "mem_limit: 3g", 1)
    text = head + tail
    # A value still to fill; secret-env.sh's own check names the marker too.
    unfilled = [line.strip() for line in text.splitlines()
                if re.search(r"[:=,]\s*__REQUIRED__", line) and not line.lstrip().startswith("#")]
    if unfilled:
        sys.exit(f"render.py: left unfilled: {unfilled[0]}")
    return text


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("template", type=Path)
    parser.add_argument("out", type=Path)
    for name in ("tag", "host", "schema", "epoch", "deployment-id", "release", "worker",
                 "notebook-proxy-address"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--metadata-database", default="lakespace_control")
    parser.add_argument("--polaris-realm", default="lakespace")
    parser.add_argument("--https-port", type=int, default=8443)
    parser.add_argument("--cpus", type=float, required=True)
    args = parser.parse_args()
    args.out.write_text(render(args.template.read_text(), args))


if __name__ == "__main__":
    main()
