"""Eval-suite configuration."""

import pytest

# LakeSpace is the only engine: the unit suite's gateway setup applies here
# too (a loopback default, and a session gateway for ``requires_gateway``).
from tests.unit.conftest import (  # noqa: F401
    _gateway_for_marked_tests,
    _process_local_consent,
    _syntax_gateway,
    caller_sessions,
    pytest_collection_modifyitems,
    pytest_runtest_makereport,
    pytest_terminal_summary,
)


@pytest.fixture(autouse=True)
def _no_published_ontology(monkeypatch):
    """No metadata database here: governed queries see no published ontology.

    Ontology tests build their own ``ConceptResolver`` and are unaffected.
    """
    from app.modules.ontology.grounding import concept_resolver
    from app.modules.ontology.resolver import Resolution

    async def no_release(*_args, **_kwargs):
        return Resolution(status="no_release")

    monkeypatch.setattr(concept_resolver, "resolve", no_release)
