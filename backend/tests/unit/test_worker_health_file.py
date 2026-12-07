"""The worker health file and the shell check that reads it without Python."""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

import pytest

from app.observability import metrics

SCRIPT = Path(__file__).resolve().parents[2] / "app" / "worker" / "health.sh"


@pytest.fixture
def health_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("LAKESPACE_HEALTH_DIR", str(tmp_path))
    monkeypatch.setattr(metrics, "_health", {})
    monkeypatch.setattr(metrics, "_health_written", {})
    return tmp_path


def check(health_dir: Path, *args: str, stale: int = 30) -> int:
    env = {
        "PATH": os.environ["PATH"],
        "LAKESPACE_HEALTH_DIR": str(health_dir),
        "WORKER_PROCESS_STALE_SECONDS": str(stale),
    }
    return subprocess.run([str(SCRIPT), *args], env=env, check=False).returncode


def test_the_file_follows_up_ready_and_heartbeat(health_dir: Path) -> None:
    metrics.set_service_up("ml-worker", True)
    assert (health_dir / "ml-worker").read_text().split()[:2] == ["1", "0"]

    metrics.set_metadata_ready("ml-worker", True)
    metrics.heartbeat("ml-worker")
    up, ready, stamp = (health_dir / "ml-worker").read_text().split()
    assert (up, ready) == ("1", "1")
    assert abs(int(stamp) - time.time()) <= 2

    metrics.set_service_up("ml-worker", False)
    assert (health_dir / "ml-worker").read_text().split()[0] == "0"
    assert not list(health_dir.glob("*.tmp"))


def test_heartbeats_rewrite_the_file_at_most_every_few_seconds(
    health_dir: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1000.0]
    monkeypatch.setattr(metrics.time, "time", lambda: clock[0])
    metrics.set_service_up("worker", True)
    metrics.heartbeat("worker")
    path = health_dir / "worker"
    assert path.read_text() == "1 0 1000\n"
    clock[0] += 1
    metrics.heartbeat("worker")
    assert path.read_text() == "1 0 1000\n"
    clock[0] += metrics._HEALTH_REWRITE_SECONDS
    metrics.heartbeat("worker")
    assert path.read_text() == "1 0 1006\n"
    metrics.set_metadata_ready("worker", True)
    assert path.read_text() == "1 1 1006\n"


def test_an_unwritable_directory_does_not_stop_the_workload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    blocked = tmp_path / "file"
    blocked.write_text("")
    monkeypatch.setenv("LAKESPACE_HEALTH_DIR", str(blocked / "sub"))
    monkeypatch.setattr(metrics, "_health", {})
    monkeypatch.setattr(metrics, "_health_written", {})
    metrics.set_service_up("worker", True)
    metrics.heartbeat("worker")


def test_the_check_passes_only_for_a_live_ready_role(health_dir: Path) -> None:
    assert check(health_dir, "task") == 1  # no file yet
    metrics.set_service_up("worker", True)
    metrics.heartbeat("worker")
    assert check(health_dir, "task") == 0
    assert check(health_dir, "task", "--ready") == 1
    metrics.set_metadata_ready("worker", True)
    assert check(health_dir, "task", "--ready") == 0
    metrics.set_service_up("worker", False)
    assert check(health_dir, "task") == 1


def test_the_check_fails_on_a_stale_or_damaged_file(health_dir: Path) -> None:
    path = health_dir / "outbox-worker"
    path.write_text(f"1 1 {int(time.time()) - 31}\n")
    assert check(health_dir, "outbox", "--ready") == 1
    assert check(health_dir, "outbox", "--ready", stale=60) == 0
    path.write_text("1 1 soon\n")
    assert check(health_dir, "outbox") == 1
    path.write_text(f"1 1 {int(time.time()) + 60}\n")
    assert check(health_dir, "outbox") == 1


@pytest.mark.parametrize(
    ("role", "service"),
    [("task", "worker"), ("ml", "ml-worker"), ("outbox", "outbox-worker")],
)
def test_the_check_names_the_same_service_as_the_supervisor(
    health_dir: Path, role: str, service: str,
) -> None:
    from app.worker.supervisor import METRICS_SERVICES

    assert METRICS_SERVICES[role] == service
    (health_dir / service).write_text(f"1 1 {int(time.time())}\n")
    assert check(health_dir, role, "--ready") == 0


def test_every_supervised_role_is_known_to_the_check(health_dir: Path) -> None:
    from app.worker.supervisor import METRICS_SERVICES

    for role, service in METRICS_SERVICES.items():
        (health_dir / service).write_text(f"1 1 {int(time.time())}\n")
        assert check(health_dir, role, "--ready") == 0, role
    assert check(health_dir, "unknown") == 2
