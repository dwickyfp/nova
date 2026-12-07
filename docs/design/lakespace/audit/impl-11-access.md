# Group 11 Access

44c saves one target role per operation on StarRocks. The role picker stays below the condition and explains that each role is saved separately. The confirmation identifies the saved role and distinguishes pending Ranger sync from enforcement. An unconfirmed save identifies the role for verification. This accepted deviation ends when the W5 authority can apply a multi-role change atomically.

## Latest frame captures

The percentages count pixels whose grayscale difference exceeds 24 at the reference viewport. Both paths point to harness captures.

| Frame | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 40 | 1.74% | 1.82% | `.lakespace-audit/shots/11-access/40-light.png` | `.lakespace-audit/shots/11-access/40-dark.png` |
| 40a | 2.82% | 2.71% | `.lakespace-audit/shots/11-access/40a-light.png` | `.lakespace-audit/shots/11-access/40a-dark.png` |
| 40b | 2.02% | 2.10% | `.lakespace-audit/shots/11-access/40b-light.png` | `.lakespace-audit/shots/11-access/40b-dark.png` |
| 40c | 2.09% | 2.18% | `.lakespace-audit/shots/11-access/40c-light.png` | `.lakespace-audit/shots/11-access/40c-dark.png` |
| 41 | 2.20% | 2.45% | `.lakespace-audit/shots/11-access/41-light.png` | `.lakespace-audit/shots/11-access/41-dark.png` |
| 41a | 4.36% | 3.26% | `.lakespace-audit/shots/11-access/41a-light.png` | `.lakespace-audit/shots/11-access/41a-dark.png` |
| 41b | 3.14% | 2.79% | `.lakespace-audit/shots/11-access/41b-light.png` | `.lakespace-audit/shots/11-access/41b-dark.png` |
| 41c | 2.22% | 2.23% | `.lakespace-audit/shots/11-access/41c-light.png` | `.lakespace-audit/shots/11-access/41c-dark.png` |
| 42 | 1.11% | 1.19% | `.lakespace-audit/shots/11-access/42-light.png` | `.lakespace-audit/shots/11-access/42-dark.png` |
| 42a | 4.31% | 3.24% | `.lakespace-audit/shots/11-access/42a-light.png` | `.lakespace-audit/shots/11-access/42a-dark.png` |
| 43 | 2.01% | 2.04% | `.lakespace-audit/shots/11-access/43-light.png` | `.lakespace-audit/shots/11-access/43-dark.png` |
| 43a | 1.49% | 1.60% | `.lakespace-audit/shots/11-access/43a-light.png` | `.lakespace-audit/shots/11-access/43a-dark.png` |
| 43b | 2.08% | 2.10% | `.lakespace-audit/shots/11-access/43b-light.png` | `.lakespace-audit/shots/11-access/43b-dark.png` |
| 43c | 3.78% | 2.85% | `.lakespace-audit/shots/11-access/43c-light.png` | `.lakespace-audit/shots/11-access/43c-dark.png` |
| 44 | 2.83% | 2.87% | `.lakespace-audit/shots/11-access/44-light.png` | `.lakespace-audit/shots/11-access/44-dark.png` |
| 44a | 2.19% | 2.20% | `.lakespace-audit/shots/11-access/44a-light.png` | `.lakespace-audit/shots/11-access/44a-dark.png` |
| 44b | 2.32% | 2.41% | `.lakespace-audit/shots/11-access/44b-light.png` | `.lakespace-audit/shots/11-access/44b-dark.png` |
| 44c | 3.34% | 3.29% | `.lakespace-audit/shots/11-access/44c-light.png` | `.lakespace-audit/shots/11-access/44c-dark.png` |
| 44d | 2.41% | 2.45% | `.lakespace-audit/shots/11-access/44d-light.png` | `.lakespace-audit/shots/11-access/44d-dark.png` |
| 45 | 2.03% | 2.14% | `.lakespace-audit/shots/11-access/45-light.png` | `.lakespace-audit/shots/11-access/45-dark.png` |
| 45a | 2.46% | 2.59% | `.lakespace-audit/shots/11-access/45a-light.png` | `.lakespace-audit/shots/11-access/45a-dark.png` |
| 45b | 2.57% | 2.78% | `.lakespace-audit/shots/11-access/45b-light.png` | `.lakespace-audit/shots/11-access/45b-dark.png` |
| 45c | 2.80% | 2.93% | `.lakespace-audit/shots/11-access/45c-light.png` | `.lakespace-audit/shots/11-access/45c-dark.png` |

Frame 43 shows the current serving authority’s grant inventory. The count difference is an accepted consequence of the 43c decision. The fixture has 24 table grants, six database grants, zero stage grants and eight other grants. Stage and semantic-view grants and delegation await the W5 authority described under 43c. Frame 43a uses host-specific membership grants and shows the last recorded use when the login identifies a single account.

Frame 44 stores both role lists on the named mask. Only the active role participates. Exceptions narrow this rule alone. The unit overlap regression passed, and PostgreSQL 17 preserved both lists and rejected conflicting revisions. Frame 44b reads successful data-rule changes and uses the same server filters for rows, pagination and counts.

## Verification

The final local backend run passed all 15,384 tests with 68% coverage. The frontend coverage run passed all 2,433 tests in 302 files with browser files serialized and the normal assertions and timeouts. V8 reported 57.18% line coverage and excluded two imported JSON data fixtures during remapping. Logs are `.lakespace-audit/shots/11-access/backend-repeat.log` and `.lakespace-audit/shots/11-access/frontend-coverage-serial.log`.

Full-application mypy passed after the group 12 fix for alert-rule writes. The frontend build and lint passed, with existing lint warnings. Both performance tests passed. The Data access documentation page rendered in Chromium. The final focused backend run passed 162 tests across access control, Audit projection, history and monitoring authorization. The two real PostgreSQL 17 checks for rule history and the Audit projection passed. They cover multiple people, change summaries and change kinds, failed and unrelated events, and literal hiding. The agent scorecard passed all 190 checks across 54 scenarios.

The L3 job selects `test_ranger_publishes_intersected_scope_and_role_local_mask` to publish and reread the effective role list and combined row predicate through real Ranger. The opt-in patched-FE suite registers `test_access_rules_intersect_scopes_and_keep_exceptions_local`. It executes governed SQL under two different active roles, checks the intersection, changes a second overlapping mask, and checks that a missing attribute yields zero rows even when the table contains the sentinel. Live enforcement is pending until a governed runner is available. The gateway real-engine job takes over these checks at W5. Local collection and harness screenshots do not establish live enforcement.

The first full backend run on this checkpoint passed 15,367 tests at 68% coverage and failed the Tasks mutation allowlist. The frontend run without another concurrent coverage suite passed 2,375 tests and failed 58. Rerunning the 44 failed browser files and two documentation files serially passed 373 of 374 tests. The remaining Tasks test measured an 810-pixel document at a bound of 800 pixels. The Tasks owner corrected the allowlist and the mobile scroller. The follow-up tests retain the original height bound.

## Capture history

Frame 43b retains the active-role explanation while Ranger serves data access. Role nesting appears in the engine grant graph. Each role requires its own Ranger data privileges. The accepted copy deviation ends when the Rust policy engine becomes the serving authority at the W5 cutover. At that point, switch to the frame wording about inherited privileges. The layout and grant provenance still require comparison against both frames.

| Frame | Light | Dark | Light / dark shots |
| --- | ---: | ---: | --- |
| 43b Nested roles | 2.10% | 2.13% | `.lakespace-audit/shots/11-access/43b-light.png` / `.lakespace-audit/shots/11-access/43b-dark.png` |

Both captures show PUBLIC, SALES_READ, ANALYST and SALES_ADMIN. The Nested by columns use the latest recorded grant for each current edge. The header still lacks the role creator, and the screenshot shell uses a different active role.

Frame 43c shows the disabled **Members can grant this to others** switch between the privileges and statement preview. Only security administrators can grant privileges today. This accepted deviation preserves the serving authorization model. The switch would map to `WITH GRANT OPTION` if the Rust policy engine adds it after W5.

43c measures 3.81% light and 2.84% dark. Shots are `.lakespace-audit/shots/11-access/43c-light.png` and `.lakespace-audit/shots/11-access/43c-dark.png`. Both captures select sales_db.refunds and SELECT. The object type selector exposes Table, Database and Catalog grants through the security administrator’s Ranger policy path.

43c lists Stage and Semantic view as unavailable. Ranger grants stage access at the schema level. A semantic view checks its underlying source relations. Neither choice grants access to a wider resource. Enable the two choices when the W5 cutover moves serving to the Rust policy authority with per-object grants (policy-engine revision 0069).

## Earlier Access captures

These measurements use the earlier Access screenshots. They are baselines for the open frame comparisons. The two recaptured dialogs are listed above.

| Frame | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 40 | 2.60% | 2.67% | `.lakespace-audit/shots/access-ops-admin/40-built-light.png` | `.lakespace-audit/shots/access-ops-admin/40-built-dark.png` |
| 40a | 3.27% | 3.26% | `.lakespace-audit/shots/access-ops-admin/40a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/40a-built-dark.png` |
| 40b | 2.79% | 2.84% | `.lakespace-audit/shots/access-ops-admin/40b-built-light.png` | `.lakespace-audit/shots/access-ops-admin/40b-built-dark.png` |
| 40c | 2.99% | 3.02% | `.lakespace-audit/shots/access-ops-admin/40c-built-light.png` | `.lakespace-audit/shots/access-ops-admin/40c-built-dark.png` |
| 41 | 2.26% | 2.29% | `.lakespace-audit/shots/access-ops-admin/41-built-light.png` | `.lakespace-audit/shots/access-ops-admin/41-built-dark.png` |
| 41a | 11.68% | 3.10% | `.lakespace-audit/shots/access-ops-admin/41a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/41a-built-dark.png` |
| 41b | 12.04% | 3.30% | `.lakespace-audit/shots/access-ops-admin/41b-built-light.png` | `.lakespace-audit/shots/access-ops-admin/41b-built-dark.png` |
| 41c | 10.55% | 2.98% | `.lakespace-audit/shots/access-ops-admin/41c-built-light.png` | `.lakespace-audit/shots/access-ops-admin/41c-built-dark.png` |
| 42 | 2.49% | 2.75% | `.lakespace-audit/shots/access-ops-admin/42-built-light.png` | `.lakespace-audit/shots/access-ops-admin/42-built-dark.png` |
| 42a | 10.32% | 4.01% | `.lakespace-audit/shots/access-ops-admin/42a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/42a-built-dark.png` |
| 43 | 2.41% | 2.45% | `.lakespace-audit/shots/access-ops-admin/43-built-light.png` | `.lakespace-audit/shots/access-ops-admin/43-built-dark.png` |
| 43a | 2.36% | 2.43% | `.lakespace-audit/shots/access-ops-admin/43a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/43a-built-dark.png` |
| 44 | 3.00% | 3.03% | `.lakespace-audit/shots/access-ops-admin/44-built-light.png` | `.lakespace-audit/shots/access-ops-admin/44-built-dark.png` |
| 44a | 2.59% | 2.60% | `.lakespace-audit/shots/access-ops-admin/44a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/44a-built-dark.png` |
| 44b | 2.69% | 2.81% | `.lakespace-audit/shots/access-ops-admin/44b-built-light.png` | `.lakespace-audit/shots/access-ops-admin/44b-built-dark.png` |
| 44c | 27.72% | 3.60% | `.lakespace-audit/shots/access-ops-admin/44c-built-light.png` | `.lakespace-audit/shots/access-ops-admin/44c-built-dark.png` |
| 44d | 2.31% | 2.36% | `.lakespace-audit/shots/11-access/44d-light.png` | `.lakespace-audit/shots/11-access/44d-dark.png` |
| 45 | 2.53% | 2.65% | `.lakespace-audit/shots/access-ops-admin/45-built-light.png` | `.lakespace-audit/shots/access-ops-admin/45-built-dark.png` |
| 45a | 3.28% | 3.42% | `.lakespace-audit/shots/access-ops-admin/45a-built-light.png` | `.lakespace-audit/shots/access-ops-admin/45a-built-dark.png` |
| 45b | 3.03% | 3.21% | `.lakespace-audit/shots/access-ops-admin/45b-built-light.png` | `.lakespace-audit/shots/access-ops-admin/45b-built-dark.png` |
| 45c | 3.11% | 3.18% | `.lakespace-audit/shots/access-ops-admin/45c-built-light.png` | `.lakespace-audit/shots/access-ops-admin/45c-built-dark.png` |


The 44d inspector labels both tables as synthetic examples, an accepted wording change. Its visual fixture supplies the frame’s three example addresses. The comparison uses synthetic values for both columns. The separate Rule tab can show a governed live sample when the signed-in caller can activate the indicated role. Frame 44a uses the caller’s own login and explicitly activates the selected role before it asks the governed query service for rows. Another principal, an unassigned role or a revoked role receives policy effects only. Four focused backend tests passed. Frame 44c now creates named role conditions alongside per-person scopes. Migration 0091 stores both definitions under the existing policy revision. The Ranger projection groups them with AND. A missing scope attribute denies every row, including rows containing the sentinel. The dialog states that the new rule narrows the existing scope. The preview counts only rows visible to the caller under the selected role.


| New capture | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 44a | 2.19% | 2.20% | `.lakespace-audit/shots/11-access/44a-light.png` | `.lakespace-audit/shots/11-access/44a-dark.png` |
| 44c | 29.15% | 3.46% | `.lakespace-audit/shots/11-access/44c-light.png` | `.lakespace-audit/shots/11-access/44c-dark.png` |

The intersection checks include ordinary scope values, a missing attribute and a physical row with the sentinel value. The focused backend run passed 74 tests. The PG17 migration and projection test passed after correcting the fixture’s actor revision. It verifies that a pending write fences a second writer, both rules appear separately and a later scope update retains the named rule. The local test uses a Ranger stand-in. The light 44c image still differs substantially from the frame.


Frames 40, 40b and 41 keep account lock controls disabled while StarRocks authenticates users. The explanation names the W5 authentication cutover. This accepted deviation switches to the serving PostgreSQL user store’s revision-checked lock and unlock operations when it owns authentication. Protected accounts remain read-only.


| Current capture | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 40 | 1.74% | 1.82% | `.lakespace-audit/shots/11-access/40-light.png` | `.lakespace-audit/shots/11-access/40-dark.png` |
| 40a | 2.82% | 2.71% | `.lakespace-audit/shots/11-access/40a-light.png` | `.lakespace-audit/shots/11-access/40a-dark.png` |
| 40b | 2.02% | 2.10% | `.lakespace-audit/shots/11-access/40b-light.png` | `.lakespace-audit/shots/11-access/40b-dark.png` |
| 41 | 2.32% | 2.35% | `.lakespace-audit/shots/11-access/41-light.png` | `.lakespace-audit/shots/11-access/41-dark.png` |

The Users fixture has 42 accounts, including one locked account and two services. Its StarRocks screenshots keep the lock action disabled. Three lock-route tests passed, including rejection before a PostgreSQL call on StarRocks and the revision and protected-user checks on the PostgreSQL path. The migration 0092 test passed on PostgreSQL 17. It checks administrator display-name access and confirms that account profiles remain private. Its first attempt expected a permission error for updating an invisible row, which returned a revision conflict. The repeat verifies a refused insert instead.


Frame 40c measures 2.09% light and 2.18% dark. Shots are `.lakespace-audit/shots/11-access/40c-light.png` and `.lakespace-audit/shots/11-access/40c-dark.png`.

Frame 42a keeps **Copy privileges from a role** disabled in its frame position on StarRocks. Ranger cannot check the source revision and publish destination grants in the same transaction. This accepted deviation ends when the PostgreSQL policy store serves grants, filters and masks after W5. The backend refuses direct copy requests before any writes. All 69 focused Ranger tests passed, including refusal for SALES_EU with both a region filter and an email mask.

42a measures 4.31% light and 3.24% dark. The shots are `.lakespace-audit/shots/11-access/42a-light.png` and `.lakespace-audit/shots/11-access/42a-dark.png`.

| Frame | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 41b | 3.14% | 2.79% | `.lakespace-audit/shots/11-access/41b-light.png` | `.lakespace-audit/shots/11-access/41b-dark.png` |
| 41c | 2.22% | 2.23% | `.lakespace-audit/shots/11-access/41c-light.png` | `.lakespace-audit/shots/11-access/41c-dark.png` |

The grant dialog shows role descriptions and member counts. Its default-role switch applies after the selected grants succeed. The revoke dialog shows the date and administrator from the latest grant for the account and host. Migration 0094 adds the host to new membership audit events. A PG17 test passed for two host identities and an older event format with no host.

Frame 41a measures 4.36% light and 3.26% dark. Shots are `.lakespace-audit/shots/11-access/41a-light.png` and `.lakespace-audit/shots/11-access/41a-dark.png`. The enabled switch reads “Ask sara to choose a new one at next Console sign-in” on StarRocks. This accepted wording returns to “at next sign-in” once the PG user store enforces the requirement across client paths after W5. A successful reset replaces the account password and revokes existing application sessions. A login that started before the reset cannot create a usable session afterward. Running queries continue. The focused session tests include an old-format session, a notebook token and overlapping resets. The first combined PG and sign-in run passed the PG test and failed a StarRocks sign-in fixture that omitted the session store. The fixture now supplies a session epoch and the 25-test repeat passed.

| Frame | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 42 | 1.11% | 1.19% | `.lakespace-audit/shots/11-access/42-light.png` | `.lakespace-audit/shots/11-access/42-dark.png` |
| 45 | 2.03% | 2.14% | `.lakespace-audit/shots/11-access/45-light.png` | `.lakespace-audit/shots/11-access/45-dark.png` |

Frame 42 shows five roles at a time and scrolls through all 18. In frame 45, a successful query appears as **Succeeded** unless its audit event records an explicit mask decision for that query. The Masked filter uses that same evidence. The sample query by priya therefore reads **Succeeded**, an accepted data deviation until W5 supplies per-query receipts.

The Audit API and its CSV export hide SQL literal values. Query History preserves the caller’s own SQL with credential redaction. The focused backend run passed 90 tests, including a PostgreSQL 17 check that reads the same stored event through Audit and Query History and checks the returned SQL, access scope, result filters and people counts.

| Frame | Light | Dark | Light shot | Dark shot |
| --- | ---: | ---: | --- | --- |
| 45a | 2.46% | 2.59% | `.lakespace-audit/shots/11-access/45a-light.png` | `.lakespace-audit/shots/11-access/45a-dark.png` |
| 45b | 2.57% | 2.78% | `.lakespace-audit/shots/11-access/45b-light.png` | `.lakespace-audit/shots/11-access/45b-dark.png` |
| 45c | 2.80% | 2.93% | `.lakespace-audit/shots/11-access/45c-light.png` | `.lakespace-audit/shots/11-access/45c-dark.png` |

Frame 45a seeds a new event with its recorded client category and Ranger refusal reason. Migration 0098 adds both nullable fields. The drawer displays **Not recorded** for missing client or denial evidence. These older-event and missing-reason cases are accepted deviations. The Audit projection uses explicit decisions and engine codes. A denied operation alone cannot establish that Ranger applied a specific policy.

The migration 0098 verification passed 67 tests, including PostgreSQL 17 coverage for new events and events without the new fields. The full frontend coverage repeat completed with 2,324 passing tests and 106 failures across 74 files while both UI workers’ coverage runs overlapped. This run does not clear the frontend gate.

### Shared password policy recheck

The shared validator now covers creation, password updates, admin reset and self-service changes. These captures revisit the eight Users frames with the accepted Group 11 fixture. The Create user drawer also explains the shared password rule. Both reset fields use the same rule as the backend. The crop and luminance threshold follow the original Group 11 comparison.

| Frame | Status | Light | Dark |
| --- | --- | --- | --- |
| 40 | match | [1.74%](../../../../.lakespace-audit/shots/11-access/recheck-40-light.png) | [1.82%](../../../../.lakespace-audit/shots/11-access/recheck-40-dark.png) |
| 40a | match | [2.88%](../../../../.lakespace-audit/shots/11-access/recheck-40a-light.png) | [2.77%](../../../../.lakespace-audit/shots/11-access/recheck-40a-dark.png) |
| 40b | match | [2.02%](../../../../.lakespace-audit/shots/11-access/recheck-40b-light.png) | [2.10%](../../../../.lakespace-audit/shots/11-access/recheck-40b-dark.png) |
| 40c | match | [2.09%](../../../../.lakespace-audit/shots/11-access/recheck-40c-light.png) | [2.18%](../../../../.lakespace-audit/shots/11-access/recheck-40c-dark.png) |
| 41 | match | [2.20%](../../../../.lakespace-audit/shots/11-access/recheck-41-light.png) | [2.22%](../../../../.lakespace-audit/shots/11-access/recheck-41-dark.png) |
| 41a | match | [4.19%](../../../../.lakespace-audit/shots/11-access/recheck-41a-light.png) | [3.10%](../../../../.lakespace-audit/shots/11-access/recheck-41a-dark.png) |
| 41b | match | [3.03%](../../../../.lakespace-audit/shots/11-access/recheck-41b-light.png) | [2.67%](../../../../.lakespace-audit/shots/11-access/recheck-41b-dark.png) |
| 41c | match | [2.07%](../../../../.lakespace-audit/shots/11-access/recheck-41c-light.png) | [2.08%](../../../../.lakespace-audit/shots/11-access/recheck-41c-dark.png) |
