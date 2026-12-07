"""Point-in-time compiler must never select a later feature observation."""

import pytest

from app.modules.intelligence.feature_pit import (
    FeaturePlanError,
    FeatureRelation,
    TrainingRelation,
    compile_training_set,
)

LABELS = TrainingRelation(
    relation="commerce.labels",
    entity_keys=("tenant_id", "customer_id"),
    event_timestamp="event_time",
    label_columns=("churned",),
)
FEATURES = FeatureRelation(
    relation="commerce.customer_features_v3",
    version=3,
    entity_keys=("tenant_id", "customer_id"),
    event_timestamp="available_at",
    feature_columns=("orders_7d", "revenue_30d"),
)


def test_compiles_compound_identity_and_temporal_condition():
    plan = compile_training_set(LABELS, FEATURES)
    assert 'MATCH_CONDITION (l."event_time" >= f1."available_at")' in plan.sql
    assert 'ON l."tenant_id" = f1."tenant_id" AND l."customer_id" = f1."customer_id"' in plan.sql
    assert plan.feature_version == 3
    assert plan.source_relations == ("commerce.labels", "commerce.customer_features_v3")


@pytest.mark.parametrize(
    "feature",
    [
        FeatureRelation("commerce.f", 1, ("customer_id",), "t", ("x",)),
        FeatureRelation("commerce.f", 1, (), "t", ("x",)),
        FeatureRelation("commerce.f", 0, LABELS.entity_keys, "t", ("x",)),
        FeatureRelation("commerce.f", 1, LABELS.entity_keys, "t", ()),
        FeatureRelation("commerce.f", 1, LABELS.entity_keys, "t", ("x", "x")),
        FeatureRelation("commerce.f", 1, LABELS.entity_keys, "t", ("customer_id",)),
    ],
)
def test_rejects_incompatible_feature_contract(feature):
    with pytest.raises(FeaturePlanError):
        compile_training_set(LABELS, feature)


def test_rejects_unsafe_relation():
    unsafe = FeatureRelation("commerce.f;DROP TABLE users", 1, LABELS.entity_keys, "t", ("x",))
    with pytest.raises(FeaturePlanError):
        compile_training_set(LABELS, unsafe)


def test_rejects_oversized_and_repeated_entity_keys():
    too_many = tuple(f"key_{index}" for index in range(9))
    labels = TrainingRelation("commerce.labels", too_many, "event_time", ("churned",))
    features = FeatureRelation("commerce.features", 1, too_many, "available_at", ("value",))
    with pytest.raises(FeaturePlanError, match="Too many entity keys"):
        compile_training_set(labels, features)

    repeated = ("customer_id", "CUSTOMER_ID")
    labels = TrainingRelation("commerce.labels", repeated, "event_time", ("churned",))
    features = FeatureRelation("commerce.features", 1, repeated, "available_at", ("value",))
    with pytest.raises(FeaturePlanError, match="Entity keys must be unique"):
        compile_training_set(labels, features)


@pytest.mark.parametrize(
    "labels,features",
    [
        (
            TrainingRelation("commerce.labels", LABELS.entity_keys, "event_time", ("event_time",)),
            FEATURES,
        ),
        (
            TrainingRelation(
                "commerce.labels", LABELS.entity_keys, "event_time", ("churned", "churned")
            ),
            FEATURES,
        ),
        (
            LABELS,
            FeatureRelation(
                "commerce.features", 1, LABELS.entity_keys, "available_at", ("churned",)
            ),
        ),
        (
            LABELS,
            FeatureRelation(
                "commerce.features", 1, LABELS.entity_keys, "available_at", ("available_at",)
            ),
        ),
    ],
)
def test_rejects_colliding_output_columns(labels, features):
    with pytest.raises(FeaturePlanError):
        compile_training_set(labels, features)


# ── the LakeSpace dialect (W5 R1) ──────────────────────────────────

SECOND = FeatureRelation(
    relation="Lake.Commerce.Web_Features",
    version=2,
    entity_keys=("tenant_id", "customer_id"),
    event_timestamp="seen_at",
    feature_columns=("visits_7d",),
)


def test_the_gateway_query_chains_one_asof_join_per_view_with_a_match_condition():
    from app.modules.intelligence.feature_pit import compile_training_query

    sql = compile_training_query(LABELS, [FEATURES, SECOND])
    assert sql == (
        'SELECT l."tenant_id" AS "tenant_id", l."customer_id" AS "customer_id", '
        'l."event_time" AS "event_time", l."churned" AS "churned", '
        'f1."orders_7d" AS "orders_7d", f1."revenue_30d" AS "revenue_30d", '
        'f2."visits_7d" AS "visits_7d" FROM "commerce"."labels" AS l '
        'ASOF JOIN "commerce"."customer_features_v3" AS f1 '
        'MATCH_CONDITION (l."event_time" >= f1."available_at") '
        'ON l."tenant_id" = f1."tenant_id" AND l."customer_id" = f1."customer_id" '
        'ASOF JOIN "lake"."commerce"."web_features" AS f2 '
        'MATCH_CONDITION (l."event_time" >= f2."seen_at") '
        'ON l."tenant_id" = f2."tenant_id" AND l."customer_id" = f2."customer_id"'
    )
    assert "`" not in sql and "ASOF LEFT JOIN" not in sql


def test_one_view_plans_the_same_query_as_the_training_query():
    from app.modules.intelligence.feature_pit import compile_training_query

    assert compile_training_query(LABELS, [FEATURES]) == compile_training_set(LABELS, FEATURES).sql


def test_every_view_is_checked_and_gateway_names_must_be_plain():
    from app.modules.intelligence.feature_pit import compile_training_query

    with pytest.raises(FeaturePlanError):
        compile_training_query(LABELS, [])
    with pytest.raises(FeaturePlanError):
        compile_training_query(
            LABELS, [FEATURES, FeatureRelation("commerce.f", 1, ("customer_id",), "t", ("x",))],
        )
    spaced = FeatureRelation("commerce.f", 1, LABELS.entity_keys, "t", ("order count",))
    with pytest.raises(FeaturePlanError):
        compile_training_query(LABELS, [spaced])


def test_the_database_to_select_is_named_only_by_a_full_name():
    from app.modules.intelligence import gateway_store

    assert gateway_store.engine_database("lake.commerce.labels") == "lake"
    assert gateway_store.engine_database("commerce.labels") is None
