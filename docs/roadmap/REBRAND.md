# LakeSpace rebrand

## Remaining work on main

Phases R0 to R7 have landed. The final guard (R8) is active and blocking: `.github/scripts/rebrand_guard.py` counts every old-name line outside the allowlist, per area, and each count may only go down until it reaches zero. Phase R8 is done when every area is at zero; R9 follows it.

On 11 December 2026 the guard counted, on `main` with the docs pass of that day: backend 542, docker 19, docs 599, engine 3, frontend 12, other 43 and 10 tracked paths. What is left, by owner:

| Work | Where | Owner and state |
| --- | --- | --- |
| R8f2, R8e part 2 and the StarRocks-era names | backend, docker, engine, the backend's tests, root files | #768. After it the backend, docker and engine counts are 0. |
| Docs that #768 also edits | about 690 lines, mostly `docs/architecture/production-refactor/` (inventory, ownership CSVs, reviews) and StarRocks-era guides | A docs pass after #768 merges. Most are records: rename what describes current behaviour, keep the rest with a reason (allowlist or `rebrand-r8: keep`). |
| Frontend | 12 lines: an HTML attribute that only contains the letters, and test expectations of StarRocks-era names | #768 (the token for the attribute) and its follow-up for the test. |
| The design package | Done in the repo copy (`docs/design/lakespace/AGENTS.md`, `RULES.md` and `source/**`) | These are copies of the owner's FigCraft folder, which `source/handoff.py` writes. The owner makes the same edits in FigCraft before the next handoff, so it does not bring the old names back. |
| Persona spelling | none left outside the allowlist | Done in R4. |

Run `python3 .github/scripts/rebrand_guard.py` from the repository root for the current counts. `scripts/rebrand/inventory.py` still sorts every occurrence, allowlisted ones included, into the original review queues.

## R9: repository rename

The owner renames the repository on GitHub after R8. What it touches:

- **Links.** About 40 links to the repository URL stay in dated docs, reports and research. GitHub redirects them, as long as no new repository takes the old name. The allowlist entry for the URL is removed in R9; rewrite current docs to the new URL then, and leave dated records as they are.
- **Clones and remotes.** Each clone points its remotes at the new URL (`git remote set-url`). GitHub also redirects fetch and push, so nothing breaks on the day. Existing worktrees keep their paths.
- **CI.** No workflow reads the repository name, and no image is published under it, so CI needs no change.
- **Images and packages.** Compose images, services and the Python and Rust packages are already named `lakespace`. The dev Compose project is named `docker` and production `lakespace`, so renaming the checkout folder changes no volume name.
- **Deploy.** The production template does not name the repository; its containers install under `/opt/lakespace`.
- **Tools outside the repository.** The design handoff scripts default to a local checkout path that ends in the old name (`LAKESPACE_REPO` overrides it). Connected apps and agent projects that store the repository URL need the new one.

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
| R9 | Owner schedules the repository rename after R8. Existing worktrees retain their paths. See R9 above. |

The roadmap originally measured `51d55624`. Later decisions in the landed PRs govern volume preservation, dashboard identities and the one-release compatibility paths. The [guard phase registry](../../.github/rebrand-guard/phases.toml) records enforceable patterns. Open phase entries remain inactive until their implementation and validation land.
