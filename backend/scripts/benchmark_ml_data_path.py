"""Repeatable ML extraction/preprocessing smoke benchmark; no timing assertions."""

from __future__ import annotations

import argparse
import asyncio
import json
import resource
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
from sklearn.linear_model import LogisticRegression

from app.core.security import encrypt_password
from app.modules.ml_engine.artifacts.serializer import deserialize_bundle, serialize_bundle
from app.modules.ml_engine.execution.budgets import budget_for
from app.modules.ml_engine.execution.job_runner import MLJobRunner
from app.modules.ml_engine.execution.worker import MLWorkerJob, MLWorkerSecurity
from app.modules.ml_engine.preprocessing.preprocessor import FeaturePreprocessor
from app.modules.ml_engine.runtime.model_cache import ModelCache
from app.modules.ml_engine.spec import MLExecutionSpec, MLMode, MLSecurityContext, MLTask


def run(rows: int, batch_size: int) -> dict:
    rng = np.random.default_rng(42)
    started = time.perf_counter()
    batches = []
    for offset in range(0, rows, batch_size):
        count = min(batch_size, rows - offset)
        batches.append(
            pa.record_batch(
                [
                    pa.array(rng.normal(size=count)),
                    pa.array(rng.integers(0, 5, size=count).astype(str)),
                ],
                names=["value", "category"],
            )
        )
    table = pa.Table.from_batches(batches)
    extraction_seconds = time.perf_counter() - started
    legacy_started = time.perf_counter()
    legacy_rows = table.to_pylist()
    legacy_seconds = time.perf_counter() - legacy_started
    preprocessing_started = time.perf_counter()
    preprocessor = FeaturePreprocessor(["value", "category"])
    matrix = preprocessor.fit_transform(table)
    preprocessing_seconds = time.perf_counter() - preprocessing_started
    target = (table.column("value").to_numpy() > 0).astype(int)
    training_started = time.perf_counter()
    model = LogisticRegression(max_iter=200, random_state=42).fit(matrix, target)
    training_seconds = time.perf_counter() - training_started
    prediction_started = time.perf_counter()
    model.predict(matrix)
    prediction_seconds = time.perf_counter() - prediction_started
    payload, checksum = serialize_bundle(
        {
            "task": "classification",
            "model": model,
            "preprocessor": preprocessor,
            "feature_columns": ["value", "category"],
        }
    )
    cache_metrics = asyncio.run(_cache_smoke(payload, checksum))
    peak_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    peak_rss_bytes = int(peak_rss if sys.platform == "darwin" else peak_rss * 1024)
    return {
        "rows": rows,
        "bytes": table.nbytes,
        "batches": len(batches),
        "extraction_rows_per_second": round(rows / extraction_seconds, 2),
        "extraction_mb_per_second": round(table.nbytes / extraction_seconds / 1024 / 1024, 2),
        "legacy_object_rows_per_second": round(rows / legacy_seconds, 2),
        "legacy_python_objects": len(legacy_rows),
        "preprocessing_rows_per_second": round(rows / preprocessing_seconds, 2),
        "training_duration_seconds": round(training_seconds, 6),
        "prediction_rows_per_second": round(rows / prediction_seconds, 2),
        "artifact_bytes": len(payload),
        "model_cache": cache_metrics,
        "matrix_shape": list(matrix.shape),
        "peak_rss_bytes": peak_rss_bytes,
    }


async def _cache_smoke(payload: bytes, checksum: str) -> dict:
    cache = ModelCache(max_models=2, max_bytes=len(payload) * 2, ttl_seconds=60)
    loads = 0

    async def loader():
        nonlocal loads
        loads += 1
        return deserialize_bundle(payload, checksum), len(payload)

    await cache.get_or_load(("benchmark", 1), loader)
    await cache.get_or_load(("benchmark", 1), loader)
    return {**cache.metrics(), "deserializations": loads}


def _peak_rss_bytes() -> int:
    value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(value if sys.platform == "darwin" else value * 1024)


def synthetic_worker_pipeline(training_rows: int, inference_rows: int, batch_size: int) -> dict:
    """Exercise the real worker contract with synthetic input and temporary disk storage."""
    from app.modules.ml_engine.execution import inference_worker, worker
    from app.modules.ml_engine.execution.inference_worker import MLInferenceJob

    class Source:
        transport_used = "synthetic_arrow"

        async def stream(self, sql, security):
            rows = inference_rows if sql == "inference" else training_rows
            for offset in range(0, rows, batch_size):
                values = np.arange(offset, min(offset + batch_size, rows), dtype=np.float64)
                yield pa.record_batch({"value": values, "target": values * 0.5})

    with tempfile.TemporaryDirectory(prefix="lakespace-ml-benchmark-") as directory:

        class LocalStore:
            def put(self, key, payload):
                path = Path(directory, key)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
                return str(path)

            def get(self, uri):
                return Path(uri).read_bytes()

            def delete(self, uri):
                Path(uri).unlink(missing_ok=True)

        worker.PreferredDataSource = Source
        worker.ObjectArtifactStore = LocalStore
        inference_worker.PreferredDataSource = Source
        inference_worker.ObjectArtifactStore = LocalStore
        budget = budget_for(MLMode.BEST)
        security = MLWorkerSecurity(
            "benchmark", encrypt_password(""), "benchmark", None, "analyst", "benchmark"
        )
        result = worker.execute_worker_job(
            MLWorkerJob(
                run_id="synthetic-benchmark",
                spec=MLExecutionSpec(
                    MLTask.REGRESSION,
                    "[encrypted]",
                    MLSecurityContext("benchmark", ""),
                    target_column="target",
                    feature_columns=("value",),
                    algorithm="ridge",
                    mode=MLMode.BEST,
                    budget=budget,
                ),
                normalized_input_sql=encrypt_password("training"),
                encrypted_sql=True,
                security=security,
                artifact_key="model.joblib",
                deadline_at=time.monotonic() + budget.timeout_seconds,
            )
        )
        inference = inference_worker.execute_inference_job(
            MLInferenceJob(
                "synthetic-inference",
                encrypt_password("inference"),
                security,
                {"artifact_uri": result.artifact_uri, "artifact_sha256": result.artifact_sha256},
                "results",
                time.monotonic() + budget.timeout_seconds,
                inference_rows,
                max(inference_rows * 32, 1024),
            )
        )
        inference.pop("result_uri")
        inference["result_destination"] = "temporary_local_disk"
        return {
            "source": "synthetic_arrow",
            "storage": "temporary_local_disk",
            "training_rows": result.extraction.rows_read,
            "training_seconds": result.training_seconds,
            "serialization_seconds": result.serialization_seconds,
            "upload_seconds": result.upload_seconds,
            "artifact_bytes": result.artifact_size,
            "worker_result_ipc_bytes": result.worker_result_ipc_bytes,
            "dataset_ipc_bytes": 0,
            "trained_model_ipc_bytes": 0,
            "inference": inference,
        }


async def run_synthetic_worker(training_rows: int, inference_rows: int, batch_size: int) -> dict:
    runner = MLJobRunner(max_workers=1)
    started = time.monotonic()
    before = _peak_rss_bytes()
    try:
        result = await runner.run(
            synthetic_worker_pipeline,
            training_rows,
            inference_rows,
            batch_size,
            timeout_seconds=300,
        )
    finally:
        runner.close()
    return {
        **result,
        "wall_seconds": time.monotonic() - started,
        "api_peak_rss_growth_bytes": max(0, _peak_rss_bytes() - before),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, default=100_000)
    parser.add_argument("--batch-size", type=int, default=65_536)
    parser.add_argument("--inference-rows", type=int, default=1_000_000)
    args = parser.parse_args()
    output = {"synthetic_columnar": run(args.rows, args.batch_size)}
    output["synthetic_worker_pipeline"] = asyncio.run(
        run_synthetic_worker(args.rows, args.inference_rows, args.batch_size)
    )
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
