"""One ``ML_PREDICT`` projection: the model, its feature columns and its output."""

from dataclasses import dataclass


@dataclass(frozen=True)
class MLPredictExpression:
    alias: str
    feature_args: tuple[str, ...]
    feature_columns: tuple[str, ...]
    prediction_index: int
    prediction_name: str
