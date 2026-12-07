"""AI Search projections keep their naming and vector checks behind one boundary."""

import pytest

from app.modules.intelligence.vector_backend import (
    GatewayVectorBackend,
    SearchProjection,
    VectorBackendError,
)

PROJECTION = SearchProjection("93b5079d-7fc1-4553-8fa9-189d0a6edbc1", 2, 3, "cosine")


def test_projection_name_is_internal_and_versioned():
    assert PROJECTION.gateway_table().endswith('"idx_93b5079d7fc145538fa9189d0a6edbc1_v2"')
    with pytest.raises(VectorBackendError):
        SearchProjection("bad;drop", 1, 3, "cosine").gateway_table()
    with pytest.raises(VectorBackendError):
        SearchProjection(PROJECTION.index_id, 0, 3, "cosine").gateway_table()


def test_metric_direction_and_dimension_validation():
    backend = GatewayVectorBackend()
    cosine = backend.vector_sql(PROJECTION, [1, 0, 0], 5)
    assert "VECTOR_COSINE_SIMILARITY" in cosine
    assert "DESC LIMIT 5" in cosine
    l2 = backend.vector_sql(SearchProjection(PROJECTION.index_id, 1, 3, "l2"), [1, 0, 0], 5)
    assert "VECTOR_L2_DISTANCE" in l2
    assert "ASC LIMIT 5" in l2
    for vector, top_k in [([1, 0], 5), ([float("nan"), 0, 0], 5), ([1, 0, 0], 0)]:
        with pytest.raises(VectorBackendError):
            backend.vector_sql(PROJECTION, vector, top_k)
    with pytest.raises(VectorBackendError):
        SearchProjection(PROJECTION.index_id, 1, 3, "not-a-metric")
