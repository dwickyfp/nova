"""The worksheet guard and statements that write to a stage.

Read-only contexts refuse every form that writes to a stage; the worksheet
guard passes them to the engine's analysis, which decides what runs. A raw
``EXPORT TABLE`` to a storage URL is refused by the guard itself.
"""

from __future__ import annotations

import pytest

from app.common.sql_guard import guard_sql
from app.core.exceptions import ForbiddenSQLError

FILES_SQL = (
    "INSERT INTO FILES('path'='@exports/daily/', 'format'='parquet', "
    "'compression'='zstd', 'single'='true') SELECT * FROM sales"
)
OUTFILE_SQL = (
    "SELECT * FROM sales INTO OUTFILE '@exports/daily/sales_' FORMAT AS CSV "
    "PROPERTIES('column_separator'=',', 'max_file_size'='104857600')"
)
EXPORT_SQL = (
    "EXPORT TABLE sales PARTITION (p1) (id, amount) TO '@exports/daily/' "
    "PROPERTIES('column_separator'=',', 'timeout'='600') WITH BROKER"
)
COPY_SQL = "COPY INTO @exports/daily/ FROM (SELECT * FROM sales)"
INSERT_STAGE_SQL = "INSERT INTO @exports/daily/ SELECT * FROM sales"

ALL_FORMS = [FILES_SQL, OUTFILE_SQL, EXPORT_SQL, COPY_SQL, INSERT_STAGE_SQL]


# ── Read-only contexts keep refusing every form ─────────────────────────────


@pytest.mark.parametrize("sql", ALL_FORMS)
def test_read_only_contexts_refuse_every_unload_form(sql):
    with pytest.raises(ForbiddenSQLError, match="not read-only"):
        guard_sql(sql)


@pytest.mark.parametrize("sql", ALL_FORMS)
def test_the_worksheet_guard_passes_unload_to_the_frontend(sql):
    guard_sql(sql, allow_stage_export=True)


def test_raw_export_is_refused_even_by_the_guard():
    with pytest.raises(ForbiddenSQLError, match="EXPORT TABLE"):
        guard_sql("EXPORT TABLE t TO 's3a://bucket/x/' WITH BROKER")
    with pytest.raises(ForbiddenSQLError, match="EXPORT TABLE"):
        guard_sql("export /* x */ table t TO 's3a://bucket/x/'")
    guard_sql("SELECT 'EXPORT TABLE t' AS note")
