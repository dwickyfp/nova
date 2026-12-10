"""Sign in to the proxy the way a notebook sandbox does, and run one query.

Runs under a separate Python that has the notebook runtime's pinned DuckDB and
its preinstalled ``mysql`` extension (see the CI step). It attaches LakeSpace
through ``lakespace_runtime.kernel._attach_lakespace``, the runtime's own code, with
the credential the worker would send, then prints the rows tab-separated with
``NULL`` for a null, like ``mysql --batch``. Any failure prints the error the
way the runtime reports it and exits 2.

Usage: sandbox_probe.py <runtime dir> <sql> [alias]; the credential is JSON in
the ``PROBE_CREDENTIAL`` environment variable. ``alias`` is the attached name
the query goes through: ``lakespace`` (the default) or the earlier, read-only
``nova`` that notebooks saved before the rename use.  rebrand-r8a: keep, rebrand-r8: keep
"""

import json
import os
import sys


def main() -> int:
    runtime, sql = sys.argv[1], sys.argv[2]
    alias = sys.argv[3] if len(sys.argv) > 3 else "lakespace"
    sys.path.insert(0, runtime)
    import duckdb
    from lakespace_runtime import kernel

    con = duckdb.connect(
        ":memory:",
        config={
            "extension_directory": os.environ["LAKESPACE_DUCKDB_EXTENSION_DIR"],
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
        },
    )
    try:
        con.load_extension("mysql")
        kernel._attach_lakespace(con, json.loads(os.environ["PROBE_CREDENTIAL"]))
        if alias == kernel.LEGACY_ALIAS and not kernel._STATE.legacy_alias:
            raise RuntimeError(f"{alias} is not attached")
        literal = "'" + sql.replace("'", "''") + "'"
        rows = con.execute(f"SELECT * FROM mysql_query('{alias}', {literal})").fetchall()
    except Exception as exc:  # noqa: BLE001 - the test reads the message
        print(f"ERROR {kernel._clean_error(exc)}")  # as the runtime reports it
        return 2
    for row in rows:
        print("\t".join("NULL" if value is None else str(value) for value in row))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
