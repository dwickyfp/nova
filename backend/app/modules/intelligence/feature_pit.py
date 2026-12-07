"""Compile a point-in-time feature join without leaking future observations.

Each label row takes the latest feature observation at or before its own
event time, per entity key: on the LakeSpace gateway that is
``ASOF JOIN ... MATCH_CONDITION (label_time >= feature_time) ON keys``
(grammar/query.md section 2, NSQL-QRY-016), which keeps every label row.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from app.modules.agents.semantic.expressions import quote_identifier, quote_source


class FeaturePlanError(ValueError):
    """The feature request cannot be compiled safely."""


@dataclass(frozen=True)
class FeatureRelation:
    relation: str
    version: int
    entity_keys: tuple[str, ...]
    event_timestamp: str
    feature_columns: tuple[str, ...]


@dataclass(frozen=True)
class TrainingRelation:
    relation: str
    entity_keys: tuple[str, ...]
    event_timestamp: str
    label_columns: tuple[str, ...]


@dataclass(frozen=True)
class TrainingSetPlan:
    sql: str
    feature_version: int
    source_relations: tuple[str, str]


def compile_training_set(labels: TrainingRelation, features: FeatureRelation) -> TrainingSetPlan:
    """Check one view against the labels and plan its point-in-time join."""
    if not labels.entity_keys or labels.entity_keys != features.entity_keys:
        raise FeaturePlanError("Label and feature entity keys must match in order")
    if not labels.label_columns or not features.feature_columns:
        raise FeaturePlanError("Training data needs a label and at least one feature")
    if features.version < 1:
        raise FeaturePlanError("Feature version must be positive")
    if len(labels.entity_keys) > 8 or len(features.feature_columns) > 128:
        raise FeaturePlanError("Too many entity keys or feature columns")

    try:
        quote_source(labels.relation)
        quote_source(features.relation)
        all_columns = (
            *labels.entity_keys,
            labels.event_timestamp,
            *labels.label_columns,
            features.event_timestamp,
            *features.feature_columns,
        )
        for column in all_columns:
            quote_identifier(column)
    except ValueError as exc:
        raise FeaturePlanError("Invalid training relation or column") from exc

    if len({key.casefold() for key in labels.entity_keys}) != len(labels.entity_keys):
        raise FeaturePlanError("Entity keys must be unique")
    if len({column.casefold() for column in labels.label_columns}) != len(labels.label_columns):
        raise FeaturePlanError("Label columns must be unique")
    if len({column.casefold() for column in features.feature_columns}) != len(
        features.feature_columns
    ):
        raise FeaturePlanError("Feature columns must be unique")
    label_names = {
        column.casefold()
        for column in (*labels.entity_keys, labels.event_timestamp, *labels.label_columns)
    }
    if len(label_names) != len(labels.entity_keys) + 1 + len(labels.label_columns):
        raise FeaturePlanError("Label columns must not repeat keys or event time")
    feature_keys = {key.casefold() for key in features.entity_keys}
    if features.event_timestamp.casefold() in feature_keys or any(
        column.casefold() in label_names
        or column.casefold() == features.event_timestamp.casefold()
        for column in features.feature_columns
    ):
        raise FeaturePlanError("Feature columns must not repeat output or temporal columns")

    sql = _gateway_query(labels, [features])
    return TrainingSetPlan(sql, features.version, (labels.relation, features.relation))


def _gateway_names(labels: TrainingRelation, features: Sequence[FeatureRelation]) -> None:
    """Every name must also be a plain gateway identifier."""
    from app.modules.intelligence import gateway_store

    try:
        gateway_store.relation(labels.relation)
        for column in (*labels.entity_keys, labels.event_timestamp, *labels.label_columns):
            gateway_store.identifier(column)
        for feature in features:
            gateway_store.relation(feature.relation)
            for column in (feature.event_timestamp, *feature.feature_columns):
                gateway_store.identifier(column)
    except ValueError as exc:
        raise FeaturePlanError("Invalid training relation or column") from exc


def _gateway_query(labels: TrainingRelation, features: Sequence[FeatureRelation]) -> str:
    """The point-in-time join in the LakeSpace dialect, one ``ASOF JOIN`` per view."""
    from app.modules.intelligence.gateway_store import identifier, relation

    _gateway_names(labels, features)
    projections = [
        f"l.{identifier(column)} AS {identifier(column)}"
        for column in (*labels.entity_keys, labels.event_timestamp, *labels.label_columns)
    ]
    joins = []
    for index, feature in enumerate(features, 1):
        alias = f"f{index}"
        projections.extend(
            f"{alias}.{identifier(column)} AS {identifier(column)}"
            for column in feature.feature_columns
        )
        keys = " AND ".join(
            f"l.{identifier(key)} = {alias}.{identifier(key)}" for key in labels.entity_keys
        )
        joins.append(
            f"ASOF JOIN {relation(feature.relation)} AS {alias} MATCH_CONDITION "
            f"(l.{identifier(labels.event_timestamp)} >= "
            f"{alias}.{identifier(feature.event_timestamp)}) ON {keys}"
        )
    return (
        "SELECT " + ", ".join(projections)
        + f" FROM {relation(labels.relation)} AS l " + " ".join(joins)
    )


def compile_training_query(
    labels: TrainingRelation, features: Sequence[FeatureRelation]
) -> str:
    """The training-set query over one or more feature views. Each view is
    checked by :func:`compile_training_set` first."""
    if not features:
        raise FeaturePlanError("Training data needs at least one Feature View")
    for feature in features:
        compile_training_set(labels, feature)
    return _gateway_query(labels, features)
