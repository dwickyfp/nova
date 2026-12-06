# Group 09 Semantics: implementation report

Harness: `.lakespace-audit/shots/09-semantics/` (`shoot.sh`, `diff.py`) with the group 08 `harness.mjs`. Frames 16–16f also load `ontology-mocks.mjs` through `MOCKS=`, which holds the generator's ontology data (`s2.mjs` ONT_DOMAINS, ONT_CONCEPTS, ONT_EDGES and `st_intel.mjs`). Shots are 1440×900 in light and dark. Each frame has `<id>-<theme>.png`, `-heat.png` (threshold 24) and `-comp.png` (design | built). The "before" figures are the first shot of this round. "Not measured" means the old screen had no shot at the frame's state. "Not built" means the screen did not exist.

Red on every frame that is not ours: the shell. The harness signs in as ANALYST, so the sidebar hides Governance and Admin and the user block reads ANALYST. The frames draw ACCOUNTADMIN chrome there. This is the same shell residue the earlier rounds recorded.

Coordinator decisions (6 December 2026):
- Metric references (15, 15f): a place uses a metric when its definition references it, whether or not anyone ran it lately. This is the 0083 index, and a one-time backfill is described in `HOW_TO_RUN.md`.
- Ontology (msg_088f06a132f1): the optional fields are a contract version bump. Old manifests keep their hashes byte for byte, and the new fields (stands for, headline label, icon, verb, cardinality, join) are LATER fields. The join check runs as the caller's role. KPI, sparkline and change come live from the concept's validated Semantic View binding as the caller's role. Without a binding or a grant, an empty state is shown, never placeholder numbers. Trust comes from the release and drift state that already exist. The fields live in the jsonb payload, so they needed **no migration**, and 0086 went to entities.
- Entities (msg_df3919d92406): the relation, key types and owner role are optional. A sourceless entity is visible only to its owner role (including roles that inherit it) and to admins. Another role gets "not found", not "forbidden". The decision named 0087. Because ontology needed no migration, this went in as **0086**, the next free number.

## Frames

| Frame | Diff light before → after | Dark after | Deviations | Status | PNG |
|---|---|---|---|---|---|
| 14 Semantic Views | 2.58 → 2.15 | 2.62 → 2.20 | Round 2: the harness holds the frame's seven views (5 published, 2 drafts), so the chips read All 7 / Published 5 / Drafts 2 as drawn. The list shows all seven rows; the frame draws the first five over its count of seven, which is most of the change from 1.78. Queries · 7 d is counted for everyone (0082), as one number per view. | match | `09-semantics/14-light-comp.png`, `14-dark-comp.png` |
| 14a New view | not built → 1.87 (first shot 3.01) | not built → 1.89 (first shot 2.78) | The 540 px four-step dialog. Steps 2–4 were checked by eye (`14a-step3-light.png`). The full-page builder and "Import a definition" remain as the advanced path. | match | `14a-light-comp.png`, `14a-dark-comp.png` |
| 15 Semantic View · Detail | not measured → 2.12 | not measured → 2.18 | Round 2 (coordinator decision): the harness has the frame's 22 metrics and 18 dimensions, so the tabs read Metrics 22 and Dimensions 18. The metric table body is the frame's height (six rows) and scrolls inside it under a fixed header, so all 22 can be reached with no pager. "Used in" reads the 0083 reference index. The Overview and Try and improve tabs are product features and stay. | match | `15-light-comp.png`, `15-dark-comp.png` |
| 15a Dimensions | not measured → 2.40 | not measured → 2.44 | Round 2: 18 dimensions in a body eight rows high that scrolls under a fixed header, with the pager the frame draws. "Showing 1–8 of 18" names the rows in view and changes as the body scrolls. Access (Everyone, Masked, Row filter) comes from the table's access rules for the viewer's active role. Row order: the frame interleaves tables (region, order_date, order_month, plan, customer_email, channel, …); a definition lists each table's fields together, so channel follows order_month and country follows customer_email. | match | `15a-light-comp.png`, `15a-dark-comp.png` |
| 15b Relationships | not measured → 1.90 | not measured → 2.11 | None. A 230 px join diagram and a Joins table. | match | `15b-light-comp.png`, `15b-dark-comp.png` |
| 15c YAML | not measured → 3.55 | not measured → 3.58 | Accepted deviation (coordinator decision, round 2): the tab shows the stored Ossie definition. The frame's sample is not a valid definition (it uses `tables`, `base_table` and `expr`, and its dimension reads `regions.region_name` with no regions table declared), so it cannot be stored. No second authoring format and no migration were added for it. | match (accepted deviation) | `15c-light-comp.png`, `15c-dark-comp.png` |
| 15d Versions | not measured → 2.13 | not measured → 2.24 | The author, change note and "restored from" are new (0084), and "N dashboards affected" is new (0085, content free). The database sets the author from the bound principal. Initials come from usernames (SA, JO), where the frame draws SM and JD from full names. The change lines for v9 ("No changes to the definition": masking is an access rule, not part of the definition) and v8 ("First version", the oldest one listed) are computed, not typed. The frame highlights v11; the list highlights the current version. | match | `15d-light-comp.png`, `15d-dark-comp.png` |
| 15e Metric preview | not measured → 2.71 | not measured → 2.75 | The SQL card shows the compiled SQL until the engine dialect has semantic view query syntax (coordinator decision); the frame's `FROM SEMANTIC …` does not exist in the SQL frontend. | match | `15e-light-comp.png`, `15e-dark-comp.png` |
| 15f Metric lineage | not measured → 2.14 | not measured → 2.20 | "Used by" reads the 0083 index and lists only the places the active role can open. The total is a count of all places. | match | `15f-light-comp.png`, `15f-dark-comp.png` |
| 16 Business Ontology · Graph | not built → 3.02 | not built → 3.18 | The canvas is the page. The layout follows `ontologyCanvas`: domains holding only metrics become bands, and columns follow the relation flow. List keeps the governance tabs (Overview…Domains) behind the Graph/List switch. Figures and sparklines are live from each concept's binding, as the caller's role. The rest is 1 px text and antialiasing. Header buttons are 1–2 px narrower (Geist metrics). | match | `16-light-comp.png`, `16-dark-comp.png` |
| 16a New concept | not measured → 2.88 | not measured → 2.84 | Domain stays a select (coordinator decision); the frame draws a text field. The focus ring on New concept behind the dim is not drawn, because focus moves into the dialog. The dialog proposes a concept and its relations in one proposal. | match | `16a-light-comp.png`, `16a-dark-comp.png` |
| 16b Releases | not built → 2.29 | not built → 2.39 | Draft changes and checks come from `/ontology/releases/draft`. Publish (prepare, then publish) is shown only to roles that can publish. Roll back restores the chosen release. | match | `16b-light-comp.png`, `16b-dark-comp.png` |
| 16c Inspector · Relations | not built → 2.99 | not built → 3.15 | Relations with a cardinality come first. A join relation's caption reads "Through {table}". The "measures" caption is the stored justification. | match | `16c-light-comp.png`, `16c-dark-comp.png` |
| 16d Inspector · Data | not built → 3.18 | not built → 3.35 | Rows, metrics and the sample are read as the caller's role. Without a table or a grant, the tab shows an empty state. | match | `16d-light-comp.png`, `16d-dark-comp.png` |
| 16e Focus on a concept | not built → 3.20 | not built → 3.37 | Round 2: the inspector shows the frame's definition ("…counted once it is paid. Cancelled and test orders are left out."), and the card shows the frame's shorter line ("…once paid.") from a new optional concept field, **Card line** (`summary`, a hash-safe LATER field like `icon`). The inspector's text box is 288 px wide, as drawn (16 px start and 15 px end padding inside the 320 px panel). "Joins verified on X of N" comes from the join checks. Certified by and role come from the approving review. | match | `16e-light-comp.png`, `16e-dark-comp.png` |
| 16f Hover on a relation | not built → 3.45 | not built → 3.57 | None. The card matches the frame; its join check (99.8 %) is run as the caller's role. | match | `16f-light-comp.png`, `16f-dark-comp.png` |
| 18a New entity | not measured → 1.27 | not measured → 1.34 | The backdrop is frame 18's list. The relation, key types and owner role are optional (0086). | match | `18a-light-comp.png`, `18a-dark-comp.png` |

The owner avatars use the names mira_rossi, sara_kusuma, jon_tran and dewi_lee, which hash to the frame's avatar tones.

## Round 2 (6 December 2026)

The coordinator accepted group 09 except for four data deviations: 14, 15, 15c and 16e. All four are fixed or settled:

- **14:** the harness has the frame's seven views.
- **15 and 15a:** the harness has the frame's 22 metrics and 18 dimensions. Both tables scroll inside the frame's height under a fixed header.
- **15c:** an accepted deviation. The frame's sample cannot be stored as a valid definition.
- **16e:** the frame's definition, plus a new optional Card line for the shorter text on the canvas card.

Two more changes came out of this round:

- **Card line:** the concept proposal form gained a Card line field. Editing a concept no longer drops its table, figure label or icon.
- **Inspector width:** the inspector's end padding is now 15 px, so its text runs 288 px wide like the frame.

## Shared fix

`AppliedFilterChip` (`native-dataviz/lake-kit.tsx`): the clear button is 12 px with an 8 px hit extension (SPEC: × 12 px). It was 16 px. Frame 15 was reshot after the fix and is unchanged.

## Backend and migrations

- 0082 `semantic_view_query_counts`: queries per view over 7 days, as one number per view.
- 0083 `semantic_metric_references`: the index of places that use each metric, filled at save time, plus a backfill module.
- 0084 version authors: the author, change note and `restored_from`.
- 0085 dashboard impact per version: content free.
- 0086 sourceless entities: the relation is optional, with key types and an owner role. Only the owner role, roles that inherit it and admins can read a sourceless entity; anyone else gets "not found".
- Ontology (round 2): `summary` (Card line) is an optional LATER field on concepts; records without it keep their hashes (`test_ontology_contract_v2`), and the graph card returns it.
- Ontology:
  - Contract fields: `ConceptIcon`, stands for, headline label, verb, cardinality and join. All are LATER fields, so the hashes are unchanged.
  - New endpoints: graph, headline, concept data, join check and release draft.
  - The graph cards carry certified by, certified role and certified at (from the review), the owner, the icon and `checks_passed`.
- Explorer: the entity summary skips sourceless entities.

## Gates

- **Ruff, changed files:** my files are clean. Six E501 errors remain in files owned by other sessions: `assistant/router.py:698`, `assistant/service.py:2627`, `search/suggestions.py:45`, `test_agent_transfer.py:108`, `test_astro_chat_grants.py:37` and `test_skill_sharing.py:27`.
- **mypy:** `mypy app` is clean (854 files).
- **Unit tests:** 15118 passed and 16 failed, with 3 collection errors.
  - Nine `test_workspace_file_versions` failures came from the new 0083 save-time indexing. I fixed the fake repo, and those 14 tests now pass.
  - The other failures are not mine:
    - scipy and ML failures on Darwin: forecast, route optimization, `ml_engine_training_sql`, and the 3 collection errors;
    - `test_worksheet_session_statements`, from another session's LakeSpace rename key.
- **PG17:**
  - 106 passed: intelligence, ontology, business ontology, metric references and migrator.
  - Another 11 passed: metric-reference and version-author tests.
- **Frontend:**
  - eslint on changed files is clean, and `tsc -b --noEmit` is clean.
  - The ontology suite (31 tests) and the docs suite (15 tests) pass.
  - The full vitest run with `--maxWorkers=2`:
    - 2424 passed and 2 failed, in 301 of 302 files.
    - Both failures are in `assistant/assistant-panel.test.tsx` (another session's file) and timed out at about 15 s under full-suite load.
    - Run alone, the file passed all 26 tests.
- **/docs:** updated `ai-ml/08-business-ontology.md` (rewritten for the graph), `ai-ml/01-entities.md` and `ai-ml/07-semantic-views.md`. I viewed the business-ontology page (`docs-ontology-light.png`).
- **Not run:** the live engine checks for role-scoped figures and join checks. There is no StarRocks here by rule. These paths are covered by unit tests and PG17 tests only.
