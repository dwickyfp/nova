"""Runtime settings moved to LAKESPACE_* without a fallback (rebrand R5a)."""

from __future__ import annotations

import os
import re
import stat
import subprocess
from pathlib import Path

import pytest

from app.core import renamed_settings
from app.core.renamed_settings import refuse_renamed_settings

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / "scripts" / "rebrand" / "r5a-runtime-env.sh"


def test_old_runtime_settings_stop_the_process_and_name_their_replacements(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text(
        "export NOVA_FERNET_KEY=x\n"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        "# NOVA_SECRET_KEY=y\n"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        "LAKESPACE_ENGINE=lakespace\n"
    )
    environ = {
        "NOVA_METADATA_HOST": "pg",  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_ENGINE": "nova",  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        "LAKESPACE_SYSTEM": "x",
        "NOVA_ENGINE_DB_HOST": "x",  # rebrand-r1: keep, rebrand-r8a: keep, rebrand-r8: keep
        "LAKESPACE_SECRET_KEY": "s",
    }
    with pytest.raises(SystemExit) as refused:
        refuse_renamed_settings(environ, env_file)
    message = str(refused.value)
    assert (
        "NOVA_ENGINE -> LAKESPACE_ENGINE,"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        " NOVA_FERNET_KEY -> LAKESPACE_FERNET_KEY,"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        " NOVA_METADATA_HOST -> LAKESPACE_METADATA_HOST." in message  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    )
    assert "SYSTEM" not in message and "SECRET_KEY" not in message and "pg" not in message


def test_new_names_start_normally(tmp_path):
    refuse_renamed_settings(
        {"LAKESPACE_METADATA_HOST": "pg", "LAKESPACE_DEMO": "x"}, tmp_path / ".env"
    )


def test_the_script_renames_the_same_settings():
    source = SCRIPT.read_text()
    lists = {"FAMILIES": [], "NAMES": []}
    for name, value in re.findall(r"^(FAMILIES|NAMES)\+?='([^']*)'", source, re.M):
        lists[name] += [part for part in value.split("|") if part]
    assert tuple(lists["FAMILIES"]) == renamed_settings.FAMILIES
    assert tuple(lists["NAMES"]) == renamed_settings.NAMES


@pytest.mark.skipif(os.name == "nt", reason="bash script")
def test_deployment_file_mode_renames_keys_only_and_keeps_permissions(tmp_path):
    secret = "NOVA_SECRET_KEY-looking-value"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    deployment = tmp_path / "compose.yaml"
    deployment.write_text(
        "services:\n"
        "  api:\n"
        "    environment:\n"
        f"      NOVA_SECRET_KEY: {secret}\n"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "      - NOVA_PROCESS_ROLE=web\n"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep
        '      "NOVA_METADATA_PORT": "5432"\n'  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "      LAKE: ${NOVA_LAKE_BUCKET:-lake}\n"  # rebrand-r5a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "      NOVA_PLANNER_CLIENT_ID: keep\n"  # rebrand-r7c: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    )
    deployment.chmod(0o600)
    result = subprocess.run(
        [str(SCRIPT), "--deployment-file", str(deployment)],
        cwd=tmp_path, capture_output=True, text=True, check=True,
    )
    text = deployment.read_text()
    assert f"LAKESPACE_SECRET_KEY: {secret}\n" in text
    assert "- LAKESPACE_PROCESS_ROLE=web" in text
    assert '"LAKESPACE_METADATA_PORT": "5432"' in text
    assert "${LAKESPACE_LAKE_BUCKET:-lake}" in text
    assert "NOVA_PLANNER_CLIENT_ID: keep" in text  # rebrand-r7c: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    assert stat.S_IMODE(deployment.stat().st_mode) == 0o600
    assert secret not in result.stdout and "web" not in result.stdout
    assert "renamed 4 setting name(s)" in result.stdout
