"""BI benchmark cases over the TPC-H lab dataset (BENCHMARK_PROTOCOL B6.1, LakeSpace BI corpus).

Each case belongs to one workload class from ``WORKLOAD_CLASSES`` and
has deterministic parameter variants (B8 ``REPEATED_FILTER_VARIANTS``), so
repeated runs exercise filter pushdown rather than an exact-text cache.
Every ordered case orders by a unique key, so the oracle can compare order.

The dataset is ``tests.benchmark.tpch_lab.seed`` (about scale factor 0.01).
It is a deterministic fixture, not a production-sized dataset; reports state
that. The classes are the workload inventory's (``WORKLOAD_INVENTORY.md``).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from tests.benchmark.tpch_lab.seed import DATABASE, PRIORITIES, REGIONS, SEGMENTS

#: The workload inventory's classes (``WORKLOAD_INVENTORY.md``).
QUERY_CLASSES = (
    "kpi",
    "top_k",
    "time_intelligence",
    "crossfilter",
    "grouped_aggregate",
    "drill",
    "scan_preview",
    "catalog_metadata",
    "session_probe",
)
OTHER_CLASSES = ("etl", "dml", "ddl", "metadata_session", "transaction", "other")
WORKLOAD_CLASSES = QUERY_CLASSES + OTHER_CLASSES


@dataclass(frozen=True)
class Case:
    case_id: str
    workload_class: str
    template: str
    variants: tuple[dict[str, str], ...]
    ordered: bool

    def __post_init__(self) -> None:
        if self.workload_class not in WORKLOAD_CLASSES:
            raise ValueError(f"Unknown workload class {self.workload_class}")
        if not self.variants:
            raise ValueError("A case needs at least one variant")

    def sql(self, variant: int, database: str) -> str:
        values = {"db": database, **self.variants[variant % len(self.variants)]}
        return self.template.format(**values)


_MONTHS = tuple(f"2026-{m:02d}-01" for m in range(1, 10))
_WINDOWS = tuple({"start": _MONTHS[i], "end": _MONTHS[i + 1]} for i in range(len(_MONTHS) - 1))


def _quoted(values: Sequence[str]) -> str:
    return ", ".join("'" + value.replace("'", "''") + "'" for value in values)


CASES: tuple[Case, ...] = (
    Case(
        "bi.session_probe", "session_probe", "SELECT 1 AS probe", ({},), ordered=True,
    ),
    Case(
        "bi.kpi.revenue_window", "kpi",
        "SELECT COUNT(*) AS orders, SUM(o_totalprice) AS revenue FROM `{db}`.orders "
        "WHERE o_orderdate >= DATE '{start}' AND o_orderdate < DATE '{end}'",
        _WINDOWS, ordered=True,
    ),
    Case(
        "bi.top_k.customers_by_region", "top_k",
        "SELECT c.c_custkey, c.c_name, SUM(o.o_totalprice) AS revenue "
        "FROM `{db}`.orders o JOIN `{db}`.customer c ON o.o_custkey = c.c_custkey "
        "JOIN `{db}`.nation n ON c.c_nationkey = n.n_nationkey "
        "JOIN `{db}`.region r ON n.n_regionkey = r.r_regionkey "
        "WHERE r.r_name = '{region}' "
        "GROUP BY c.c_custkey, c.c_name ORDER BY revenue DESC, c.c_custkey LIMIT 10",
        tuple({"region": region} for region in REGIONS), ordered=True,
    ),
    Case(
        "bi.time.monthly_revenue_mom", "time_intelligence",
        "SELECT month, revenue, revenue - LAG(revenue) OVER (ORDER BY month) AS change "
        "FROM (SELECT DATE_TRUNC('month', o_orderdate) AS month, SUM(o_totalprice) AS revenue "
        "FROM `{db}`.orders o JOIN `{db}`.customer c ON o.o_custkey = c.c_custkey "
        "WHERE c.c_mktsegment = '{segment}' GROUP BY DATE_TRUNC('month', o_orderdate)) m "
        "ORDER BY month",
        tuple({"segment": segment} for segment in SEGMENTS), ordered=True,
    ),
    Case(
        "bi.crossfilter.segment_priority", "crossfilter",
        "SELECT c.c_mktsegment, o.o_orderpriority, COUNT(*) AS orders, "
        "SUM(o.o_totalprice) AS revenue FROM `{db}`.orders o "
        "JOIN `{db}`.customer c ON o.o_custkey = c.c_custkey "
        "JOIN `{db}`.nation n ON c.c_nationkey = n.n_nationkey "
        "JOIN `{db}`.region r ON n.n_regionkey = r.r_regionkey "
        "WHERE r.r_name = '{region}' AND o.o_orderpriority IN ({priorities}) "
        "GROUP BY c.c_mktsegment, o.o_orderpriority",
        tuple(
            {"region": region, "priorities": _quoted(PRIORITIES[i % 3: i % 3 + 2])}
            for i, region in enumerate(REGIONS)
        ),
        ordered=False,
    ),
    Case(
        "bi.grouped.pricing_summary", "grouped_aggregate",
        "SELECT l_returnflag, l_linestatus, SUM(l_quantity) AS qty, "
        "SUM(l_extendedprice) AS base, SUM(l_extendedprice * (1 - l_discount)) AS net, "
        "AVG(l_discount) AS avg_discount, COUNT(*) AS lines FROM `{db}`.lineitem "
        "WHERE l_shipdate < DATE '{end}' GROUP BY l_returnflag, l_linestatus",
        _WINDOWS, ordered=False,
    ),
    Case(
        "bi.join.supplier_nation_revenue", "grouped_aggregate",
        "SELECT n.n_name, SUM(l.l_extendedprice * (1 - l.l_discount)) AS revenue "
        "FROM `{db}`.lineitem l JOIN `{db}`.supplier s ON l.l_suppkey = s.s_suppkey "
        "JOIN `{db}`.nation n ON s.s_nationkey = n.n_nationkey "
        "JOIN `{db}`.part p ON l.l_partkey = p.p_partkey "
        "WHERE p.p_size <= {size} GROUP BY n.n_name",
        tuple({"size": str(size)} for size in (10, 20, 30, 40, 50)), ordered=False,
    ),
    Case(
        "bi.drill.customer_orders", "drill",
        "SELECT o_orderkey, o_orderdate, o_orderstatus, o_totalprice FROM `{db}`.orders "
        "WHERE o_custkey = {customer} ORDER BY o_orderdate, o_orderkey LIMIT 1000",
        tuple({"customer": str(key)} for key in (1, 2, 4, 5, 7, 8, 10, 11)), ordered=True,
    ),
    Case(
        "bi.preview.lineitem", "scan_preview",
        "SELECT l_orderkey, l_linenumber, l_quantity, l_extendedprice, l_shipdate "
        "FROM `{db}`.lineitem ORDER BY l_orderkey, l_linenumber LIMIT 100",
        ({},), ordered=True,
    ),
    Case(
        "bi.metadata.tables", "catalog_metadata",
        "SELECT table_name FROM information_schema.tables WHERE table_schema = '{db}' "
        "ORDER BY table_name",
        ({},), ordered=True,
    ),
)

DEFAULT_DATABASE = DATABASE
