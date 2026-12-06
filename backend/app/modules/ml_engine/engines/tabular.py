"""Classification and regression engine with constrained candidate evaluation."""

from __future__ import annotations

from typing import Any

import numpy as np
import pyarrow as pa
from sklearn.model_selection import GroupShuffleSplit, train_test_split
from sklearn.preprocessing import LabelEncoder

from app.core.config import settings
from app.modules.ml_engine.automl.metrics import higher_is_better
from app.modules.ml_engine.automl.router import AutoMLRouter, evaluate_predictions
from app.modules.ml_engine.engines.base import TrainingOutput
from app.modules.ml_engine.execution import progress
from app.modules.ml_engine.execution.deadline import ExecutionDeadline
from app.modules.ml_engine.preprocessing.memory import estimator_matrix
from app.modules.ml_engine.preprocessing.preprocessor import FeaturePreprocessor
from app.modules.ml_engine.preprocessing.profiler import serialize_profiles
from app.modules.ml_engine.spec import InsufficientTrainingRows, MLExecutionSpec, MLTask


def _holdout(
    rows: np.ndarray,
    share: float,
    y: np.ndarray,
    groups: np.ndarray | None,
    task: MLTask,
) -> tuple[np.ndarray, np.ndarray]:
    units = len(np.unique(groups[rows])) if groups is not None else len(rows)
    held_out = max(1, int(np.ceil(round(share * units, 10))))
    if held_out >= units:
        raise ValueError("The requested split needs more distinct groups or rows")
    if groups is not None:
        splitter = GroupShuffleSplit(
            n_splits=1, test_size=held_out, random_state=settings.ML_RANDOM_SEED
        )
        train, holdout = next(splitter.split(rows, groups=groups[rows]))
        return rows[train], rows[holdout]
    stratify = y[rows] if task is MLTask.CLASSIFICATION and len(np.unique(y[rows])) > 1 else None
    return train_test_split(
        rows,
        test_size=held_out,
        random_state=settings.ML_RANDOM_SEED,
        stratify=stratify,
    )


def train_tabular(table: pa.Table, spec: MLExecutionSpec) -> TrainingOutput:
    if spec.target_column not in table.column_names:
        raise ValueError(f"Target column '{spec.target_column}' is not present")
    group_column = spec.parameters.get("group_column")
    if group_column and (
        group_column not in table.column_names
        or group_column == spec.target_column
        or group_column in spec.feature_columns
    ):
        raise ValueError("Choose a grouping column separate from the target and features")
    features = list(spec.feature_columns) or [
        name for name in table.column_names if name not in (spec.target_column, group_column)
    ]
    target = table.column(spec.target_column).to_pandas()
    valid = ~target.isna()
    filtered = table.filter(pa.array(valid.to_numpy()))
    target = target[valid].reset_index(drop=True)
    if filtered.num_rows < 10:
        raise InsufficientTrainingRows("At least 10 rows with a non-null target are required")
    preprocessor = FeaturePreprocessor(features)
    label_encoder = None
    y = target.to_numpy()
    if spec.task is MLTask.CLASSIFICATION and (
        target.dtype == object or str(target.dtype).startswith("string")
    ):
        label_encoder = LabelEncoder()
        y = label_encoder.fit_transform(y)
    test_size = float(spec.parameters.get("test_size", 0.2))
    # Legacy callers used ``0`` to mean "choose a safe default". AutoML still
    # requires a validation holdout, so retain that API behavior without
    # silently scoring on the training rows.
    if test_size <= 0:
        test_size = 0.2
    validation_size = float(spec.parameters.get("validation_size") or 0)
    if validation_size < 0 or not 0 < test_size + validation_size < 1:
        raise ValueError("The validation and test shares must leave rows for training")
    groups = None
    if group_column:
        group_values = filtered.column(group_column)
        if group_values.null_count:
            raise ValueError("The grouping column contains missing values")
        groups = group_values.to_numpy(zero_copy_only=False)
    train, test = _holdout(np.arange(len(y)), test_size, y, groups, spec.task)
    if validation_size:
        train, valid = _holdout(train, validation_size / (1 - test_size), y, groups, spec.task)
    else:
        valid = test
    X_train = preprocessor.fit_transform(filtered.take(train))
    X_valid = preprocessor.transform(filtered.take(valid))
    y_train, y_valid = y[train], y[valid]
    budget = spec.budget
    assert budget is not None
    estimator_parameters = spec.parameters.get("estimator_parameters")
    if estimator_parameters is None:
        # Compatibility for early MLExecutionSpec callers. Runtime controls are
        # removed; every remaining key is treated as an estimator parameter.
        estimator_parameters = {
            key: value
            for key, value in spec.parameters.items()
            if key not in {"test_size", "validation_size", "group_column", "data_freshness_token"}
        }
    if not isinstance(estimator_parameters, dict):
        raise ValueError("estimator_parameters must be an object")
    if spec.algorithm == "auto" and estimator_parameters:
        raise ValueError(
            "Estimator hyperparameters require an explicit ALGORITHM; auto search "
            "does not silently override or ignore them"
        )
    progress.begin("fit")
    selection = AutoMLRouter(random_seed=settings.ML_RANDOM_SEED).select(
        task=spec.task,
        mode=spec.mode,
        X_train=X_train,
        y_train=y_train,
        X_valid=X_valid,
        y_valid=y_valid,
        timeout_seconds=(
            ExecutionDeadline(spec.deadline_at).remaining(
                "training", reserve=settings.ML_FINALIZE_RESERVE_SECONDS
            )
            if spec.deadline_at
            else budget.timeout_seconds
        ),
        algorithm=spec.algorithm,
        metric=spec.metric,
        parameters=estimator_parameters,
    )

    def score(matrix, actual):
        matrix = estimator_matrix(matrix, selection.estimator)
        probabilities = (
            selection.estimator.predict_proba(matrix)
            if selection.metric in {"log_loss", "roc_auc"}
            else None
        )
        return evaluate_predictions(
            spec.task, actual, selection.estimator.predict(matrix), probabilities
        )

    progress.begin("evaluate")
    validation_metrics = score(X_valid, y_valid)
    metrics: dict[str, Any] = (
        score(preprocessor.transform(filtered.take(test)), y[test])
        if validation_size
        else validation_metrics.copy()
    )
    weights = getattr(selection.estimator, "feature_importances_", None)
    if weights is not None:
        weights = np.asarray(weights, dtype=float)
        if (
            weights.ndim == 1
            and weights.shape[0] == X_train.shape[1]
            and np.isfinite(weights).all()
            and (weights >= 0).all()
            and weights.sum() > 0
        ):
            normalized = weights / weights.sum()
            metrics["feature_importances"] = preprocessor.feature_importances(normalized)
    metric_name = selection.metric
    metric_value = metrics.get(metric_name)
    metrics.update(
        {
            "selected_estimator": selection.name,
            "selection_metric": selection.metric,
            "split": {
                "train_rows": len(train),
                "validation_rows": len(valid) if validation_size else 0,
                "test_rows": len(test),
                "group_column": group_column,
            },
            "metric_name": metric_name,
            "metric_value": metric_value,
            "higher_is_better": higher_is_better(metric_name),
            "loss_name": "flaml_validation_loss" if selection.backend == "flaml" else None,
            "loss_value": selection.loss_value,
            # Compatibility field, now always a directly computed metric rather
            # than the invalid universal ``1 - loss`` transformation.
            "validation_score": validation_metrics.get(metric_name),
            "candidates_evaluated": selection.candidates_evaluated,
            "search_duration_seconds": round(selection.duration_seconds, 6),
            "hyperparameters": selection.hyperparameters,
            "feature_metadata": serialize_profiles(preprocessor.profiles),
            "preprocessing_policy": {
                "categorical_encoding": "bounded_one_hot",
                "max_categories": preprocessor.max_categories,
            },
            "arrow_to_pandas_seconds": preprocessor.arrow_to_pandas_seconds,
        }
    )
    bundle = {
        "task": spec.task.value,
        "model": selection.estimator,
        "preprocessor": preprocessor,
        "feature_columns": features,
        "target_column": spec.target_column,
        "label_encoder": label_encoder,
    }
    return TrainingOutput(
        bundle=bundle,
        engine=selection.backend,
        algorithm=selection.name,
        metrics=metrics,
        feature_columns=features,
        training_rows=filtered.num_rows,
    )
