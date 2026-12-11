# Module 13: Cluster Monitor

> Health of the query engine and LakeSpace's runtime services, and the gateway's query counters.

---

## What changed

The earlier version of this page managed StarRocks FE, BE and CN nodes
(`SHOW FRONTENDS`, `SHOW BACKENDS`, `ALTER SYSTEM ...`), read StarRocks HTTP
APIs and `information_schema` runtime views (`be_metrics`, `be_tablets`,
`fe_metrics`, ...), and drew a node dashboard. StarRocks was removed in the W5
cutover, so none of that exists any more. LakeSpace runs one engine, the Rust
LakeSpace gateway, and there are no nodes to add, drop or decommission from
the UI.

The page (**Monitor → Cluster Monitor** in the sidebar, `/monitoring/cluster`)
now shows two sections, read live.

---

## Services

One row per service, each with a status (**Healthy**, **Unhealthy** or
**Unknown**) and a short message, and a summary badge (**All healthy**,
**N services need attention**, or **N unknown**).

| Row | What is checked |
|-----|-----------------|
| **Query engine** | Whether the LakeSpace gateway answers its readiness check |
| **Session store** | Whether Redis answers `PING` |
| **Scheduler** | Whether an active scheduler holds the leader lease in the metadata database |
| **Workers** | How many workers sent a heartbeat within the expected window |

API: `GET /api/v1/monitoring/runtime-health`.

---

## Query health

Counters since the query engine last started, from the gateway's `Metrics`
Flight action:

| Label | Meaning |
|-------|---------|
| **Success rate** | Successful statements out of all statements |
| **Failed** | Statements that ended in an error |
| **Slow** | Shown as `—`: the gateway reports no slow-query counter |
| **Average**, **p95**, **p99** | Statement latency |
| **Connections** | Active gateway sessions |

Only the `ACCOUNTADMIN` role reads the gateway's metrics. Under any other role,
or before the gateway has served a statement, the page shows
**No query counters reported**. A failure to read the counters does not
affect the Services section.

API: `GET /api/v1/monitoring/metrics/fe` (the path keeps its earlier name; it
returns the gateway's metrics summary).

---

## Related monitoring pages

Query history, running statements and loads moved to their own pages under
**Monitor**:

| Page | Content |
|------|---------|
| **Queries** | Running statements (`SHOW QUERIES` in the caller's session; stopping one is `CANCEL QUERY`), query history from the audit log, query cost, and Autopilot |
| **Data Loads** | Load history from `SHOW LOADS` in the caller's session |
| **Production Health** | Alert rules evaluated against the gateway's readiness, error rate and latency, and the production readiness audit |

The gateway decides what each caller sees in every one of them: a caller sees
their own statements, and everyone's only under `ACCOUNTADMIN`.
