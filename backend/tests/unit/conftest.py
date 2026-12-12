"""Unit-suite configuration.

NOVA-108 made ``FERNET_KEY`` (and ``SECRET_KEY``) required: the app will not
build a cipher or sign a token without them. The unit suite never runs the
application lifespan, so it does not inherit the fixtures in ``tests/conftest``
— this sets the two keys once per session so tests that exercise encryption use
a real, fixed key instead of the removed per-process fallback.

LakeSpace is the only engine, and some modules build it when imported. The
suite points it at a loopback gateway nothing listens on, with a fixed test
signing key, unless the environment names one. Tests marked
``requires_gateway`` need a real gateway for SQL analysis: with
``LAKESPACE_GATEWAY_BIN`` set they run against it (``gateway_syntax.py``), and
without it they are deselected and reported, never skipped as passes.

Only the unit suite is affected; integration tests configure their own keys via
``tests/conftest.py``.
"""


import pytest
from cryptography.fernet import Fernet
from pydantic import SecretStr

from app.core.config import settings
from tests.unit.caller_session_fake import caller_sessions  # noqa: F401
from tests.unit.caller_session_xfail import (
    CALLER_SESSION_TESTS,
    STILL_FAILING,
    caller_session_key,
    caller_session_on_syntax_gateway,
)
from tests.unit.gateway_syntax import (
    KEY_ID,
    MARKER,
    gateway_binary,
    syntax_gateway,
    use_loopback_defaults,
)
from tests.unit.metadata_fakes import fake_metadata_db  # noqa: F401

use_loopback_defaults()


def pytest_collection_modifyitems(config, items):
    if gateway_binary() is not None:
        for item in items:
            if caller_session_key(item) in STILL_FAILING:
                item.add_marker(caller_session_on_syntax_gateway)
        return
    kept, needs_gateway = [], []
    for item in items:
        (needs_gateway if item.get_closest_marker(MARKER) else kept).append(item)
    if needs_gateway:
        config.hook.pytest_deselected(items=needs_gateway)
        items[:] = kept
        config._lakespace_gateway_deselected = len(needs_gateway)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    """Keep why a listed caller-session test failed, for the run's summary."""
    outcome = yield
    report = outcome.get_result()
    if (
        call.excinfo is not None
        and getattr(report, "wasxfail", None) is not None
        and caller_session_key(item) in STILL_FAILING
    ):
        failures = item.config.__dict__.setdefault("_caller_session_failures", [])
        crash = getattr(call.excinfo.getrepr(style="short"), "reprcrash", None)
        where = f"{crash.path}:{crash.lineno}" if crash is not None else ""
        message = str(call.excinfo.value).splitlines()[0][:300] if str(call.excinfo.value) else ""
        failures.append(f"{item.nodeid} [{call.when}] {call.excinfo.typename}: {message} @ {where}")


def pytest_terminal_summary(terminalreporter, config):
    count = getattr(config, "_lakespace_gateway_deselected", 0)
    if count:
        terminalreporter.write_line(
            f"{count} {MARKER} tests deselected: set LAKESPACE_GATEWAY_BIN to run them"
        )
    failures = getattr(config, "_caller_session_failures", [])
    if failures:
        terminalreporter.section("caller-session tests still failing")
        for line in failures:
            terminalreporter.write_line(line)


@pytest.fixture(scope="session")
def _syntax_gateway():
    binary = gateway_binary()
    assert binary is not None, "requires_gateway tests need LAKESPACE_GATEWAY_BIN"
    with syntax_gateway(binary) as (address, signing_key):
        yield address, signing_key


@pytest.fixture(autouse=True)
def _gateway_for_marked_tests(request, monkeypatch):
    """Point the engine at the session gateway for a ``requires_gateway`` test."""
    if request.node.get_closest_marker(MARKER) is None:
        yield
        return
    from app.sql_frontend.engine import selection

    address, signing_key = request.getfixturevalue("_syntax_gateway")
    monkeypatch.setattr(settings, "LAKESPACE_GATEWAY_LOCATION", f"grpc://{address}")
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_KEY_ID", KEY_ID)
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_SIGNING_KEY", SecretStr(signing_key))
    monkeypatch.setattr(selection, "_ENGINE", None)
    if caller_session_key(request.node) in CALLER_SESSION_TESTS:
        request.getfixturevalue("caller_sessions")
    yield
    monkeypatch.setattr(selection, "_ENGINE", None)


#: Fixed for the whole run so ciphertext written by one test is readable by the
#: next (a per-test key would hide the cross-process bug this issue is about).
UNIT_TEST_FERNET_KEY = Fernet.generate_key().decode()
UNIT_TEST_SECRET_KEY = "unit-test-signing-key-not-for-deployment"


@pytest.fixture(autouse=True, scope="session")
def _required_secrets():
    settings.FERNET_KEY = UNIT_TEST_FERNET_KEY
    settings.SECRET_KEY = UNIT_TEST_SECRET_KEY

    # Both crypto modules cache their Fernet; drop any instance built before the
    # override from an earlier import/collection order.
    from app.common import crypto as crypto_module

    crypto_module._fernet = None

    from app.core import security as security_module

    security_module._fernet = None
    yield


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


@pytest.fixture(autouse=True)
def _no_gateway_tasks(monkeypatch):
    """No gateway here: the Tasks page lists no task made with plain CREATE TASK.

    A test of those tasks replaces ``gateway_graphs._show`` with its own rows.
    """
    from app.modules.task_orchestration import gateway_graphs

    async def show(user, statements):
        return [[] for _ in statements]

    monkeypatch.setattr(gateway_graphs, "_show", show)


@pytest.fixture(autouse=True)
def audit_events(monkeypatch):
    """Audit events this test wrote, recorded instead of sent to PostgreSQL.

    Each item is ``(actor, event, success)``. Tests of the PostgreSQL write
    itself import ``app.common.audit._persist`` before this patch applies.
    """
    from app.common import audit

    events: list = []

    async def record(actor, identity, event, *, success):
        events.append((actor, event, success))

    monkeypatch.setattr(audit, "_persist", record)
    return events


@pytest.fixture(autouse=True)
def _no_held_engine_session(request, monkeypatch):
    """Dataset reads hold one engine session per request; unit tests have no engine.

    Tests of the held session itself are marked ``engine_session`` and see the
    real function, with the connection faked.
    """
    if request.node.get_closest_marker("engine_session"):
        return
    from contextlib import asynccontextmanager

    from app.modules.viz import dataset_service

    @asynccontextmanager
    async def no_session(_user):
        yield

    monkeypatch.setattr(dataset_service, "held_engine_session", no_session)


@pytest.fixture(autouse=True)
def _process_local_consent(monkeypatch):
    """Unit tests have no metadata database: the shared broker stays in memory.

    Durable consent (PG ledger and wakeups) is exercised by
    ``test_assistant_durable_consent.py`` with a ledger double and by the PG17
    suite ``tests/integration/test_metadata_assistant_tool_consents.py``.
    """
    from app.modules.assistant.consent import consent_broker

    monkeypatch.setattr(consent_broker, "_ledger", None)
    monkeypatch.setattr(consent_broker, "_wakeups", None)
