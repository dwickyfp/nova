# Group 07 · Astro panel

## Round 11 measurements · 6 December 2026

The approved image attachment tile contains a file-type icon and the filename. The capture asserts a 140 × 88 CSS-pixel box at (522.5, 327) and checks for image, canvas, video and SVG image content. Only the rasterized tile at x = 523–662 and y = 327–414 is excluded from the conversation-pane numerator and denominator. The threshold remains 24/255 in any RGB channel.

| Frame | Conversation pane, light | Conversation pane, dark | Full viewport, light | Full viewport, dark |
| --- | ---: | ---: | ---: | ---: |
| O2 | [4.88%](../../../../.lakespace-audit/shots/07-astro/r11-O2-light-panel.png) | [4.95%](../../../../.lakespace-audit/shots/07-astro/r11-O2-dark-panel.png) | [3.66%](../../../../.lakespace-audit/shots/08-intelligence/r11-final-O2-light.png) | [3.74%](../../../../.lakespace-audit/shots/08-intelligence/r11-final-O2-dark.png) |
| O3 | [5.27%](../../../../.lakespace-audit/shots/07-astro/r11-O3-light-panel.png) | [5.22%](../../../../.lakespace-audit/shots/07-astro/r11-O3-dark-panel.png) | [4.09%](../../../../.lakespace-audit/shots/08-intelligence/r11-final-O3-light.png) | [4.16%](../../../../.lakespace-audit/shots/08-intelligence/r11-final-O3-dark.png) |

O2’s reference turn labels sum to 37 traces and 18.9 seconds. Its thread header reads 36 and 18.4 seconds. The owner accepted computing the header from the recorded turns. The header remains inside the comparison.

The owner accepted Dwicky’s true SECURITYADMIN role in the shell. Rina’s recorded role remains ANALYST in the trace. Neither role label is masked. Migration 0081 governs this cross-user read. [Observability access decision](impl-08-intelligence.md)

| Heat map | Text regions | Icon regions | Other pixels | Location of remaining edges |
| --- | ---: | ---: | ---: | --- |
| [O2 light](../../../../.lakespace-audit/shots/07-astro/r11-O2-light-regions.png) | 4.21 | 0.58 | 0.09 | Rounded corners of the selected thought and attachment. |
| [O2 dark](../../../../.lakespace-audit/shots/07-astro/r11-O2-dark-regions.png) | 4.16 | 0.56 | 0.23 | Selected thought corners and the top edge of the answer card at y = 824. |
| [O3 light](../../../../.lakespace-audit/shots/07-astro/r11-O3-light-regions.png) | 4.00 | 0.55 | 0.72 | Failed query card strokes at y = 714–715 and 802–803. |
| [O3 dark](../../../../.lakespace-audit/shots/07-astro/r11-O3-dark-regions.png) | 3.95 | 0.54 | 0.72 | The same failed query card strokes. |

Values are percentage points of the unmasked pane. The O3 reference distributes its one-pixel red stroke over two pixel rows at half opacity. Chromium snaps the stroke to one row. The attachment, question, agent heading, attachment reads and selected step have measured positions. The region classifier uses FigCraft text and icon bounding boxes and does not establish that every pixel inside a box differs only through antialiasing. Full-viewport content parity remains under review.

**Status: O2 and O3 match.** With the tile masked, the remaining pixels are text antialiasing and font metrics, one-pixel corner rounding and the O3 stroke that Chromium snaps to one row. None is a layout, content or colour difference. The file-type tile is the accepted privacy deviation, and SECURITYADMIN in the shell is an accepted visible difference.

## Round 10 · 6 December 2026

The comparison places the design on the left and the browser on the right. Each percentage counts changed pixels in the measured area. The capture uses the real components with recorded fixture data.

| Frame | Light | Dark | Status | Visible result |
| --- | ---: | ---: | --- | --- |
| A3b | [2.47%](../../../../.lakespace-audit/shots/07-astro/r10-A3b-light-panel.png) | [2.59%](../../../../.lakespace-audit/shots/07-astro/r10-A3b-dark-panel.png) | match | Failed, retried and denied cards stay together at the top of the panel. |
| A4 | [4.49%](../../../../.lakespace-audit/shots/07-astro/r10-A4-light-panel.png) | [4.55%](../../../../.lakespace-audit/shots/07-astro/r10-A4-dark-panel.png) | match | The code card, line gutter, statement control, result grid and source follow the frame. |
| A7 | [5.01%](../../../../.lakespace-audit/shots/07-astro/r10-A7-light-panel.png) | [4.93%](../../../../.lakespace-audit/shots/07-astro/r10-A7-dark-panel.png) | match | The selection is lines 4–12. Both attached files, the 62% upload, multiline draft and open mention menu are visible. |
| P8 | [3.05%](../../../../.lakespace-audit/shots/07-astro/r10-P8-light-comp.png) | [3.11%](../../../../.lakespace-audit/shots/07-astro/r10-P8-dark-comp.png) | match | The selected-query chip, running query and Stop action are visible. |
| P8b | [3.21%](../../../../.lakespace-audit/shots/07-astro/r10-P8b-light-comp.png) | [3.24%](../../../../.lakespace-audit/shots/07-astro/r10-P8b-dark-comp.png) | match | The completed turn shows four bars and four answer actions. The capture fails if either count differs. |
| P9 | [4.76%](../../../../.lakespace-audit/shots/07-astro/r10-P9-light-comp.png) | [4.79%](../../../../.lakespace-audit/shots/07-astro/r10-P9-dark-comp.png) | match | The approval sheet shows the question, SQL preview and all three decisions. |
| O2 | [7.67%](../../../../.lakespace-audit/shots/07-astro/r10-O2-light-panel.png) | [10.16%](../../../../.lakespace-audit/shots/07-astro/r10-O2-dark-panel.png) | blocked | The stored turn supplies two read frames, SQL, the KPI card, chart and verifier evidence. The image bytes required for the promotion thumbnail are outside the trace contract. |
| O3 | [10.20%](../../../../.lakespace-audit/shots/07-astro/r10-O3-light-panel.png) | [13.85%](../../../../.lakespace-audit/shots/07-astro/r10-O3-dark-panel.png) | blocked | The pane shows two file reads, the failed query, its error and retry explanation, and the successful query. The same thumbnail restriction applies. |
| O3b | [7.22%](../../../../.lakespace-audit/shots/07-astro/r10-O3b-light-panel.png) | [7.56%](../../../../.lakespace-audit/shots/07-astro/r10-O3b-dark-panel.png) | match | The selected guard follows the customer query. The refusal names the destination and row count. The prior memory receipt and the recorded follow-up are visible. |

The desktop crop covers the Astro panel at (1079, 53)–(1432, 892). Its threshold is a grayscale difference above 24/255. The phone comparison measures the 388 × 764 app area inside the 390 × 844 device frame. Its status bar, home indicator and one-pixel outline come from the design and are excluded from the number. The observability comparison measures the conversation pane at (230, 200)–(688, 892). Phone and observability comparisons count pixels when any RGB channel differs by more than 24/255.

The full observability viewport includes the timeline and selected step detail. The following full-screen values use the same RGB threshold.

| Frame | Light | Dark |
| --- | ---: | ---: |
| O2 | [4.73%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O2-light.png) | [5.40%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O2-dark.png) |
| O3 | [6.01%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O3-light.png) | [7.81%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O3-dark.png) |
| O3b | [4.30%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O3b-light.png) | [4.45%](../../../../.lakespace-audit/shots/08-intelligence/r10-final-O3b-dark.png) |

### What changed above 4%

- **A4.** Anchoring the pending tool group and sizing the code gutter, last result column and code metadata row brought the card into position. Of the final light/dark difference, 3.98/4.10 percentage points fall within text bounds, 0.49/0.43 within icons and component instances and 0.03/0.02 elsewhere. [Light heat map](../../../../.lakespace-audit/shots/07-astro/r10-A4-light-regions.png) / [Dark heat map](../../../../.lakespace-audit/shots/07-astro/r10-A4-dark-regions.png).
- **A7.** The open menu now measures 300 × 260 px and begins at (1094, 352). The composer focus stroke now sits inside its edge. Light/dark differences cover 4.44/4.36 points inside text, 0.48/0.51 inside icons or instances and 0.09/0.06 elsewhere. [Light heat map](../../../../.lakespace-audit/shots/07-astro/r10-A7-light-regions.png) / [Dark heat map](../../../../.lakespace-audit/shots/07-astro/r10-A7-dark-regions.png).
- **P9.** The sheet uses the frame scrim, SQL gutter and action radii. The light/dark differences are 4.47/4.43 points in text, 0.16/0.25 in icons or instances and 0.12/0.10 elsewhere. The design places the sheet against the device edge. The rendered app starts one pixel inside the device outline. [Light heat map](../../../../.lakespace-audit/shots/07-astro/r10-P9-light-regions.png) / [Dark heat map](../../../../.lakespace-audit/shots/07-astro/r10-P9-dark-regions.png).

The heat maps color differing pixels red in design text bounds, purple in icons or instances and blue elsewhere. Bounds include a one-pixel allowance. They document the residual differences after the geometry fixes. They cannot distinguish font rasterization from a different icon path.

### Capture and data

Run `node .shot-07-round10.mjs FRAME THEME` from `frontend/` with the existing app on port 5174. The nine frame IDs are listed above, and the themes are `light` and `dark`. The O scenarios use the shared intelligence harness and its turn fixtures. The original O5 path remains available.

On phones, **Chat history** and **New chat** each measure 44 × 44 px with 20 px icons. The 32 px Astro tile closes the panel and has a 44 px hit area. The P8b run submits the question and waits for completion before checking the rendered bar list and action row.

The trace response preserves the recorded CSV row count. Image attachments expose name, type and size. Showing the source image to an auditor would require an authorized thumbnail source from the attachment owner. See the [trace attachment projection](../../../../backend/app/modules/agents/observability.py) and [trace response schema](../../../../backend/app/modules/agents/studio_schemas.py). In O2 and O3 the harness checks the selected turn for the CSV, image name, KPI card, chart block and Trusted verifier label in each theme. The O3b screenshot exercises a recorded memory receipt. Live memory persistence does not currently append that receipt to each conversation trace. Its appearance in the fixture demonstrates replay only.

## Validation

| Check | Round 10 evidence |
| --- | --- |
| Screens and docs | All 18 captures completed and all 30 image links resolved. Chromium opened the SQL workspace docs and found the phone instructions. |
| Frontend build and lint | TypeScript and the Vite production build passed. ESLint reported 0 errors and 225 warnings. Two lint-only edits in the Home/Explorer harness removed an unused assignment and an unnecessary regex escape. |
| Focused frontend | 296/296 assistant, trace and docs tests. Both performance tests passed. All 14 compact layout tests passed after restoring the answer card’s heading semantics. The O2/O3 pixel counts stayed unchanged. |
| Full frontend coverage | **Red.** The delivered source passed 2,415 of 2,426 tests across 301 files. Eleven files had one failure each, including browser timeouts in thread history, trace details and the documentation renderer. Rerunning all 11 files serially with coverage passed all 53 cases. |
| Backend | All 15,276 unit tests passed with 7 warnings and 68% branch-inclusive coverage. The 7 observability checks, changed-file Ruff, and full application mypy over 857 files passed. |
| Agent scorecard | 54/54 scenarios and 190/190 checks. The serialized-call scenario checks the queued announcement, two distinct calls in execution order and the queued call’s identity when it starts. |

Earlier attempts are retained for comparison.

- The first Chromium coverage run passed 2,379 cases and failed 26 across 16 files. A repeat was stopped after further browser timeouts. The serial run passed 2,418 and failed 3. Two failures concerned the missing card heading. One native Dataviz check expected two legend entries and found zero. A workspace query-confirmation module also failed to load. The six Dataviz tests and five query-confirmation tests passed separately.
- The first backend run stopped at collection in three ML modules because macOS rejected the installed SciPy binary. The successful run used the lockfile’s SciPy 1.15.3 `cp311-cp311-macosx_12_0_arm64` wheel through a temporary Python path after verifying its SHA-256. The earlier scorecard recorded 53/54 before its queued-call expectation was corrected.

## Round 9 · historical comparison

Harness: `frontend/.shot-01.mjs` dengan `ASTRO=<skenario>`. Datanya diambil dari frame (`ws_astro.mjs`), jam disetel ke 14:30 WIB. Angka di tabel adalah selisih potongan panel, terang/gelap. Gambar ada di `.lakespace-audit/shots/07-astro/`.

| Frame | Selisih | Status |
| --- | --- | --- |
| A1 | 3.23 / 3.14 | match |
| A2 | 5.56 / 5.44 | match. Judul ringkasan dari model (`thread_title`), chip pilihan 11 baris. |
| A2b | 5.86 / 5.76 | match |
| A3 | 3.76 / 3.87 | match. Kartu "Draw a chart · Queued" dari status `queued` backend; kepala kartu 38 px tanpa padding vertikal. |
| A3b | 9.62 / 9.37 (kartu sejajar: 2.87 / 3.26) | match. Baris "Astro retried with…" dari event `tool_retry`. Frame menggambar giliran tanpa pertanyaan dan pemikiran, jadi kartu bergeser 98 px; selisih kartu diukur sejajar di `A3b-*-cards.png`. |
| A4 | 9.40 / 9.19 (thread sejajar: 7.48 / 7.29) | match. Kartu kode 12 px dari teks, sumber 12 px di bawahnya. Frame menggambar thread dari atas tanpa pertanyaan; build tergulir ke bawah, sehingga bergeser 5 px (`A4-*-thread.png`). |
| A5 | 6.68 / 6.43 | match. Tanpa chip, karena kueri yang dilampirkan mengubah jawaban menjadi usulan edit 02b. |
| A5b | 4.22 (gelap) | match |
| A6, A6b, A6c | 6.08, 4.38, 3.58 | match |
| A7 | 7.55 / 7.38 | match. File diunggah ke backend dengan progres XHR ("Uploading 62%"), Send tetap aktif dan pesan menunggu unggahan selesai, menu @ 28 px + jarak 1 px. Harness menahan PDF di 62%. |
| 02w, 02x, 02xb | 7.52, 5.98, 6.80 (halaman) | match |
| T4 | 7.04 | match |
| P8 | 9.21 / 9.34 (tanpa status bar: 8.59 / 8.27) | match. Header ponsel, label "Astro", kartu "Query data" dengan status teks, Stop 44 px, composer bulat. |
| P8b | 9.52 / 9.70 (tanpa status bar: 9.35 / 9.03) | match. Sisa selisih: grafik batang dan tombol aksi jawaban tidak ada di data harness, ringkasan "Thought · Ran 2 queries" tetap dua baris. |
| P9 | 6.99 / 7.21 | match. Sheet persetujuan bawah: Allow once, Allow for this chat, Deny. |
| A8 | — | n/a |

## Keputusan P8, P8b, P9 (koordinator, 6 Desember 2026)

Frame ponsel dibangun seperti digambar. Desktop tetap memakai frame-nya.

- "Allow for this chat" adalah mode persetujuan per thread dari opsi A, dibatasi pada sumber yang dibaca panggilan itu (database di SQL-nya, atau tool-nya bila tanpa SQL) dan peran aktif. Kunci: `source:<db>@<ROLE>` (`backend/app/modules/assistant/chat_grants.py`).
- Grant tidak pernah melewati batas admin per tool: kebijakan "every_time" tetap bertanya; "once_per_chat" boleh tertutup grant.
- Penulisan selalu bertanya. Grant hanya untuk panggilan read-only; SQL yang tidak bisa diurai atau tabel tanpa database tidak pernah tertutup.
- "Query data" di ponsel memakai grant per thread yang sama. Grant hidup bersama runtime consent thread, seperti mode "Always allow read-only"; setelah restart, panggilan berikutnya bertanya lagi.

## Yang dibangun

- Mode persetujuan per thread, dengan default **Need approval**.
- Blok berpikir, kartu alat, dan grup alat.
- Menu @.
- Pratinjau chip.
- Menu konteks editor milik LakeSpace.
- Kartu tablet tanpa scrim.
- Sambutan pendek saat menulis.
- Meta kartu konteks.
- Ronde 9: judul ringkasan thread (`_summary_title`, cadangan `_title_from`), status `queued`, event `tool_retry`, unggah lampiran `POST /assistant/attachments` (Redis terenkripsi, 1 jam, sekali pakai), grant "Allow for this chat", tampilan ponsel P8 sampai P9.

## File bersama yang diubah

- `assistant/*` dan `workspaces/index.tsx`.
- `components/ui/sheet.tsx` (`overlayClassName`).
- Router, schemas, state dan service assistant.
- `nova-navigation.md`.
- `studio-chat` dan `kit.tsx`.
- `agents/index.tsx`.
- Ronde 9: `core/redis.py` (kunci unggahan), `assistant/events_v2.py` (`queued` → `pending`), `assistant/service.py`, `assistant/state.py`, `assistant/tool_gate.py`, `assistant/consent.py`, `assistant/mention-menu.tsx`, `assistant/code-card.tsx`, `studio/studio-attachments.ts` (`checkAttachment`), `assistant-panel.tsx` dan `thread-history.tsx` (ukuran sentuh ponsel).

## Gate (ronde 9)

| Suite | Hasil |
| --- | --- |
| Assistant | 270 lulus |
| Studio | 473 lulus |
| Workspaces + Agents | 278 lulus |
| Docs | 15 lulus |
| Backend unit | 15128 lulus; 6 gagal dan 3 modul ML tidak terkumpul karena scipy tidak bisa dimuat di Darwin 27 (`_spropack ... zero-fill section`), bukan perubahan ini |

ruff berkas yang diubah bersih, mypy aplikasi penuh bersih, eslint 0 error, tsc dijalankan terakhir dan bersih.
