"""The Iceberg REST connection source (added 2026-11-16).

It is one ``CatalogSource`` subclass that builds the engine's Iceberg REST
catalog with the storage key pair. Endpoints never carry a credential, and
credential-bearing properties are refused.
"""

from __future__ import annotations

import pytest

from app.common.sql_guard import redact_sql_credentials
from app.modules.catalog.connectors import connector_for
from app.modules.catalog.errors import CatalogError
from app.modules.catalog.schemas import ExternalCatalogAlter
from app.modules.catalog.sources import Credentials, describe_catalog_source, source_for

SECRET = "S3cr3t\\'key"
KEYS = Credentials("AKIAEXAMPLE", SECRET)


# ── Iceberg REST ──────────────────────────────────────────────────────────


def test_iceberg_endpoint_keeps_uri_and_storage_options():
    source = source_for("iceberg")
    endpoint = source.parse_endpoint(
        "http://iceberg-rest:8181?warehouse=s3://lake/warehouse"
        "&s3_endpoint=http://minio:9000&s3_region=us-east-1"
    )
    assert (endpoint.host, endpoint.port, endpoint.database) == ("iceberg-rest", 8181, None)
    assert endpoint.options == {
        "warehouse": "s3://lake/warehouse", "s3_endpoint": "http://minio:9000",
        "s3_region": "us-east-1",
    }
    https = source.parse_endpoint("https://catalog.example.com/api/catalog")
    assert https.port == 443 and https.options == {"scheme": "https", "path": "/api/catalog"}
    assert source.catalog_uri(https) == "https://catalog.example.com:443/api/catalog"
    assert source.parse_endpoint("iceberg-rest").port == 8181


@pytest.mark.parametrize(
    "value",
    [
        "http://user:pw@rest:8181",
        "http://rest:8181?token=abc",
        "http://rest:8181?s3_secret_key=x",
        "ftp://rest:8181",
        "http://rest:99999",
        "http://rest:8181?s3_endpoint=http://u:p@minio:9000",
        "http://rest:8181?s3_region=US EAST",
        "http://rest:8181?s3_path_style=maybe",
        "http://rest:8181?warehouse=s3://a@b",
        "http://rest:8181#frag",
        "",
    ],
)
def test_iceberg_endpoint_refuses_credentials_and_bad_values(value):
    with pytest.raises(CatalogError):
        source_for("iceberg").parse_endpoint(value)


def test_iceberg_catalog_sql_carries_the_storage_keys_only_for_the_engine():
    source = source_for("iceberg")
    endpoint = source.parse_endpoint(
        "http://iceberg-rest:8181?s3_endpoint=http://minio:9000&warehouse=s3://lake/w"
    )
    sql = source.build_catalog_sql(
        "lake", endpoint, KEYS, comment="Lake",
        properties={"enable_iceberg_metadata_cache": "false"},
    )
    assert sql.startswith("CREATE EXTERNAL CATALOG lake COMMENT 'Lake' PROPERTIES (")
    for expected in (
        "'type' = 'iceberg'", "'iceberg.catalog.type' = 'rest'",
        "'iceberg.catalog.uri' = 'http://iceberg-rest:8181'",
        "'iceberg.catalog.warehouse' = 's3://lake/w'",
        "'aws.s3.endpoint' = 'http://minio:9000'",
        "'aws.s3.enable_path_style_access' = 'true'", "'aws.s3.region' = 'us-east-1'",
        "'aws.s3.access_key' = 'AKIAEXAMPLE'", "'enable_iceberg_metadata_cache' = 'false'",
    ):
        assert expected in sql
    # The secret is escaped for the engine and redacted everywhere else.
    assert "'aws.s3.secret_key' = 'S3cr3t\\\\''key'" in sql
    assert "S3cr3t" not in redact_sql_credentials(sql)


@pytest.mark.parametrize(
    "key", ["iceberg.catalog.uri", "aws.s3.secret_key", "iceberg.catalog.oauth2.credential",
            "catalog.access.control", "jdbc_meta_cache_enable"],
)
def test_iceberg_catalog_properties_from_the_caller_are_limited(key):
    source = source_for("iceberg")
    with pytest.raises(CatalogError, match="cannot be set on an Iceberg catalog"):
        source.check_properties({key: "x"})
    # The request model already refuses credential names; the connector refuses the rest.
    with pytest.raises((CatalogError, ValueError)):
        connector_for("iceberg", connection_backed=True).build_alter_sql(
            "lake", ExternalCatalogAlter(properties={key: "x"})
        )


def test_iceberg_catalogs_alter_only_cache_settings_and_drop():
    connector = connector_for("iceberg", connection_backed=True)
    body = ExternalCatalogAlter(properties={"iceberg_table_cache_refresh_interval_sec": "30"})
    assert connector.build_alter_sql("lake", body) == (
        "ALTER CATALOG lake SET ('iceberg_table_cache_refresh_interval_sec' = '30')"
    )
    with pytest.raises(CatalogError):
        connector.build_alter_sql("lake", ExternalCatalogAlter(metastore_uri="thrift://x:9083"))
    assert connector.build_drop_sql("lake") == "DROP CATALOG lake"
    # An Iceberg catalog made in raw SQL before Iceberg was a source keeps its rules.
    legacy = connector_for("iceberg").build_alter_sql(
        "old", ExternalCatalogAlter(metastore_uri="thrift://hms:9083")
    )
    assert legacy == "ALTER CATALOG old SET ('hive.metastore.uris' = 'thrift://hms:9083')"
    info = describe_catalog_source("iceberg")
    assert info.label == "Iceberg" and "stages" not in info.object_groups


async def test_iceberg_object_kinds_come_from_the_rest_service(monkeypatch):
    import httpx

    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        path = request.url.path
        if path == "/v1/config":
            return httpx.Response(200, json={"overrides": {"prefix": "main"}})
        if path.endswith("/tables"):
            if request.url.params.get("pageToken"):
                return httpx.Response(200, json={"identifiers": [{"name": "t2"}]})
            return httpx.Response(200, json={"identifiers": [{"name": "t1"}],
                                             "next-page-token": "n"})
        if path.endswith("/views"):
            return httpx.Response(200, json={"identifiers": [{"name": "v1"}]})
        return httpx.Response(404)

    real = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kwargs: real(transport=httpx.MockTransport(handler), **kwargs),
    )
    source = source_for("iceberg")
    kinds = await source.read_objects(
        source.parse_endpoint("http://rest:8181"), KEYS, ["sales db"]
    )
    assert {key: kind.object_type for key, kind in kinds.items()} == {
        ("sales db", "t1"): "table", ("sales db", "t2"): "table", ("sales db", "v1"): "view",
    }
    assert any("/v1/main/namespaces/sales%20db/tables" in url for url in calls)
    assert all(SECRET not in url for url in calls)
