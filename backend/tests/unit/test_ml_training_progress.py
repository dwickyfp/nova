from app.modules.ml_engine.execution import progress


def test_weights_come_from_completed_stages_and_rows(monkeypatch):
    tracker = progress.TrainingProgress.create()
    token = progress.current.set(tracker)
    times = iter([1, 21, 65, 85, 95, 101])
    monkeypatch.setattr(progress.time, "monotonic", lambda: next(times))
    try:
        progress.begin("load")
        assert tracker.percent() is None
        weights = dict(zip(progress.STAGES, [20, 44, 20, 10, 6], strict=True))
        tracker.use_history({"stage_seconds": weights, "extraction_rows": 200})
        progress.rows_read(100)
        assert tracker.percent() == 10
        progress.rows_read(300)
        assert tracker.percent() == 20
        progress.begin("split")
        assert tracker.percent() == 20
        progress.begin("fit")
        assert tracker.percent() == 64
        progress.begin("evaluate")
        assert tracker.percent() == 84
        progress.begin("register")
        assert tracker.percent() == 94
        assert tracker.durations() == dict(zip(progress.STAGES, [20, 44, 20, 10, 6], strict=True))
    finally:
        progress.current.reset(token)
