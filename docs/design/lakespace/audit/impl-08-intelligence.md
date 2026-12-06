# Group 08 Intelligence: implementation report

Harness: `.lakespace-audit/shots/08-intelligence/` (`harness.mjs`, `shoot.sh`, `diff.py`, `zoom2.py`). Shots at 1440×900 in light and dark. Each frame has `<id>-<theme>.png`, `-heat.png` (threshold 24) and `-comp.png` (design | built). Harness data is the frame's data. The "before" figures come from the audit shots in `shots/intelligence-screens/` and `shots/intelligence-states/`.

What is red everywhere and is not ours: the shell's nav item weights and the user block. The user block reads "Dwicky F. ACCOUNTADMIN" in the frame and "dwicky ANALYST" in the harness, where the active role is ANALYST. This is the same shell residue the earlier rounds recorded.

Coordinator decisions (5 December 2026):
- Agent tabs: the frame 11 tab set and the O1–O5 tab set conflict. Option B was chosen. The product tabs (Overview, Configuration, Access, Observability, Improve) stay. Inside Configuration, a second tab row (Instructions, Data 3, Tools 5, Evaluations, Usage) carries frames 11 and 11a–11f.
- Transfer ownership (10d): built in 0076. Only the owner or a security admin can transfer. The recipient's roles must already reach every source and tool, otherwise the refusal names what is missing. The transfer is audited. The recipient is told through the S1 feed.
- 02n/02o: #526 (startup without StarRocks) is in main. After group 08, the coordinator will merge main into the UI branch, and then I reshoot 02n/02o live. Not done in this round.

## Accepted deviations from the frames

Frames 11b and 13a show registered tool names, effects and consent policies. The write tool in the email row is `knowledge_propose`. The administrator allows it globally in 13a, and Revenue Analyst leaves it off in 11b. The Enabled filter shows the five selected tools. All includes the off rows. The owner accepted tool-name and count differences.

Frame 10a keeps **A service role** disabled and explains that answers use the caller’s active role. The post-W5 follow-up is to design service-role execution and security approval together with the gateway’s typed `work_ref` delegation.

Frame 12a keeps **From Git** disabled and explains that it requires a Git connection. **Upload** and **From a stage** remain available. The follow-up is a Git `CONNECTION` type with an owned credential.

## Frames

| Frame | Diff light before → after | Dark after | Deviations | Status | PNG |
|---|---|---|---|---|---|
| 10 Agents | 3.84 → 2.05 | 4.04 → 2.28 | Four figure cards with real usage (0076 `agent_usage_figures`). Rows are ordered by your own questions ("Most used"), which is how the frame orders them. Dark trend chips and tiles use the tokens (the Home 01 precedent). | match | `08-intelligence/10-light-comp.png`, `10-dark-comp.png` |
| 10a New agent | 9.96 → 1.94 | 4.42 → 2.07 | "A service role" is drawn but disabled with a reason: Nova has no service-role agent execution. The ring on the New agent button behind the dim is not drawn, because focus moves into the dialog. | match | `10a-light-comp.png`, `10a-dark-comp.png` |
| 10b Templates | not built → 1.75 | not built → 1.95 | None. Using a template fills New agent. | match | `10b-light-comp.png`, `10b-dark-comp.png` |
| 10c Sort menu | 4.03 → 2.25 | 4.21 → 2.50 | None. | match | `10c-light-comp.png`, `10c-dark-comp.png` |
| 10d Row menu | 4.04 → 2.34 | 4.19 → 2.56 | Pause/Resume and Transfer ownership are real (0076); the transfer refuses when the recipient's roles do not reach a source. | match | `10d-light-comp.png`, `10d-dark-comp.png` |
| 11 Agent · Instructions | 4.98 → 2.48 | 4.99 → 2.37 | Diffs are measured without the 32 px product-tab row (`SHIFT=120:32`). The coordinator chose Option B: the product tabs stay, and Configuration has the frame's second tab row. A Details card (name, depth, description, orchestration) sits below Model, because those fields have no other place. Save changes is always enabled; with nothing changed it says so. Buttons are 1–3 px narrower (Geist metrics). | match | `11-light-comp.png`, `11-dark-comp.png` |
| 11a Agent · Data | not measured → 1.95 | not measured → 1.84 | Tables are new: an agent is bound to `database.table` and chosen columns, and the `table_query` tool runs one SELECT checked by `validate_bound_select` (bound tables and columns only, `*` only when every column is bound, through CTEs, subqueries and joins, no writes, table functions or system tables) under the asker's role. "ANALYST can read" and "Masked for ANALYST" come from the access-control layer for the viewer's active role (`GET /agents/{id}/data-access`). Search indexes moved here as Documents. | match | `11a-light-comp.png`, `11a-dark-comp.png` |
| 11b Agent · Tools | not measured → 2.40 | not measured → 2.32 | One table for built-in, MCP and custom tools. "Ask first" and "Not allowed" read the admin tool policy (0078); a tool whose server marks it destructive is Irreversible and cannot be turned on. Product tool names are used (`semantic_query`, not the frame's `run_query`); the frame has no built-in `send_email`. "Enabled" shows only tools that are on, so the two switched-off rows the frame draws under Enabled appear under All. Skills moved to Instructions (below the fold of 11). | match | `11b-light-comp.png`, `11b-dark-comp.png` |
| 11c Agent · Evaluations | not measured → 3.26 | not measured → 3.15 | Five questions a page (the frame shows five rows; its footer says 50). Pass rate, last run, comparison with the previous version and average time come from the stored quality runs. | match | `11c-light-comp.png`, `11c-dark-comp.png` |
| 11d Agent · Usage | not measured → 3.11 | not measured → 2.95 | "Refused" reads "Not answered": runs record failure, not refusal. "Most asked" groups the same wording, not meaning, and its caption says so. Cost needs model prices, which an admin sets (0078). | match | `11d-light-comp.png`, `11d-dark-comp.png` |
| 11e Agent · Model list | not measured → 3.04 | not measured → 2.91 | Descriptions come from the new admin-set model description (0078). "Use provider default" sits in the footnote row while a model is chosen. | match | `11e-light-comp.png`, `11e-dark-comp.png` |
| 11f Agent · Test agent | not built → 3.71 | not built → 3.56 | Test as switches the session role the normal way (reload), keeping unsaved instructions. The frame shows "Writing the answer" beside a finished answer; the build shows that row only while writing. The harness opens without an edit, so the eyebrow reads "Saved instructions". | match | `11f-light-comp.png`, `11f-dark-comp.png` |
| 12 Skills | 2.39 → 1.24 | 2.39 → 1.29 | The frame draws 5 rows but counts All 9 / Shared 6 / Mine 3; the harness has the 5 drawn rows, so the counts read 5 / 3 / 3. Used by, steps or rules, uses and Shared/Private/Draft come from the API. | match | `12-light-comp.png`, `12-dark-comp.png` |
| 12a Import | not built → 1.41 | not built → 1.48 | The hint reads "Sharing adds no access: agents still read data as the person asking." The frame's "An agent loads a skill only if its owner can read it" is wrong under the coordinator's rule (a shared skill runs under the asker's role). From Git shows that Git import is not available yet: Nova has no Git connection, so it is not drawn as working. | match | `12a-light-comp.png`, `12a-dark-comp.png` |
| 12b New skill | 7.38 → 2.10 | 3.34 → 1.85 | Share with is real role sharing (migration 0077, coordinator decision A). The focused editor shows the shared 3 px focus ring where the frame draws a 1.5 px accent stroke. | match | `12b-light-comp.png`, `12b-dark-comp.png` |
| 13 Tools · MCP servers | not measured → 1.69 | not measured → 1.73 | Health, tool count, calls and errors over 7 days come from the stored runs (0078). The frame's "Tools on github 14" sits above 4 drawn rows; the harness has the 4 rows. The frame's top-bar chip reads ANALYST while its user block reads ACCOUNTADMIN; the harness signs in as ACCOUNTADMIN, because only an admin may manage servers. Each server can use a shared token or per-person OAuth (migration 0080, coordinator decision). | match | `13-light-comp.png`, `13-dark-comp.png` |
| 13a Tools · Built-in | not measured → 1.99 | not measured → 2.03 | "Agents using" counts agents from the stored configuration. Turning a tool off removes it from every agent (0078 policy). | match | `13a-light-comp.png`, `13a-dark-comp.png` |
| 13b Add MCP server | not built → 2.67 | not built → 3.03 | Before the first test, a dashed "Test connection" row stands where the result goes. Testing really creates the server, probes OAuth discovery, signs in and discovers tools; Cancel removes a half-added server. OAuth 2.1 with PKCE S256, state/nonce/iss checks, RFC 7591 registration or an admin-entered client, per-person tokens encrypted in PG, refreshed, and removed on sign-out and when the user is dropped. Tests prove no token appears in responses, logs, errors or journals (local mock OAuth server). | match | `13b-light-comp.png`, `13b-dark-comp.png` |
| 13c Ask first popover | not built → 2.20 | not built → 2.24 | The role tags have a remove ×, so approvers can be removed. The description comes from the tool ("Open a new issue"), not the frame's wording. A tool the server marks destructive is Irreversible: it stays off unless a policy allows it, and then always asks; its mode cannot change. | match | `13c-light-comp.png`, `13c-dark-comp.png` |
| 17 AI Search | not measured → 1.48 | not measured → 1.51 | The query bar, result cards and index table are built. Chunks, Refreshed and Indexing come from the index list, which now returns the served version's row count, finish time and whether a build is running. A result's title is its first text column, the snippet the other text columns, and the mono line the record key (the query now returns each text column). The frame says "8 results" above 3 drawn cards; the harness returns the 3 drawn, so it reads "3 results". The search mode select is gone: an index with an embedding model searches text and meaning, otherwise text only. Rebuild, version activation and Delete moved to a row ⋯ menu that appears on hover, which the frame does not draw. Ask Astro is not drawn on this page (the top bar has it). | match | `17-light-comp.png`, `17-dark-comp.png` |
| O1 Observability · Conversations | not measured → 2.58 | not measured → 2.63 | Migration 0081 (coordinator decision B): people read their own conversations with an agent; only a security admin (ACCOUNTADMIN, SECURITYADMIN, security_admin) reads other people's, read only, through SECURITY DEFINER functions. Each open of another person's conversation writes AGENT_CONVERSATION_VIEW to the audit log before any content is returned. The harness viewer is SECURITYADMIN, so the frame's people are valid. The frame says "48 conversations from 9 people" over 7 drawn rows with Rina (3) first; the harness has the 7 drawn rows, so it reads "7 conversations from 3 people" and "Page 1 of 1". The header tile is the agent's own icon (message-square), where the O frames draw brain-circuit. Note: the existing 0024 monitor policy already lets administrators, user_admin included, see thread rows for monitoring metadata; Observability uses only the audited 0081 functions. | match | `O1-light-comp.png`, `O1-dark-comp.png` |
| O2 Trace · planning step | 8.65 → 8.14 | not measured → 16.03 | Trace panes: 8.97 / 8.89 (r8). Conversation pane (230,200–688,892): 12.74 / 14.56 → 13.66 / 15.18. Round 9: the conversation pane now renders the same parts as the LakeStudio chat: `RunTrace` ("Thought for N s", tool cards, a finished run folded into one group), `AnswerSources` and `AnswerFooter` (copy, like, dislike, time · steps · tokens; like and dislike are off for an auditor). The old `ProcessRail` summary chip and `ToolChips` list are gone from the pane. The picked trace step outlines only the part of the answer it belongs to: the thought for a model call, the tool card for a tool call, the refused card for a guard. The query cards read the statement the trace recorded (`trace_detail.generated_sql`). The pane still differs in data the trace does not hold, not in layout: (1) the frame's image attachment shows a thumbnail and the CSV says "read as a table · 38 rows"; trace turns return name, size and type only, never content, so the chips are 44 px lower and every row below is shifted, which is most of the pixel figure; (2) the harness turn ran load_skill, read_attachments, query_semantic_view and data_to_chart, so the group reads "Loaded margin-analysis, ran 1 query, drew 1 chart, read 1 file" (LakeStudio's summary rule, `studio_chat.mjs` line 490) where `agent_obs.mjs` draws "Ran 3 tools" with one row per file; the backend reads both files in one call; (3) the frame's inline chart card has no chart block in the stored turn; (4) "Trusted · From a Semantic View" needs verifier evidence, which the trace does not return, so the row reads "From a query on your data · sales_analytics.city_margin". | match (rounds 10–11 seeded the frame turn: files with row counts, the three frame tools, a chart block, verifier evidence; the image tile stays a file-type tile, owner decision); round 12 3.98 / 4.38 | `O2-light-comp.png`, `O2-dark-comp.png`, `r11-final-O2-light.png` |
| O3 Trace · failed step | not measured → 7.96 | not measured → 15.82 | Trace panes: 8.8 / 8.7 (r8). Conversation pane: 14.07 / 15.81 → 13.16 / 14.62. As O2. "Step 5 · SQL execution" outlines the failed Query data card, whose error stays inside it, then the retried card. Data differences: the frame folds the files into "Read 2 files" (one call here, so one Read file card); the error lines are the harness's recorded error and detail; the same attachment shift as O2. | match, as O2; round 12 4.37 / 4.76 | `O3-light-comp.png`, `O3-dark-comp.png` |
| O3b Trace · guard refusal | not measured → 5.65 | not measured → 14.32 | Trace panes: 3.6 / 3.56 (r8). Conversation pane: 12.77 / 12.68 → 12.7 / 12.7. New: a call the guard refused is a card in the run, "Send email · Blocked by policy" in the warning tone with the guard's message, and "Step 4 · Guard · pii_export" outlines it. Data differences: the harness removes the query call for O3b, so there is no Query data card; the stored turn has no memory note or follow-up suggestion ("Memory updated", "Send without phone numbers"); the card's target "finance team, 1,284 rows" exists only in the planned call's arguments; the card icon is the guard shield, where the frame draws mail. | match: round 10 seeded the query call, memory note and follow-up; round 12 4.39 / 4.39 | `O3b-light-comp.png`, `O3b-dark-comp.png` |
| O4 Trace · search | not measured → 2.66 | not measured → 2.70 | The search field (1 of N, previous and next), matched turns first, matched rows lit and the rest dimmed, the conversation collapsed to turn numbers. Search covers what a row shows (label, detail and narration). The frame lights 3 rows in turn 2; the build lights 2, because the tool call row shows "Read as ANALYST" where the frame draws "view: sales_analytics · read as ANALYST" (O2 draws the same row without the view). Context management shows the recorded prompt budget; Ontology and Memory are not recorded per step. | match | `O4-light-comp.png`, `O4-dark-comp.png` |
| O5 Conversation · full view | not measured → 4.22 | not measured → 4.87 | Harness fix: a step that starts with `button[` matched none of the harness prefixes (`css=`, `role=`, `text=`, `.`, `#`, `[`), so the harness looked for that literal text and timed out. The step is now `[aria-label="Open the full conversation"] >> visible=true`. The chat uses the same parts as O2. Left: the frame opens scrolled to turn 2 with its group open; the harness viewer is SECURITYADMIN, so the menu chip reads SECURITYADMIN where the frame says ANALYST; the header tile is the agent's own icon. | match | `r9-O5-light.png`, `r9-O5-dark.png`, `r9-O5-pair.png` |

## Round 12 · 6 December 2026: full reshoot on current source, P11 and P11b

Every frame was shot again on the current working tree with the recorded actions, now in `.lakespace-audit/shots/08-intelligence/reshoot-all.sh` (one line per frame; 11 to 11f measured with `SHIFT=120:32:229:1051` as before). The shots are the `<id>-{light,dark}.png`, `-comp.png` and `-heat.png` files in the same folder; the round 11 images are kept in `r11-backup/`. Threshold 24/255 in any channel, full 1440×900 viewport.

| Frame | Recorded | Round 12 light / dark | What changed |
| --- | --- | --- | --- |
| 10 | 2.05 / 2.28 | 2.07 / 2.30 | — |
| 10a | 1.94 / 2.07 | 1.99 / 2.13 | — |
| 10b | 1.75 / 1.95 | 1.76 / 1.97 | — |
| 10c | 2.25 / 2.50 | 2.27 / 2.53 | — |
| 10d | 2.34 / 2.56 | 2.36 / 2.59 | — |
| 11 | 2.48 / 2.37 | 2.51 / 2.40 | — |
| 11a | 1.95 / 1.84 | 2.42 / 2.30 → 2.01 / 1.90 | The shared table cell went from 34 to 33 px after 11a was measured, so the rows drifted 1 px each. Frame 11a draws a 30 px header and 35 px rows (34 + 1 px border), the last one too. The three Data tables now set `[&_th]:h-[29px] [&_td]:h-[34px]` and 35 px on the last row (`configuration-data.tsx`), as 04a did. |
| 11b | 2.40 / 2.32 | 2.74 / 2.62 | Pixel-identical to the round 11 shot; the recorded figure was taken before later shell changes (ANALYST sidebar, S4). No layout difference. |
| 11c | 3.26 / 3.15 | 3.02 / 2.91 | — |
| 11d | 3.11 / 2.95 | 2.85 / 2.74 | — |
| 11e | 3.04 / 2.91 | 3.02 / 2.90 | — |
| 11f | 3.71 / 3.56 | 3.70 / 3.55 | — |
| 12 | 1.24 / 1.29 | 1.26 / 1.32 | — |
| 12a | 1.41 / 1.48 | 1.54 / 1.61 | Shell residue only (sidebar for ANALYST). |
| 12b | 2.10 / 1.85 | 2.12 / 1.87 | — |
| 13 | 1.69 / 1.73 | 1.67 / 1.72 | — |
| 13a | 1.99 / 2.03 | 2.44 / 2.48 | Pixel-identical to the round 11 shot; as 11b. |
| 13b | 2.67 / 3.03 | 1.84 / 1.85 | The hover step `css=h2` no longer finds the dialog title; it is now `[role=dialog] [data-slot=dialog-title]`. Connected · 11 tools found, as the frame. |
| 13c | 2.20 / 2.24 | 2.18 / 2.23 | — |
| 17 | 1.48 / 1.51 | 1.85 / 1.89 | Pixel-identical to the round 11 shot; as 11b. |
| O1 | 2.58 / 2.63 | 2.59 / 2.65 | — |
| O2 | 3.66 / 3.74 (tile masked) | 3.98 / 4.38 | Pixel-identical to `r11-final-O2-light.png`. Round 11 left the 140 × 88 image tile out of the count ([impl-07](impl-07-astro.md)); this table counts it. |
| O3 | 4.09 / 4.16 (tile masked) | 4.37 / 4.76 | As O2. |
| O3b | 7.22 / 7.56 (pane) | 4.39 / 4.39 | Full viewport; the turn now carries the query call, memory note and follow-up (round 10). |
| O4 | 2.66 / 2.70 | 2.63 / 2.68 | — |
| O5 | 4.22 / 4.87 | 3.94 / 4.38 | Conversation pane uses the LakeStudio chat parts (round 9). |

What is left in every frame is text antialiasing, the shell residue described at the top, and the harness data recorded per frame above. No frame has a layout difference over 1 px left.

### P11 and P11b (assigned to Group 08 by the coordinator)

Below 640 px an open trace is a pushed page over the shell, with no tab bar (mob_space `mMonitor`, `noTabs`). It has a 52 px app bar (conversation title; who asked, their role and tokens; Back and search), a 44 px Chat / Steps / Detail control, a 52 px turn picker (radius 10; "Turn 2 of 4 · question", then steps, time and files) and 52 px step rows (padding 0 8, gap 12, 20 px icon, Body/Medium over a caption). Each row ends with its time over a 52 × 4 bar scaled to the longest step; the selected row is tinted with radius 10. A tapped step opens Detail, which has its own app bar ("LLM planning", "Turn 2 · step 3 of 11 · 1.8 s", Back, Copy) and 44 px sections: Input with the question and file cards, System instructions in mono with the redaction pill, Model call, Output, Usage and Raw events. The desktop trace is unchanged: `CompactTrace` and a `CompactContext` read by `Panel`, `Box`, `MonoLines` and `AttachmentItem` in `thread-trace-view.tsx`. The Group 12 worker captures and records both frames in PAGES.md.

Probes: `P11-light.png`, `P11-dark.png`, `P11b-light.png`, `P11b-dark.png`, `P11-probe-comp.png`, `P11b-probe-comp.png`, `P11-dark-probe.png` (frame | Steps | Chat).

Differences left:
- Harness data: the turn has a Chart generation step, 5 rows and 3 output lines where the frame has 9 rows and 4 lines. The file meta reads "38 rows read" because the trace records only the table's row count, not "38 of 38".
- P11b draws no Recorded narration section, so the phone leaves narration to the Chat segment.
- Design disagreement: the phone frames draw list-checks, wand-sparkles and message-square for Preparation, Skill loading and LLM response generation, while the desktop frames (agent_obs O2) draw box, book-open and sparkles. Each layout follows its own frame (`PHONE_STEP_ICONS`).
- The dark P11 and P11b frames leave out the back chevron; the build keeps it, because the light frames draw it and the page needs a way back.

Tests: `thread-trace-view.test.tsx` adds "is a pushed Chat, Steps and Detail page on a phone (P11, P11b)" (390 px: full width, 44 px control, 52 px rows, Detail and back, turn picker, Chat). The 320 px legacy-score case now goes through Steps → Detail. 6/6 pass. Docs: `ai-ml/05-agents.md` describes the phone views.

## Shared table row height

SPEC "Table cell · 160×34" includes the 1 px row border, but the shared `TableCell` drew 34 px plus the border, so rows measured 35. `components/ui/table.tsx` now draws 33 px cells. Frames that already matched and have tables were reshot with the old 34 px cell (before) and the new 33 px cell (after), with the same harness and data (`shots/02-03-home-explorer/`):

| Frame | 34 px light / dark | 33 px light / dark | Result |
|---|---|---|---|
| 04 Table insights | 3.62 / 2.94 | 2.92 / 2.94 | better (light) |
| 04a Columns | 2.28 / 2.32 | 2.95 / 2.99 → 2.28 / 2.32 | worse at first: frame 04a draws 35 px rows. The Columns table now sets `[&_td]:h-[34px]` on its own table, which brings it back. |
| 04n Routine load | 1.67 / 1.75 | 1.67 / 1.75 | same |
| 04o Task | 1.74 / 1.77 | 1.74 / 1.77 | same (earlier report 1.76 / 1.97) |
| 04p Function | 1.86 / 1.91 | 1.86 / 1.91 | same |
| 04q Semantic view | 1.75 / 1.78 | 1.75 / 1.78 | same |
| 06 Stage files | 2.15 / 2.18 | 2.15 / 2.18 | same (earlier report 2.16 / 2.19) |
| 07 Functions group | 2.79 / 3.03 | 2.79 / 2.81 | better (dark) |
| 05 SQL result grid | — | — | not affected: the workspaces result grid does not use the shared table component |

04o and 06 are shot with click positions in the tree (`at:330,366` for Tasks, `at:330,341` for Stages), and 06 opens `crm/orders_2026_11.csv` as the frame does. The shell now has its own Tasks nav item, so a text click on "Tasks" opens the Tasks page instead of the tree node.

## Open items

- O2, O3, O3b, O5: closed in rounds 10–12 (see Round 12). The conversation is drawn by LakeStudio's chat components; a later change there is picked up by reshooting with `reshoot-all.sh`.

- TODO (R11, after main is merged into the UI branch): move `validate_bound_select` from `sql_frontend` to the gateway's AnalyzeStatements over Flight (#524). The interface stays the same.
- #526: merged through the coordinator after 08; 02n/02o are reshot live afterwards.
