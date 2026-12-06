# LakeSpace rebrand

## Remaining work on main

At `958cef96`, after #578, the guard found zero violations of completed phases. Its informational scan found 12,304 lines containing either old name after allowlisted paths and tokens were removed. The product spelling occurred 13,120 times on 11,301 lines, and the persona spelling occurred 1,146 times on 1,031 lines. Separately, 58 tracked paths contained the old product spelling and 41 contained the old persona spelling.

Run `python3 scripts/rebrand/inventory.py` from the repository root to reproduce the following review queues. The six area columns and Total count case-insensitive occurrences of the old product spelling in file contents. Persona counts the old assistant spelling across those areas. A line with two matches contributes twice. Path names are counted separately above. The area totals reconcile to the guard input even when a line mentions both names.

| Review phase | backend | docs | frontend | engine | docker | other | Total | Persona |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| R1a | 2 | 0 | 0 | 0 | 0 | 0 | 2 | 0 |
| R2a | 0 | 0 | 0 | 650 | 0 | 0 | 650 | 0 |
| R3a | 1034 | 21 | 0 | 0 | 0 | 3 | 1058 | 0 |
| R3e | 1 | 0 | 0 | 0 | 11 | 1 | 13 | 0 |
| R3f | 3614 | 0 | 0 | 0 | 0 | 0 | 3614 | 0 |
| R4 | 406 | 0 | 0 | 0 | 0 | 0 | 406 | 554 |
| R5d | 3 | 0 | 0 | 0 | 0 | 0 | 3 | 0 |
| R5e | 0 | 0 | 0 | 5 | 670 | 81 | 756 | 0 |
| R6 | 0 | 0 | 1154 | 0 | 0 | 0 | 1154 | 590 |
| R6g | 0 | 452 | 0 | 0 | 0 | 202 | 654 | 0 |
| R7 | 2689 | 1724 | 0 | 270 | 53 | 49 | 4785 | 0 |
| R8 | 0 | 0 | 0 | 0 | 24 | 1 | 25 | 0 |
| R9 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2 |
| **All** | **7749** | **2197** | **1154** | **925** | **758** | **337** | **13120** | **1146** |

The script assigns explicit names such as metadata roles, service users, grammar contexts and the compatibility shim first. It assigns other occurrences to the owner of the containing file. For example, the backend queue includes fixtures, references to other domains and strings read from disk. Before editing an ambiguous match, check its producer, readers and stored representation. The counts measure review work. An applied migration, a physical volume or a stable identifier can require preservation. The R8 row includes HTML attributes and callback names that happen to contain the same letters.

## Ownership and dependencies

| Phase | Work and release condition |
| --- | --- |
| R0 | Guard and naming contract landed in #476 and #492. |
| R1, R1a | #479 delivered error codes, Flight metadata, assertion claims and engine settings. Review remaining proxy contract wording with its callers and tests. |
| R2, R2a | #516 delivered the Rust workspace rename. Review remaining engine source and fixtures by crate. Physical database, catalog and principal names belong to R7. |
| R3a | SQL frontend, proxy types and ANTLR grammar. Lane B owns the current grammar changes, including #589. Coordinate the rebase and parser regeneration with the coordinator after that lane merges. |
| R3b–R3f | Core Python types (#527), notebook runtime (#548) and test settings (#528) landed. R3f owns remaining backend modules, scripts and their tests, one domain per PR. R3e removes the notebook shim in the next release. |
| R4 | Backend persona, prompts, registries, model-readable libraries and evaluations. Coordinate release with R6a. Migrate stored assistant memories with row-count verification, then verify the persona with a live provider. |
| R5a–R5e | Runtime config (#562), deployment (#578) and observability (#568) landed. R5e covers remaining CI, Docker network and project references. Keep the prior physical volume mapping under both default and explicit Compose projects. Preserve stored dashboard identities and bookmarks. R5d removes the Redis read fallback and notebook sweep in the next release. |
| R6a–R6d | The redesign team in the zoanthid workspace owns UI labels, page restyles, responsive layouts, frontend identifiers and browser storage on `feat/lakespace-redesign`. The R6 row is its combined queue. |
| R6e–R6g | Engineering docs prose landed in #537 and #545. Review residual engineering guides, paths and repository skills separately from frontend content. |
| R7 | Physical PostgreSQL schemas, roles, RLS settings, Polaris identities, bucket contents and retirement of legacy databases belong to the W5 window. Verify object checksums, grants and restore drills there. |
| R8 | Switch the guard to blocking after R1–R6. Review incidental word matches and retained identifiers before activation. |
| R9 | Owner schedules the repository rename after R8. Existing worktrees retain their paths. |

The roadmap originally measured `51d55624`. Later decisions in the landed PRs govern volume preservation, dashboard identities and the one-release compatibility paths. The [guard phase registry](../../.github/rebrand-guard/phases.toml) records enforceable patterns. Open phase entries remain inactive until their implementation and validation land.
