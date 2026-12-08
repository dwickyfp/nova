"""The worksheet guard and Broker Load statements.

The guard lets Broker Load and its management statements through to the
engine's analysis, which decides what runs; LakeSpace's engine has no Broker
Load, so it refuses them there.
"""

from __future__ import annotations

from app.common.sql_guard import guard_sql

LOAD_SQL = (
    'LOAD LABEL db.label1 (DATA INFILE("@raw/input/file1.csv") INTO TABLE table1 '
    'COLUMNS TERMINATED BY "," (id, name, score), '
    'DATA INFILE("@raw/input/file2.csv") INTO TABLE table2 COLUMNS TERMINATED BY "," '
    '(id, city)) WITH BROKER PROPERTIES ("timeout" = "3600")'
)


def test_the_guard_passes_loads_and_load_management():
    for sql in (LOAD_SQL, "SHOW LOAD FROM db", 'CANCEL LOAD FROM db WHERE LABEL = "l"',
                'ALTER LOAD FOR db.l PROPERTIES ("priority" = "HIGH")'):
        guard_sql(sql)
