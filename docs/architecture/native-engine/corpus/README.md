# Redacted workload corpus

This folder holds the output of
[`extract_corpus.py`](../../../../backend/tests/benchmark/engine/extract_corpus.py):

- `corpus.jsonl`: one redacted query shape per line, with its class, counts and
  history durations;
- `summary.json`: class shares, drop counts by reason and the time window.

Status: **pending.** No extraction has run yet; see
[WORKLOAD_INVENTORY](../WORKLOAD_INVENTORY.md#pending).

Before committing an extraction, confirm that it contains no literal values and
no identity columns. The extractor's tests check this, and a reviewer should
spot-check the shapes. Table and column names are kept because the benchmark
needs them. If a name itself is sensitive, remove that shape instead of
editing it by hand.
