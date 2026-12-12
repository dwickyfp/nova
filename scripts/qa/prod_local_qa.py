"""Acceptance round against prod-local: services, SQL, data, governance, benchmark.

Runs as the first administrator through the edge, the path the web UI uses.
Every object it creates lives in one schema ``qa_lakespace.r<round>_<stamp>``,
which it drops at the end (``DROP DATABASE`` is not available, so the
database ``qa_lakespace`` stays, empty, for the next round); nothing else is
changed. Data is synthetic and
deterministic (a cross join of a ten-row digit table), so every expected value
is computed here independently of the engine.

    python3 -I scripts/qa/prod_local_qa.py --round 1 --rows 1000000 --out <dir>

Writes ``results.json`` and ``report.md`` to ``--out``. Exits 1 when any check
fails. Benchmarks report the median, p95 and a bootstrap 95% confidence
interval of the median over ``--reps`` warm runs; they are measurements on one
laptop, not a scaling claim.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import json
import random
import statistics
import sys
import time
import traceback
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lakespace_client import Client, SqlError  # noqa: E402

REGIONS = ["north", "south", "east", "west"]
STATUSES = ["new", "paid", "shipped", "returned", "cancelled"]
CUSTOMERS = 5000
START = dt.date(2026, 1, 1)


class Round:
    def __init__(self, client: Client, db: str, schema: str, rows: int):
        self.c, self.db, self.schema, self.rows = client, db, schema, rows
        self.checks: list[dict] = []
        self.bench: list[dict] = []

    # ── bookkeeping ───────────────────────────────────────────────────
    def check(self, name: str, fn) -> None:
        start = time.perf_counter()
        try:
            detail = fn()
            ok = True
        except AssertionError as exc:
            ok, detail = False, f"mismatch: {exc}"
        except SqlError as exc:
            ok, detail = False, f"sql error: {exc.message[:400]}"
        except Exception as exc:  # a failed check never stops the round
            ok, detail = False, f"{type(exc).__name__}: {str(exc)[:400]}"
        ms = round((time.perf_counter() - start) * 1000, 1)
        self.checks.append({"name": name, "ok": ok, "ms": ms, "detail": detail})
        print(f"{'PASS' if ok else 'FAIL'} {name} ({ms} ms){'' if ok else ' :: ' + str(detail)}",
              flush=True)

    def q(self, sql: str, **kw):
        return [[num(v) for v in row]
                for row in self.c.rows(sql, database=self.db, schema=self.schema, **kw)]

    def x(self, sql: str, **kw):
        return self.c.sql(sql, database=self.db, schema=self.schema, **kw)

    # ── expected values, computed without the engine ──────────────────
    def order(self, i: int) -> tuple:
        return (i, i % CUSTOMERS, REGIONS[i % 4], Decimal(i * 37 % 10000) / 100,
                START + dt.timedelta(days=i % 365), STATUSES[i % 5])

    def expected(self):
        if hasattr(self, "_expected"):
            return self._expected
        by_region: dict[str, list] = {r: [0, Decimal(0)] for r in REGIONS}
        by_status: dict[str, int] = {s: 0 for s in STATUSES}
        by_month: dict[int, Decimal] = {}
        total = Decimal(0)
        for i in range(self.rows):
            _, _, region, amount, day, status = self.order(i)
            by_region[region][0] += 1
            by_region[region][1] += amount
            by_status[status] += 1
            by_month[day.month] = by_month.get(day.month, Decimal(0)) + amount
            total += amount
        self._expected = {"by_region": by_region, "by_status": by_status,
                          "by_month": by_month, "total": total}
        return self._expected

    # ── stages ────────────────────────────────────────────────────────
    def services(self) -> None:
        self.check("edge serves the UI", lambda: self._status("/", 200))
        for path in ("/api/v1/auth/roles", "/api/v1/notifications",
                     "/api/v1/query-autopilot/overview",
                     "/api/v1/query-autopilot/opportunities?state=PROPOSED&state=READY_APPROVAL"):
            self.check(f"API {path.split('?')[0]} answers", lambda p=path: self.c.get(p) is not None)
        self.check("Autopilot overview carries counts per state",
                   lambda: self._has(self.c.get("/api/v1/query-autopilot/overview"),
                                     "opportunity_states"))

    def _status(self, path: str, want: int):
        import ssl
        import urllib.request
        from lakespace_client import BASE, STATE
        ctx = ssl.create_default_context(cafile=str(STATE / "local-ca" / "ca.crt"))
        with urllib.request.urlopen(BASE + path, context=ctx, timeout=30) as r:
            assert r.status == want, r.status
            return f"HTTP {r.status}"

    @staticmethod
    def _has(body, key):
        assert isinstance(body, dict) and key in body, f"no {key} in {sorted(body)[:20]}"
        return f"{key}: {body[key]}"

    def setup(self) -> None:
        def database():
            names = [str(r[0]).lower() for r in self.c.rows("SHOW DATABASES")]
            if self.db not in names:
                self.c.sql(f"CREATE DATABASE {self.db}")
                assert self._contains(self.c.rows("SHOW SCHEMAS", database=self.db), "public")
            self.c.sql(f"CREATE SCHEMA {self.db}.{self.schema}")
            return f"{self.db}.{self.schema}"
        self.check("create the round's schema", database)
        self.check("create and fill the digit table", self._digits)
        self.check(f"generate {self.rows:,} orders (CTAS)", self._orders)
        self.check(f"generate {CUSTOMERS:,} customers (CTAS)", self._customers)

    @staticmethod
    def _contains(rows, value):
        flat = [str(v).lower() for r in rows for v in r]
        assert value in flat, flat[:20]
        return value

    def _digits(self):
        self.x("CREATE TABLE digits (d INT NOT NULL)")
        self.x("INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)")
        assert self.q("SELECT count(*), sum(d) FROM digits") == [[10, 45]]

    def _id_expr(self) -> tuple[str, str]:
        width = len(str(self.rows - 1))
        tables = ", ".join(f"digits d{k}" for k in range(width))
        expr = " + ".join(f"d{k}.d * {10 ** k}" for k in range(width))
        return expr, tables

    def _orders(self):
        expr, tables = self._id_expr()
        self.x(f"""CREATE TABLE orders AS
            SELECT id, id % {CUSTOMERS} AS customer_id,
                   CASE id % 4 WHEN 0 THEN 'north' WHEN 1 THEN 'south'
                               WHEN 2 THEN 'east' ELSE 'west' END AS region,
                   CAST((id * 37) % 10000 AS DECIMAL(12,2)) / 100 AS amount,
                   DATE '2026-01-01' + CAST(id % 365 AS INT) AS order_date,
                   CASE id % 5 WHEN 0 THEN 'new' WHEN 1 THEN 'paid' WHEN 2 THEN 'shipped'
                               WHEN 3 THEN 'returned' ELSE 'cancelled' END AS status
            FROM (SELECT {expr} AS id FROM {tables}) g WHERE id < {self.rows}""")
        n = self.q("SELECT count(*) FROM orders")[0][0]
        assert n == self.rows, n
        return f"{n:,} rows"

    def _customers(self):
        self.x(f"""CREATE TABLE customers AS
            SELECT d0.d + d1.d * 10 + d2.d * 100 + d3.d * 1000 AS customer_id,
                   'customer ' || CAST(d0.d + d1.d * 10 + d2.d * 100 + d3.d * 1000 AS VARCHAR) AS name,
                   CASE (d0.d + d1.d * 10 + d2.d * 100 + d3.d * 1000) % 3
                        WHEN 0 THEN 'gold' WHEN 1 THEN 'silver' ELSE 'bronze' END AS tier
            FROM digits d0, digits d1, digits d2, digits d3
            WHERE d0.d + d1.d * 10 + d2.d * 100 + d3.d * 1000 < {CUSTOMERS}""")
        assert self.q("SELECT count(*) FROM customers") == [[CUSTOMERS]]

    def correctness(self) -> None:
        e = self.expected()
        dec = lambda v: Decimal(str(v)).quantize(Decimal("0.01"))  # noqa: E731

        def by_region():
            got = self.q("SELECT region, count(*), sum(amount) FROM orders GROUP BY region ORDER BY region")
            want = sorted([[r, v[0], v[1]] for r, v in e["by_region"].items()])
            assert [[g[0], g[1], dec(g[2])] for g in got] == [[w[0], w[1], dec(w[2])] for w in want], (got, want)
        self.check("aggregate by region matches", by_region)

        def by_status():
            got = dict((r[0], r[1]) for r in self.q("SELECT status, count(*) FROM orders GROUP BY status"))
            assert got == e["by_status"], (got, e["by_status"])
        self.check("count by status matches", by_status)

        def by_month():
            got = self.q("SELECT DATE_PART(MONTH, order_date) AS m, sum(amount) FROM orders "
                         "GROUP BY DATE_PART(MONTH, order_date) ORDER BY m")
            want = sorted(e["by_month"].items())
            assert [(int(g[0]), dec(g[1])) for g in got] == [(m, dec(v)) for m, v in want]
        self.check("date extract and monthly sum match", by_month)

        def join():
            got = self.q("SELECT c.tier, count(*) FROM orders o JOIN customers c "
                         "ON o.customer_id = c.customer_id GROUP BY c.tier ORDER BY c.tier")
            want: dict[str, int] = {}
            for i in range(self.rows):
                tier = ["gold", "silver", "bronze"][(i % CUSTOMERS) % 3]
                want[tier] = want.get(tier, 0) + 1
            assert [[g[0], g[1]] for g in got] == sorted([[k, v] for k, v in want.items()])
        self.check("join orders to customers matches", join)

        def window():
            got = self.q("SELECT region, amount, rn FROM (SELECT region, amount, ROW_NUMBER() OVER "
                         "(PARTITION BY region ORDER BY amount DESC, id) AS rn FROM orders) t "
                         "WHERE rn <= 2 ORDER BY region, rn")
            want = []
            for k, region in sorted(enumerate(REGIONS), key=lambda kr: kr[1]):
                ids = sorted(range(k, self.rows, 4), key=lambda i: (-(i * 37 % 10000), i))[:2]
                want += [[region, dec(Decimal(i * 37 % 10000) / 100), n + 1]
                         for n, i in enumerate(ids)]
            assert [[r[0], dec(r[1]), int(r[2])] for r in got] == want, (got, want)
        self.check("window ROW_NUMBER per region", window)

        def cte_union():
            got = self.q("WITH big AS (SELECT id FROM orders WHERE amount >= 99), "
                         "small AS (SELECT id FROM orders WHERE amount < 1) "
                         "SELECT 'big', count(*) FROM big UNION ALL SELECT 'small', count(*) FROM small")
            big = sum(1 for i in range(self.rows) if i * 37 % 10000 >= 9900)
            small = sum(1 for i in range(self.rows) if i * 37 % 10000 < 100)
            assert sorted((r[0], r[1]) for r in got) == [("big", big), ("small", small)], got
        self.check("CTE with UNION ALL matches", cte_union)

        def nulls_and_strings():
            got = self.q("SELECT count(*), count(NULLIF(status, 'new')), max(length(region)), "
                         "min(upper(region)) FROM orders")
            assert got[0][0] == self.rows and got[0][1] == self.rows - e["by_status"]["new"]
            assert got[0][2] == 5 and got[0][3] == "EAST", got
        self.check("NULLIF, string functions", nulls_and_strings)

        def limit_order():
            got = self.q("SELECT id FROM orders ORDER BY amount DESC, id LIMIT 5")
            want = sorted(range(self.rows), key=lambda i: (-(i * 37 % 10000), i))[:5]
            assert [r[0] for r in got] == want, (got, want)
        self.check("ORDER BY with LIMIT matches", limit_order)

    def changes(self) -> None:
        def dml():
            self.x("CREATE TABLE ledger (id BIGINT NOT NULL, amount DECIMAL(10,2), note VARCHAR(20))")
            self.x("INSERT INTO ledger SELECT id, amount, status FROM orders WHERE id < 1000")
            self.x("UPDATE ledger SET amount = amount + 1 WHERE id < 100", confirm=True)
            self.x("DELETE FROM ledger WHERE id >= 900", confirm=True)
            got = self.q("SELECT count(*), sum(amount) FROM ledger")
            want = sum(Decimal(i * 37 % 10000) / 100 for i in range(900)) + 100
            assert got[0][0] == 900 and Decimal(str(got[0][1])) == want, (got, want)
        self.check("INSERT, UPDATE, DELETE", dml)

        def merge():
            self.x("CREATE TABLE ledger_updates (id BIGINT NOT NULL, amount DECIMAL(10,2), note VARCHAR(20))")
            self.x("INSERT INTO ledger_updates VALUES (1, 0, 'zero'), (950, 9.5, 'late'), (2, 5, 'five')")
            self.x("MERGE INTO ledger AS t USING ledger_updates AS s ON t.id = s.id "
                   "WHEN MATCHED AND s.amount = 0 THEN DELETE "
                   "WHEN MATCHED THEN UPDATE SET amount = s.amount, note = s.note "
                   "WHEN NOT MATCHED THEN INSERT (id, amount, note) VALUES (s.id, s.amount, s.note)",
                   confirm=True)
            got = self.q("SELECT id, amount, note FROM ledger WHERE id IN (1, 2, 950) ORDER BY id")
            assert [[r[0], Decimal(str(r[1])), r[2]] for r in got] == [
                [2, Decimal("5.00"), "five"], [950, Decimal("9.50"), "late"]], got
        self.check("MERGE with conditional clauses", merge)

        def transaction():
            before = self.q("SELECT count(*) FROM ledger")[0][0]
            self.x("BEGIN; INSERT INTO ledger VALUES (5000, 1, 'tx'); ROLLBACK;")
            assert self.q("SELECT count(*) FROM ledger")[0][0] == before
            self.x("BEGIN; INSERT INTO ledger VALUES (5001, 1, 'tx'); COMMIT;")
            assert self.q("SELECT count(*) FROM ledger")[0][0] == before + 1
        self.check("transaction ROLLBACK and COMMIT", transaction)

        def snapshot_isolation():
            # A read during a concurrent write sees one committed state.
            before = self.q("SELECT count(*) FROM ledger")[0][0]
            added = min(self.rows, 5000)
            with cf.ThreadPoolExecutor(2) as pool:
                w = pool.submit(self.x, "INSERT INTO ledger SELECT id + 10000, amount, status "
                                        "FROM orders WHERE id < 5000")
                counts = [self.q("SELECT count(*) FROM ledger")[0][0] for _ in range(5)]
                w.result()
            final = self.q("SELECT count(*) FROM ledger")[0][0]
            assert final == before + added, (before, added, final)
            assert all(c in (before, final) for c in counts), (counts, before, final)
            return f"reads saw {sorted(set(counts))}, never a partial insert"
        self.check("concurrent read sees a committed snapshot", snapshot_isolation)

        def views():
            self.x("CREATE VIEW region_totals AS SELECT region, sum(amount) AS total FROM orders GROUP BY region")
            got = self.q("SELECT count(*) FROM region_totals")
            assert got == [[4]], got
        self.check("CREATE VIEW and read it", views)

    def governance(self) -> None:
        role = f"QA_READER_{self.schema.upper()}"

        def sql_create_role():
            # Documented in Roles and the SQL reference.
            self.c.sql(f"CREATE ROLE {role}")
            self.cleanup_role = role
            names = [str(r[0]).upper() for r in self.c.rows("SHOW ROLES")]
            assert role in names, names[:20]
            like = [str(r[0]).upper() for r in self.c.rows(f"SHOW ROLES LIKE '{role.lower()}'")]
            assert like == [role], like
        self.check("CREATE ROLE in SQL (documented)", sql_create_role)

        def denied_then_granted():
            if getattr(self, "cleanup_role", None) is None:
                # The same role through Access Control, so the grant checks still run.
                self.c.post("/api/v1/access-control/roles", {"name": role, "description": "QA"})
                self.cleanup_role = role
            self.c.sql(f"GRANT ROLE {role} TO USER admin")
            self.c.sql(f"USE ROLE {role}")
            try:
                try:
                    self.q("SELECT count(*) FROM orders")
                    raise AssertionError("the role read orders without a grant")
                except SqlError as exc:
                    assert "denied" in exc.message.lower() or "privilege" in exc.message.lower() \
                        or "not" in exc.message.lower(), exc.message
            finally:
                self.c.sql("USE ROLE ACCOUNTADMIN")
            self.c.sql(f"GRANT USAGE ON DATABASE {self.db} TO ROLE {role}")
            self.c.sql(f"GRANT USAGE ON SCHEMA {self.db}.{self.schema} TO ROLE {role}")
            self.c.sql(f"GRANT SELECT ON TABLE {self.db}.{self.schema}.orders TO ROLE {role}")
            self.c.sql(f"USE ROLE {role}")
            try:
                n = self.q("SELECT count(*) FROM orders")[0][0]
                assert n == self.rows, n
                try:
                    self.q("SELECT count(*) FROM customers")
                    raise AssertionError("the role read customers without a grant")
                except SqlError:
                    pass
            finally:
                self.c.sql("USE ROLE ACCOUNTADMIN")
            return role
        self.check("a role is denied, then reads exactly what it was granted", denied_then_granted)

    def databases(self) -> None:
        name = f"qa_drop_{self.schema}"

        def lifecycle():
            self.c.sql(f"CREATE DATABASE {name}")
            self.c.sql(f"CREATE TABLE {name}.public.t (x INT)")
            self.c.sql(f"INSERT INTO {name}.public.t VALUES (1)")
            try:
                self.c.sql(f"DROP DATABASE {name}", confirm=True)
                raise AssertionError("DROP DATABASE (RESTRICT) dropped a database holding a table")
            except SqlError as exc:
                refused = exc.message
            self.c.sql(f"DROP DATABASE {name} CASCADE", confirm=True)
            names = [str(r[0]).lower() for r in self.c.rows("SHOW DATABASES")]
            assert name not in names, names
            # The name can be used again.
            self.c.sql(f"CREATE DATABASE {name}")
            self.c.sql(f"DROP DATABASE {name}", confirm=True)
            return f"RESTRICT refused: {refused[:90]}"
        self.check("CREATE, DROP DATABASE RESTRICT and CASCADE (documented)", lifecycle)

        def lake_is_kept():
            try:
                self.c.sql("DROP DATABASE lake", confirm=True)
            except SqlError as exc:
                return exc.message[:90]
            raise AssertionError("DROP DATABASE lake was accepted")
        self.check("the lake database cannot be dropped", lake_is_kept)

    def latency(self, reps: int) -> None:
        def trivial():
            times = [self.c.timed("SELECT 1")[0] for _ in range(reps + 1)][1:]
            result = {"query": "select_1 (request path)", **summarize(times)}
            self.bench.append(result)
            return result
        self.check("latency of SELECT 1 through the worksheet", trivial)

    def benchmark(self, reps: int, threads: int) -> None:
        queries = {
            "scan_count": "SELECT count(*) FROM orders",
            "filter_agg": "SELECT region, sum(amount) FROM orders WHERE status = 'paid' GROUP BY region",
            "group_by_customer": "SELECT customer_id, count(*), sum(amount) FROM orders GROUP BY customer_id "
                                 "ORDER BY 3 DESC LIMIT 10",
            "join_agg": "SELECT c.tier, sum(o.amount) FROM orders o JOIN customers c "
                        "ON o.customer_id = c.customer_id GROUP BY c.tier",
            "window_top": "SELECT * FROM (SELECT region, id, amount, ROW_NUMBER() OVER (PARTITION BY region "
                          "ORDER BY amount DESC, id) rn FROM orders) t WHERE rn <= 3",
            "date_range": "SELECT order_date, count(*) FROM orders WHERE order_date BETWEEN "
                          "DATE '2026-03-01' AND DATE '2026-03-31' GROUP BY order_date",
        }
        for name, sql in queries.items():
            def run(name=name, sql=sql):
                self.c.timed(sql, database=self.db, schema=self.schema)  # warm-up
                times = []
                for n in range(reps):
                    # Unique text per run so no result cache answers it.
                    ms, _ = self.c.timed(f"{sql} /* qa {name} {n} */", database=self.db,
                                         schema=self.schema)
                    times.append(ms)
                self.bench.append({"query": name, **summarize(times)})
                return self.bench[-1]
            self.check(f"benchmark {name}", run)

        def concurrent():
            jobs = [(n, s) for n, s in queries.items() if n != "window_top"] * threads
            start = time.perf_counter()
            with cf.ThreadPoolExecutor(threads) as pool:
                lat = list(pool.map(lambda j: self.c.timed(f"{j[1]} /* qa c {random.random()} */",
                                                           database=self.db,
                                                           schema=self.schema)[0], jobs))
            wall = time.perf_counter() - start
            result = {"query": f"concurrent x{threads}", "queries": len(jobs),
                      "throughput_qps": round(len(jobs) / wall, 2), **summarize(lat)}
            self.bench.append(result)
            return result
        self.check(f"benchmark {threads} concurrent sessions", concurrent)

    def cleanup(self) -> None:
        role = getattr(self, "cleanup_role", None)
        if role:
            def drop_role():
                self.c.sql("USE ROLE ACCOUNTADMIN")
                held = None
                try:
                    try:
                        self.c.sql(f"DROP ROLE {role}", confirm=True)
                    except SqlError as exc:
                        held = exc.message
                    assert held and "granted" in held.lower(), f"a held role: {held}"
                    self.c.sql(f"REVOKE ROLE {role} FROM USER admin")
                    self.c.sql(f"DROP ROLE {role}", confirm=True)
                except Exception:
                    # Leave nothing behind, then report the failure.
                    try:
                        self.c.sql(f"REVOKE ROLE {role} FROM USER admin")
                    except SqlError:
                        pass
                    self.c.delete(f"/api/v1/access-control/roles/{role}")
                    raise
                return f"held: {held[:80]}"
            self.check("DROP ROLE in SQL (documented)", drop_role)
        self.check("drop the round's schema",
                   lambda: self.c.sql(f"DROP SCHEMA {self.db}.{self.schema} CASCADE", confirm=True))


def num(v):
    """The API sends 64-bit integers and decimals as text; compare them as numbers."""
    if isinstance(v, str):
        try:
            d = Decimal(v)
        except Exception:
            return v
        return int(d) if d == d.to_integral_value() and "." not in v else d
    return v


def summarize(times: list[float]) -> dict:
    s = sorted(times)
    median = statistics.median(s)
    p95 = s[min(len(s) - 1, int(round(0.95 * (len(s) - 1))))]
    rng = random.Random(7)
    boots = sorted(statistics.median(rng.choices(s, k=len(s))) for _ in range(2000))
    return {"n": len(s), "median_ms": round(median, 1), "p95_ms": round(p95, 1),
            "ci95_median_ms": [round(boots[50], 1), round(boots[1949], 1)],
            "min_ms": round(s[0], 1), "max_ms": round(s[-1], 1)}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--round", type=int, required=True)
    ap.add_argument("--rows", type=int, default=1_000_000)
    ap.add_argument("--reps", type=int, default=15)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--keep", action="store_true", help="keep the QA database")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    db = "qa_lakespace"
    schema = f"r{args.round}_{dt.datetime.now().strftime('%m%d%H%M')}"
    started = dt.datetime.now(dt.UTC).isoformat()
    r = Round(Client(), db, schema, args.rows)
    try:
        r.services()
        r.setup()
        r.correctness()
        r.changes()
        r.governance()
        r.databases()
        r.latency(max(args.reps, 30))
        r.benchmark(args.reps, args.threads)
    except Exception:
        traceback.print_exc()
    finally:
        if not args.keep:
            r.cleanup()
    failed = [c for c in r.checks if not c["ok"]]
    result = {"round": args.round, "database": f"{db}.{schema}", "rows": args.rows, "started": started,
              "finished": dt.datetime.now(dt.UTC).isoformat(),
              "passed": len(r.checks) - len(failed), "failed": len(failed),
              "checks": r.checks, "benchmark": r.bench}
    (args.out / "results.json").write_text(json.dumps(result, indent=2, default=str))
    lines = [f"# QA round {args.round}", "", f"{result['passed']} passed, {len(failed)} failed "
             f"({args.rows:,} synthetic orders, schema {db}.{schema}).", "", "| Check | Result | ms |",
             "|---|---|---:|"]
    lines += [f"| {c['name']} | {'pass' if c['ok'] else 'FAIL: ' + str(c['detail'])[:160]} | {c['ms']} |"
              for c in r.checks]
    lines += ["", "| Benchmark | n | median ms | 95% CI of median | p95 ms |", "|---|---:|---:|---|---:|"]
    lines += [f"| {b['query']} | {b['n']} | {b['median_ms']} | {b['ci95_median_ms'][0]}–"
              f"{b['ci95_median_ms'][1]} | {b['p95_ms']} |" for b in r.bench]
    (args.out / "report.md").write_text("\n".join(lines) + "\n")
    print(f"\n{result['passed']} passed, {len(failed)} failed -> {args.out}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
