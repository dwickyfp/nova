"""Rebrand R3d: the test session refuses the old test setting names."""

from tests.conftest import renamed_test_settings


def test_old_test_settings_are_named_and_others_are_not():
    keys = [
        "NOVA_TEST_FE_MYSQL_PORT",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_BENCH",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_ORCH_SR_HOST",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE",  # rebrand-r3d: keep, rebrand-r4: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "LAKESPACE_TEST_FE_MYSQL_PORT",
        "LAKESPACE_METADATA_HOST",
        "LAKESPACE_SECRET_KEY",
        "NOVA_BENCHMARK",  # rebrand-r8a: keep, rebrand-r8: keep
    ]
    assert renamed_test_settings(keys) == [
        "NOVA_BENCH",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE",  # rebrand-r3d: keep, rebrand-r4: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "NOVA_ORCH_SR_HOST",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
        "NOVA_TEST_FE_MYSQL_PORT",  # rebrand-r3d: keep, rebrand-r8a: keep, rebrand-r8: keep
    ]
