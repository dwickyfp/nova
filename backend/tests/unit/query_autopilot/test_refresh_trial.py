
import pytest

from app.sql_frontend.autopilot import clone_materialized_view
from tests.unit.query_autopilot import test_service
from tests.unit.single_engine import starrocks_path

setup = test_service.setup

DEFINITION = (
    "CREATE MATERIALIZED VIEW nova_ap_original (`id`, `s`) DISTRIBUTED BY RANDOM "
    "REFRESH MANUAL PROPERTIES ('replication_num'='1') AS "
    "SELECT id,SUM(amount) AS s FROM retail.orders GROUP BY id"
)


@starrocks_path
def test_clone_uses_snapshot_query_and_schedule_without_copying_properties():
    cloned = clone_materialized_view(
        DEFINITION, "nova_ap_trial", {"orders": "snapshot.orders"}, "retail", "snapshot"
    )
    assert cloned == (
        "CREATE MATERIALIZED VIEW `nova_ap_trial` (`id`,`s`) DISTRIBUTED BY RANDOM "
        "REFRESH MANUAL AS SELECT id,SUM(amount) AS s FROM `snapshot`.`orders` GROUP BY id"
    )
    assert "replication_num" not in cloned
    async_definition = DEFINITION.replace(
        "REFRESH MANUAL", "REFRESH ASYNC EVERY(INTERVAL 10 MINUTE)"
    )
    assert "REFRESH ASYNC EVERY(INTERVAL 10 MINUTE)" in clone_materialized_view(
        async_definition, "nova_ap_trial", {"orders": "snapshot.orders"}, "retail", "snapshot"
    )


@pytest.mark.parametrize(
    "definition",
    [
        DEFINITION.replace("RANDOM", "HASH(id)"),
        DEFINITION.replace("REFRESH MANUAL", "REFRESH INCREMENTAL"),
        DEFINITION.replace(
            "REFRESH MANUAL", "REFRESH ASYNC START('2026-01-01') EVERY(INTERVAL 10 MINUTE)"
        ),
        DEFINITION.replace("GROUP BY id", "GROUP BY id HAVING rand()>0.5"),
    ],
)
def test_unsupported_clone_cannot_be_executed(definition):
    with pytest.raises(ValueError):
        clone_materialized_view(
            definition, "nova_ap_trial", {"orders": "snapshot.orders"}, "retail", "snapshot"
        )
