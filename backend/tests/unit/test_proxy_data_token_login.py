"""Delegated principals for a Python task's data token.

The token login itself is over TLS against the user store and the bound web
session; ``test_proxy_token_tls_login`` covers it. A task run acts for its
owner, so privileged and malformed owner names are never delegated.
"""

from __future__ import annotations

import pytest

from app.core.config import settings
from app.modules.task_orchestration import delegation


@pytest.mark.parametrize(
    "username",
    ["root", "nova_admin", "NOVA_ADMIN", "lakespace_task_worker", "a b", ""],  # rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
)
def test_privileged_and_malformed_principals_are_never_delegated(username, monkeypatch):
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", "lakespace_task_worker")
    with pytest.raises(delegation.DelegationError):
        delegation.check_principal(username)
