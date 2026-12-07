"""Markers for unit tests that ran on the StarRocks path before LakeSpace became
the only engine. Each is an expected failure until the test is ported to
LakeSpace or retired with the app grammar (W5 R11); ``strict`` makes a test
that starts passing fail, so its marker is removed."""

import pytest

starrocks_path = pytest.mark.xfail(
    reason="Ran on the StarRocks path under the old default engine; port to LakeSpace "
    "or retire with R11 (single-engine follow-up)",
    strict=True,
)
starrocks_dataset_path = pytest.mark.xfail(
    reason="Ran on the StarRocks dataset path; port to a LakeSpace caller-session fake "
    "(single-engine follow-up)",
    strict=True,
)
#: For a parametrized test where only some cases ran on the StarRocks path.
starrocks_path_in_part = pytest.mark.xfail(
    reason="Some cases ran on the StarRocks path under the old default engine; port to "
    "LakeSpace or retire with R11 (single-engine follow-up)",
    strict=False,
)
