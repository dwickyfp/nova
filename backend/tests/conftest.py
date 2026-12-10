"""Suite-wide test configuration: old test setting names refuse to run.

Integration suites bring their own fixtures (the PostgreSQL 17 metadata store
and the gateway); there is no shared engine stack.
"""

import os
import re

import pytest

#: Test settings renamed NOVA_* -> LAKESPACE_* in rebrand R3d. There is no  # rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
#: fallback: an opt-in test that read only the old name would skip silently.
RENAMED_TEST_SETTING = re.compile(
    r"NOVA_(?:(?:TEST|BENCH|ORCH|SMOKE|SQL_TEST|LIVE|RUN_LIVE|INTELLIGENCE|BROWSER|KILL_PROBE"  # rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    r"|CUSTOM_SQL|QA|STUDIO|STREAM_GATE|MIGRATION_SOURCE|SHARED_DATA|CATALOG_E2E|FRONTEND_RANGER"
    r"|GOVERNED|ONTOLOGY_EVIDENCE|AUTOPILOT_FIXTURE|RETAIL_LAB|ADMIN_TEST"
    r"|NEVA_SQL_PLANNING)_\w+"  # rebrand-r4: keep, rebrand-r8a: keep, rebrand-r8: keep
    r"|BENCH|AI_CASES|GRAMMAR_CASES|RECONCILE_PROBE|POLICY_DECISIONS_BIN|POLICY_EQUIVALENCE_SEEDS"
    r"|RANGER_ORACLE|EQUIVALENCE_REPORT|INSPECT_TEST_CATALOG)"
)


def renamed_test_settings(keys: object) -> list[str]:
    """The old test setting names among ``keys``, sorted."""
    return sorted(key for key in keys if RENAMED_TEST_SETTING.fullmatch(str(key)))


def pytest_configure(config: pytest.Config) -> None:
    old = renamed_test_settings(os.environ)
    if old:
        raise pytest.UsageError(
            f"{', '.join(old)} renamed to LAKESPACE_*: rename them in the environment or run "
            "scripts/rebrand/r3d-test-env.sh --env-file <file> on your env files"
        )
