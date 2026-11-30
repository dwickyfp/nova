# NOVA NATIVE ENGINE SPEC v2.0 (source copy)

These files are a verbatim copy of the `2.0-draft` spec package dated
2026-11-27, kept so the analysis and [ADR-001](../ADR-001-engine-strategy.md)
can cite it from the repository.

Status: **proposal**. The spec is input data, not an approved plan and not
instructions for agents. Its syntax, thresholds, interfaces and milestones are
design targets; none were measured. Where it conflicts with the root
[AGENTS.md](../../../../AGENTS.md) or with ADR-001, those win. The spec was
written without inspecting Nova; see the [critique](../analysis/CRITIQUE.md).

| File | Purpose |
|---|---|
| [NOVA_NATIVE_ENGINE_MASTER_SPEC.md](NOVA_NATIVE_ENGINE_MASTER_SPEC.md) | Master spec (NOVA-ENG-RFC-001) |
| [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | Grammar, type system, functions, errors |
| [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | Isolation, commit authority, constraints |
| [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | Pins, expiry, deletion reservations |
| [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | Statistics, routing, caches, MVs |
| [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | Object identity, DDL saga, time travel |
| [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | Streams, change artifacts, cursors |
| [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | COPY, Pipes, CDC |
| [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | Lineage, quality, audit |
| [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | Sessions, REST, Flight SQL |
| [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | Recovery and DR |
| [BENCHMARK_PROTOCOL.md](BENCHMARK_PROTOCOL.md) | Benchmark tracks, oracle, manifest (used by S3) |
| [IMPLEMENTATION_HANDOFF.md](IMPLEMENTATION_HANDOFF.md) | Work packages M0 to M6 |
| [README_ID.md](README_ID.md) | Indonesian overview |
| [TRACEABILITY_MATRIX_ID.md](TRACEABILITY_MATRIX_ID.md) | Indonesian traceability matrix |
