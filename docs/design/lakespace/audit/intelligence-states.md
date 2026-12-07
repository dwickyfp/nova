# LakeSpace audit: States · Intelligence

Summary: 36 frames. match 0 · fixed 0 · partial 22 · not built 14 · n/a 0.
Seven partial frames had their overlay geometry corrected (width or top offset) and re-measured; they stay `partial` because content differences remain.

Images are in `.lakespace-audit/shots/intelligence-states/`: `<frame>-built-{light,dark}.png` and `<frame>-compare-{light,dark}.png` (design | built). Frames without a built state have no image.

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| 10a Agents · New agent | Agents | `/agents` › New agent | partial | Was centred at y266, now y96 (design y96); width 520 = 520; title 13/500, desc 11 caption, footer buttons 26 high = design. Remaining: no "Answers as" choice cards (person asking / service role), no "Start from a template" footer action; textarea 68 vs 64 high. | `placement='top' top-24` in `agents/index.tsx` | `.lakespace-audit/shots/intelligence-states/10a-compare-light.png`, `10a-compare-dark.png` |
| 10b Agents · Templates | Agents | Templates dialog | not built | No Templates button or template gallery. | — | — |
| 10c Agents · Sort menu | Agents | `/agents` › Sort | partial | Menu width 192 → 200 (design 200); items 28, label 24, radius 10, padding 4 = design. Remaining: 2 sort options (Recently edited, Name A–Z) vs 5 (Most used, Most helpful, Fastest answers, Recently edited, Name A–Z); menu y169 vs 288 because the base page has no stat cards (base-screen difference). | `w-[200px]` | `10c-compare-light.png`, `10c-compare-dark.png` |
| 10d Agents · Row menu | Agents | `/agents` › row ⋯ | partial | Menu width 208 → 212 (design 212); items 28 = design. Remaining: 4 items vs 8 (no Test agent, Duplicate, Pause, Transfer ownership); position follows the trigger on a shorter base list. | `w-[212px]` | `10d-compare-light.png`, `10d-compare-dark.png` |
| 11a Agent · Data | Agent detail | `/agents/a1` › Configuration › Resources | partial | No Data tab. Agent tabs are Overview/Configuration/Access/Observability/Improve vs Instructions/Data/Tools/Evaluations/Usage. No access callout, semantic-view, table and documents tables. | — (base-screen structure, shared with intelligence-screens) | `11a-compare-light.png`, `11a-compare-dark.png` |
| 11b Agent · Tools | Agent detail | Configuration › Tools | partial | Tools are a Configuration sub-tab; no tool table with Effect, Ask first and On columns. | — | `11b-compare-light.png`, `11b-compare-dark.png` |
| 11c Agent · Evaluations | Agent detail | Improve tab | partial | Improve tab instead of Evaluations; no 4-stat row and test-question table in the frame's layout. | — | `11c-compare-light.png`, `11c-compare-dark.png` |
| 11d Agent · Usage | Agent detail | Observability tab | partial | Observability instead of Usage; no period segment, 5 stats, line chart or by-role bars. | — | `11d-compare-light.png`, `11d-compare-dark.png` |
| 11e Agent · Model list | Agent detail | Configuration › Instructions › Model | partial | Built is the shared Select: list 450 wide vs 320, no search row, no provider sections, no descriptions, no admin note; options 28 high vs 40 described items. | — (shared Select) | `11e-compare-light.png`, `11e-compare-dark.png` |
| 11f Agent · Test agent | Agent detail | Test agent drawer | not built | No Test agent button or 420 px test drawer. | — | — |
| 12a Skills · Import | Skills | Import dialog | not built | No Import button. | — | — |
| 12b Skills · New skill | Skills | `/agents/skills` › New skill | partial | Width 600 → 840 (design 840), top centred → 56 (design 56). Remaining: single column (Name, Description, SKILL.md) vs two columns (fields left, 480 px "Steps and rules" editor with Write/Preview right); footer Cancel/Save skill vs Cancel/Test with an agent/Publish plus "Draft saved"; no icon tile. | `placement="top" sm:max-w-[840px]` | `12b-compare-light.png`, `12b-compare-dark.png` |
| 13a Tools · Built-in | Tools | Built-in tab | not built | The Tools tab lists only MCP-provided tools (`source !== 'builtin'`); there is no built-in tools table. | — | `13a-built-light.png` |
| 13b Tools · Add MCP server | Tools | `/agents/tools` › Add MCP server (ACCOUNTADMIN) | partial | Width 480 → 560 (design 560), y225 → 64 (design 64). Remaining: no icon tile, description or 2-step indicator; transport is a Select vs segmented HTTP/Stdio; no OAuth/Token choice cards or test-result banner; footer "Add server" vs "Next". | `placement='top' top-16 sm:max-w-[560px]` | `13b-compare-light.png`, `13b-compare-dark.png` |
| 13c Tools · Tool permission | Tools | Ask-first popover | not built | No per-tool permission popover. | — | — |
| 14a Semantic Views · New view | Semantic Views | New view | not built | New view opens the full-page builder (`/semantic-views/builder`), not the 640 px 4-step dialog. | — | `14a-compare-light.png` |
| 15a Semantic View · Dimensions | Semantic view | `/semantic-views/sv1` › Dimensions | partial | Columns Expression/Type/Table vs Column/Type/Synonyms/Access; no filter chips, Add dimension or pagination footer; inspector always open (design has none on this tab); extra tabs Definition, Overview, Try and improve. | — (base screen) | `15a-compare-light.png`, `15a-compare-dark.png` |
| 15b Semantic View · Relationships | Semantic view | Relationships | partial | Table only; no 230 px join diagram, no Add relationship, columns differ. | — | `15b-compare-light.png`, `15b-compare-dark.png` |
| 15c Semantic View · YAML | Semantic view | Definition tab | partial | Tab is "Definition", not "YAML"; layout differs. | — | `15c-compare-light.png`, `15c-compare-dark.png` |
| 15d Semantic View · Versions | Semantic view | Versions | partial | Version list without change summaries, author avatars, Restore links or Compare action. | — | `15d-compare-light.png`, `15d-compare-dark.png` |
| 15e Semantic View · Metric preview | Semantic view | Inspector › Preview | partial | Inspector exists with Details/Preview/Lineage; preview is a "Show results" action, not the by-region bar list with SQL card. | — | `15e-compare-light.png`, `15e-compare-dark.png` |
| 15f Semantic View · Metric lineage | Semantic view | Inspector › Lineage | partial | Lineage tab exists; content differs from the frame. | — | `15f-compare-light.png`, `15f-compare-dark.png` |
| 16a Business Ontology · New concept | Ontology | New concept | partial | Dialog 640 vs 540, y56 vs 72, height 756; title "Propose a concept" vs "New concept"; general proposal form (Kind, Label, Grain, Classification…) vs Name/Domain/Definition/Stands for/Relations/Synonyms; footer "Send for review" vs "Propose concept". Left unchanged: the form serves every concept kind. | — | `16a-compare-light.png`, `16a-compare-dark.png` |
| 16b Business Ontology · Releases | Ontology | Releases | not built | Releases is a tab, not a 460 px drawer with draft and published list. | — | `16b-compare-light.png` |
| 16c Business Ontology · Relations | Ontology | Graph inspector › Relations | not built | No concept graph or inspector; related concepts appear only in the Concepts tab detail. | — | — |
| 16d Business Ontology · Data | Ontology | Graph inspector › Data | not built | Same: no graph inspector. | — | — |
| 16e Business Ontology · Focus on a concept | Ontology | Focused concept | not built | No graph focus state. | — | — |
| 16f Business Ontology · Hover on a relation | Ontology | Relation hover card | not built | No graph, no relation card. | — | — |
| 17a AI Search · Index picker | AI Search | Index picker | not built | Indexes are list rows; no search bar with an index picker popover. | — | `17a-compare-light.png` |
| 17b AI Search · New index | AI Search | `/ai-search` › New index | partial | Title "Create a search index" → "New search index"; width 560 → 580, y56 → 72 (design 580, 72). Remaining: source table/column fields vs "Files in a stage / A table column" choice cards, file types, refresh, embedding model, info callout and footer estimate. | `CreatePanel` `className` prop; docs and test updated for the title | `17b-compare-light.png`, `17b-compare-dark.png` |
| 18a Entities · New entity | Entities | `/entities` › New entity | partial | Width 560 → 500, y56 → 110 (design 500, 110). Remaining: form fields differ from the frame (not compared field by field). | `CreatePanel` className | `18a-compare-light.png`, `18a-compare-dark.png` |
| 19a Feature Store · Features | Feature Store | Features tab | not built | Page has no tabs or feature table (feature views and groups as rows). | — | `19a-compare-light.png` |
| 19b Feature Store · Materialization | Feature Store | Materialization tab | not built | No Materialization tab. | — | — |
| 19c Feature Store · New feature view | Feature Store | New feature view | partial | Width 560 → 680 (design 680); y56 = 56. Remaining: form fields differ; button "Create Feature View" casing vs frame. | `CreatePanel` className | `19c-compare-light.png`, `19c-compare-dark.png` |
| 20a ML Models · Train model | ML Models | `/ml-models` › Train model | partial | Was centred at y212, now y56 (design 56); width 640 = 640. Remaining: the frame shows step 2 (Model: target cards, algorithm, validation split); built opens at step 1, so the layout was only compared on step 1. | `placement='top'`, max height 100dvh−72 | `20a-compare-light.png`, `20a-compare-dark.png` |
| 20b ML Models · Model versions | ML Models | row ⋯ › View versions | partial | Drawer 520 at x912 y8 = design; tabs Versions/Metrics/Serving/Lineage = design. Remaining: no external-link icon in the header, no Compare button, no Recall column (mock data has none), no Top features block. | — | `20b-compare-light.png`, `20b-compare-dark.png` |

## Shared component findings

- `frontend/src/components/ui/dialog.tsx`: `DialogContent` is centred vertically by default. Every dialog frame in this section sets its own top offset (56–110 px). Features now pass `placement='top'`, but a default that matches the frames would remove per-feature offsets.
- `frontend/src/components/ui/textarea.tsx`: a two-line textarea renders 68 px high; the frame draws 64 px (10a).
- `frontend/src/components/ui/select.tsx`: the model picker (11e) uses Select, whose list matches the trigger width (450 px) with 28 px options. The frame needs a 320 px searchable picker with provider sections and 40 px described items.
- Matching, measured: dialog radius 14, header top 16, side 20, body gap 14, footer 52 with a top border, footer buttons 26, title 13/500, description 11; menu radius 10, padding 4, item 28, label 24.

## Commands and results

- Harness `frontend/.shot-intelligence-states.mjs` (copy of the intelligence harness, extended with job lists, per-job mocks and measurements; deleted at the end).
- First run: the 10c measurement failed (Playwright selector in `querySelector`). 11e, 13b, 20a and 20b failed on triggers (the Add MCP server button needs ACCOUNTADMIN; header buttons are outside `main`). All were rerun with corrected selectors.
- 15b–19c screenshots in one run showed a Vite parse error from another agent's `native-dataviz/dashboard/insert-menu.tsx`. After it was fixed, those frames were rerun.
- Several reruns hit `page.goto` 30 s timeouts on a loaded machine. They passed after a retry with load plus networkidle waits.
- `pnpm exec eslint` on the 6 changed files: pass.
- `pnpm exec tsc -b --noEmit`: pass.
- `pnpm exec vitest run --maxWorkers=2 src/features/intelligence/intelligence-page.test.tsx src/features/agents/tools-registry-page.test.tsx src/features/ml-models`: 4 files, 33 tests pass.
- `pnpm exec vitest run --maxWorkers=2 src/features/agents/api.test.ts src/features/agents/semantic-builder-page.test.tsx src/features/docs`: 4 files, 23 tests pass.
