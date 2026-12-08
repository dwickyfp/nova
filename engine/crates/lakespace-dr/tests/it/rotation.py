"""Exercise restore with a disposable Polaris principal through actual key rotation."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4


def main(tool, stack_dir, checkpoint):
    stack = Path(stack_dir).resolve()
    env = dict(
        line.split("=", 1)
        for line in (stack / ".env").read_text().splitlines()
        if "=" in line
    )
    uri = env["LAKESPACE_CATALOG_POLARIS_URI"]
    base = uri.removesuffix("/api/catalog") + "/api/management/v1/principals"
    name = "dr_reader_" + uuid4().hex
    headers = {"Polaris-Realm": env["LAKESPACE_POLARIS_REALM"]}
    auth = urlencode(
        {
            "grant_type": "client_credentials",
            "client_id": "root",
            "client_secret": env["POLARIS_ROOT_SECRET"],
            "scope": "PRINCIPAL_ROLE:ALL",
        }
    )
    with urlopen(
        Request(uri + "/v1/oauth/tokens", auth.encode(), headers), timeout=15
    ) as response:
        token = json.load(response)["access_token"]

    def manage(method, suffix="", body=None):
        request = Request(
            base + suffix,
            json.dumps(body).encode() if body else None,
            {
                **headers,
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
            method=method,
        )
        with urlopen(request, timeout=15) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    with tempfile.TemporaryDirectory(prefix="lakespace-dr-reader-") as tmp:
        local = Path(tmp)
        (local / ".env").symlink_to(stack / ".env")

        secret_values = []

        def use(credentials):
            secret_values.extend(
                [credentials["clientId"].encode(), credentials["clientSecret"].encode()]
            )
            path = local / "principals.env"
            with open(
                path, "w", opener=lambda p, flags: os.open(p, flags, 0o600)
            ) as out:
                out.write("LAKESPACE_PLANNER_CLIENT_ID=" + credentials["clientId"] + "\n")
                out.write(
                    "LAKESPACE_PLANNER_CLIENT_SECRET=" + credentials["clientSecret"] + "\n"
                )

        def restore(status):
            drill = uuid4().hex
            args = ["--stack-dir", tmp, "--name", drill]
            run = subprocess.run(
                [tool, "restore", *args, "--checkpoint", checkpoint],
                capture_output=True,
                timeout=120,
            )
            if run.returncode not in (0, 2):
                raise RuntimeError(f"restore exited {run.returncode}")
            try:
                if any(
                    value in run.stdout or value in run.stderr
                    for value in secret_values
                ):
                    raise AssertionError(
                        "restore exposed disposable reader credentials"
                    )
                report = json.loads(run.stdout)
                assert report["status"] == status, (status, report["status"])
                if status == "SAFE_HOLD":
                    assert not next(
                        c["ok"]
                        for c in report["checks"]
                        if c["check"] == "storage reachability"
                    )
            finally:
                subprocess.run(
                    [tool, "discard", *args],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    timeout=30,
                )

        principal = manage(
            "POST",
            body={"principal": {"name": name}, "credentialRotationRequired": False},
        )
        try:
            manage(
                "PUT",
                f"/{name}/principal-roles",
                {"principalRole": {"name": "lakespace_planner"}},
            )
            use(principal["credentials"])
            restore("VERIFIED")
            # The catalog administrator resets this disposable reader's
            # credentials. Keep its old copy on disk for the failing restore.
            current = manage("POST", f"/{name}/reset")
            restore("SAFE_HOLD")
            use(current["credentials"])
            restore("VERIFIED")
        finally:
            manage("DELETE", f"/{name}")


if __name__ == "__main__":
    main(*sys.argv[1:])
