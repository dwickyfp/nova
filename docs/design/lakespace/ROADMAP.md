# Roadmap rebrand dan redesign LakeSpace

Rebrand Nova → LakeSpace, Nova Studio → LakeStudio, dan Neva → Astro, plus <!-- rebrand-r8: keep (names the rebrand) -->
penerapan desain LakeSpace (FigCraft, 398 frame) di seluruh frontend. Branch
kerjanya `feat/lakespace-redesign`.

Status terakhir: 2026-12-07.

- **Rencana teknis lengkap:** [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)
- **Hasil audit per frame:** [audit/AUDIT.md](audit/AUDIT.md)
- **Pengelompokan frame per halaman:** [audit/PAGES.md](audit/PAGES.md)

Keterangan centang:

- `[x]`: selesai dan sudah di-commit, atau selesai di working tree dengan
  gate hijau (keterangannya ditulis di item).
- `[ ]`: belum selesai. Item yang sedang dikerjakan ditandai *sedang
  dikerjakan*.

Sebuah halaman baru dihitung selesai kalau setiap frame-nya `match` atau
`fixed` saat diukur (light dan dark, selisih ≤ 1 px), atau punya keputusan
owner yang tercatat.

---

## Fase 0 — Persiapan

- [x] Paket desain FigCraft masuk ke repo di `docs/design/lakespace` (`3f3cc457`)
- [x] Spec komponen terukur dan radius per peran (`e29f71ae`, `71c03f1e`)
- [x] Rencana implementasi tahap 1 (`c783a732`)
- [x] Keputusan owner D1–D7 disetujui, D8 kontras warna diputuskan (2026-12-01)

## Fase 1 — Fondasi (tahap 2)

- [x] `theme.css` light dan `.dark` dari token LakeSpace
- [x] Font Geist dan Geist Mono self-hosted, bobot 400 dan 500
- [x] Utility skala tipe `type-*`, radius, spacing, shadow, scrim
- [x] Shell glass dihapus, diganti shell datar
- [x] DESIGN.md bagian 1–6 ditulis ulang untuk LakeSpace
- [x] Lint gate A4: tidak ada bobot 600/700, uppercase, tracking, atau teks di bawah 11 px
- [x] Commit `4649341b`

## Fase 2 — Komponen dasar (tahap 3)

- [x] Button, Input, Select, Tabs, menu dengan centang lake, context menu
- [x] Dialog 480 dan AlertDialog 400, Sheet, Command, Popover, Checkbox, Calendar, SearchableSelect
- [x] PageHeader, MetricCard, EmptyState, pagination tabel 36 px
- [x] `cn` mengenali utility `type-*`
- [x] Audit terhadap SPEC: 49 frame, 18 match, 16 fixed (toast, callout, tooltip, skeleton, tag, segment, toolbar tabel, lalu icon tile, filter chip dan empty state kit fitur di #691, lihat `audit/components.md` Round 15)
- [x] Dialog diletakkan 120 px dari atas seperti desain (di working tree, belum di-commit)
- [x] Temuan bersama (ditutup 2026-12-11):
  - [x] Select `size="sm"` dan `ItemText` yang tidak melebar: tinggi trigger kini kelas biasa sehingga tinggi dari pemanggil menang, dan `ItemText` melebar; workaround di `model-selector.tsx` dihapus
  - [x] Padding Button `sm`: 0 8 0 6 dengan atau tanpa ikon, ikon pemanggil tidak ditimpa
  - [x] Tinggi MetricCard 113 vs 108: diputuskan 2026-12-06, sekarang 280×108 seperti frame halaman
  - [x] Jarak header ke body 16 vs 18: `PageHeader` menambah 2 px di atas gap 16 halaman, dicek di `page-header.test.tsx`
  - [x] `formatDuration` (contoh: "48s", "1.4 s"): `lib/format.ts` kini mencetak "850ms", "1.4s", "48s", "1m 03s", "1h 05m", dan Data Loads memakainya
  - [x] AlertDialog belum punya anchor: kini 120 px dari atas seperti Dialog (`placement`, default `anchored`)
  - [x] Duplikasi kit fitur: icon tile, chip, inline stat, trend kini satu komponen di `components/ui/lake-kit.tsx`; kit monitoring, intelligence, native-dataviz dan ontology memakainya

## Fase 3 — Shell dan rebrand (tahap 4a dan 4b)

- [x] Sidebar dengan 7 seksi, rail ikon dan flyout
- [x] Top bar dengan breadcrumb, pencarian, role switcher, dan Ask Astro
- [x] Satu content surface; breadcrumb per halaman (`usePageBreadcrumb`)
- [x] Logo, wordmark, favicon, dan touch icon LakeSpace; aset phoenix Nova dihapus <!-- rebrand-r8: keep (names the removed asset) -->
- [x] Teks UI, `index.html`, dan `/docs` di-rebrand (sekitar 42 halaman docs)
- [x] Navigasi `/docs` mengikuti sidebar baru
- [x] Commit `d1eab368`, push ke `origin/feat/lakespace-redesign` (`9dc2c487`)
- [x] Tombol notifikasi (G5): lonceng di top bar dan header ponsel (`notifications-bell.tsx`), API `/api/v1/notifications` (migrasi 0086, 0088, 0092). Dicek 2026-12-11
- [x] Persona assistant dan teks yang dibaca model diganti ke Astro (D3): selesai di rebrand R4; prompt backend memakai "You are Astro". Dicek 2026-12-11
- [x] Pesan backend tidak lagi memakai nama lama produk (rebrand R8b, #761). Sisa nama lama di docs dilacak oleh guard rebrand R8. Dicek 2026-12-11

## Fase 4 — Halaman (tahap 5)

Setiap halaman sudah di-restyle pada commit `d1eab368`. Hasil audit presisi
2026-12-01 ada di [audit/PAGES.md](audit/PAGES.md). Fase ini sekarang membangun
setiap frame sampai presisi, termasuk fitur yang belum ada.

Angka per 2026-12-06, dari ringkasan [audit/PAGES.md](audit/PAGES.md).

| Grup | Frame | Status |
| --- | --- | --- |
| 02 Home | 9 | selesai: 8 match, 1 deviasi yang diterima (T1 Freshness) |
| 03 Database Explorer | 28 | selesai: 24 match, 3 fixed, 1 deviasi yang diterima (04k) |
| 04 Connections, Stages, Functions, Files | 14 | selesai: 6 match, 2 fixed, 6 deviasi yang diterima (data yang tidak dimiliki produk) |
| 05 Workspaces · SQL, explorer, sharing | 24 | selesai: 24 match |
| 06 Workspaces · Notebook | 6 | selesai: 6 match |
| 07 Astro panel | 20 | selesai: 19 match, 1 n/a |
| 08 Intelligence · Agents, tools, skills, debugging | 26 | selesai: 26 match |
| 09 Intelligence · Semantics dan ontology | 17 | selesai: 17 match |
| 10 Intelligence · AI Search, ML, Feature Store | 10 | selesai: 10 match |
| 11 Access | 23 | selesai: 23 match |
| 12 Operations · Tasks dan Monitor | 28 | selesai: 23 match, 5 deviasi yang diterima (51a, 51b, 52a menunggu W5) |
| 13 Admin | 13 | selesai: 13 match |

- [x] Restyle awal semua route, light dan dark
- [x] Audit presisi semua frame: 398 frame, 12 laporan area
- [x] Pengelompokan frame per halaman (`audit/PAGES.md`)
- [x] Gelombang A: Home, Database Explorer, Workspaces SQL, Notebook
- [x] Gelombang B: Intelligence (grup 08–10)
- [x] Gelombang C: Access, Operations, Admin, Connections
- [x] Gelombang D: Shell dan Astro panel
- [x] Audit high-diff (`audit/AUDIT.md`): P1b dan 06a diperbaiki

## Fase 5 — LakeStudio (tahap 5i)

Angka per 2026-12-07 dari [audit/PAGES.md](audit/PAGES.md):

| Grup | Frame | match | fixed | partial | n/a / deviasi |
| --- | --- | --- | --- | --- | --- |
| 14 Chat dan Capabilities | 36 | 21 | 4 | 0 | 11 (2 board, 4 keputusan owner, 5 di grup 16) |
| 15 News | 13 | 12 | 0 | 0 | 1 |
| 16 Artifacts dan My files | 26 | 5 | 13 | 0 | 8 (6 deviasi yang diterima) |
| 17 Dashboards | 33 | 11 | 15 | 0 | 7 (6 deviasi yang diterima) |

Total 398 frame: 280 match, 53 fixed, 0 partial, 0 belum dibangun, 65 n/a atau
deviasi yang diterima. Tidak ada frame yang masih terbuka: M2, L5 dan D3
diperbaiki setelah keputusan owner 2026-12-06, dan M3 diperbaiki setelah
keputusan owner 2026-12-07 untuk membangun **From a stage** (F4 dan M3).
Komponen kit (icon tile, filter chip, empty state) diperbaiki di #691.
Dengan itu item 47 selesai: setiap frame match, fixed, atau punya keputusan
owner; gate frontend dan backend hijau di CI; harness sudah dihapus.

### Chat AI dan Capabilities (grup 14, 36 frame) dan News (grup 15, 13 frame)

- [x] Restyle awal sidebar, composer, transcript, Capabilities, dan News
- [x] Perbaikan audit: slash menu 400, submenu akun, tab Capabilities, inset News
- [x] Presisi 100% untuk sidebar, top bar thread, composer (Attach, agent, model, memori), @ mention, slash menu, transcript (kartu thinking, tool, dan approval), chip memori, kartu artifact, retry/stop, Capabilities, dan News: semua frame grup 14 dan 15 match, fixed, atau punya keputusan owner
- [x] **From a stage** di Attach (F4, M3): hanya stage dan file yang bisa dibaca role aktif, dibaca sebagai pemanggil (`GET @stage/path` di LakeSpace), dengan batas tipe dan ukuran composer
- [x] Contoh SQL `GET @stage/path` di `/docs` (Query files in a stage, SQL reference) dan tes stack gateway untuk GET plus Attach (`test_stage_get_stack.py`, job Engine stack gates di CI); GET di worksheet menampilkan isi biner sebagai teks atau `0x` hex

### Artifacts dan My files (grup 16, 26 frame)

- [x] Halaman Artifacts, panel artifact di samping chat, dan halaman artifact penuh
- [x] Kontrak plugin editor (`studio/artifacts/editor-contract.ts`)
- [x] Editor Sheet, Doc (tracked changes), Slides, Canvas (plus tab Code), Whiteboard, dan Chart designer
- [x] Review Astro's changes, Version history, region edit, Edit with AI, Share, dan View only
- [x] My files: pencarian, tab tipe, List/Grid, drawer preview, Attach to chat
- [x] Semua frame grup 16 match, fixed, atau deviasi yang diterima (5 / 13 / 8, `audit/PAGES.md` 2026-12-07)
- [x] Penyimpanan artifact: tidak butuh tabel baru; artifact disimpan sebagai file workspace `LakeStudio/Artifacts/<id>.lsartifact` (`viz/studio_documents_store.py`). Dicek 2026-12-11

### Dashboards (grup 17, 33 frame termasuk responsive)

- [x] Restyle awal; geometri D2, D3, D6, D9, D10b, dan D11 diperbaiki saat audit
- [x] Reflow dashboard di ukuran Medium (4 kolom), menggantikan skala ×0.44
- [x] Widget: KPI dengan ikon, angka ringkas, sparkline, dan delta; grafik, peta, tabel, bar-list, tooltip
- [x] View: Home dengan favorit (D1/D1b), header, filter bar, tab halaman, zoom, drill modal (D16), bookmark dan selection pane (D17)
- [x] Canvas: insert bar (D3), picker shape/ikon/gambar (D12), handle ala PowerPoint (D12b), smart guides (D12c), menu klik kanan (D12d), Layers pane (D12e), connector (D13)
- [x] Build: Build pane (D4), calculated field (D5/D5b), format dan conditional formatting (D14), filter pane (D15), tooltip page dan what-if (D18)
- [x] Collab: pane Astro (D6–D8), menu visual (D9), Publish (D10), Version history (D10b), Share berbasis role (D11)
- [x] Semua frame grup 17 match, fixed, atau deviasi yang diterima (11 / 15 / 7, `audit/PAGES.md` 2026-12-07)

## Fase 6 — Responsive (tahap 6)

- [x] Empat state layout:
  - [x] Compact (< 640) dengan bottom tab bar
  - [x] Medium (640–1023) dengan rail 76 px berlabel
  - [x] Expanded (1024–1279) dengan rail 44 px
  - [x] Wide
- [x] Tidak ada halaman yang scroll ke samping (diperiksa di 58 frame responsive)
- [x] Target sentuh 44 px di tab bar, rail, dan composer Studio
- [x] Halaman khusus ponsel: app bar Home, Menu page, role sheet, run bar SQL, attach sheet, editor ponsel (frame ponsel match atau fixed di `audit/PAGES.md`; attach sheet M3 dengan From a stage di #693)
- [x] Menu dan dialog menjadi bottom sheet di Compact; tombol 44 px di semua kontrol (frame Compact match atau fixed di `audit/PAGES.md`)

## Fase 7 — Penutup (tahap 7)

- [x] Gate di checkpoint `d1eab368`:
  - [x] tsc bersih
  - [x] lint 0 error
  - [x] build OK
  - [x] vitest 248 file, 2.180 tes
- [x] Gate penuh lokal pada working tree 2026-12-06 (tanpa coverage, satu suite per waktu):
  - [x] backend pytest `tests/unit`: 15.477 lulus (scipy 1.17.1 lokal untuk Darwin 27; lock tidak berubah)
  - [x] scorecard agent 54/54 skenario, 190/190 cek; trajectory suite 450 lulus
  - [x] mypy `app` bersih; Ruff file yang berubah bersih (Ruff penuh hanya laporan: 92 temuan lama)
  - [x] vitest penuh 2.499/2.500 lulus; satu tes (`comments-panel`) gagal karena timeout poll di bawah beban, lulus sendiri 3/3, lalu batas poll-nya dinaikkan ke 5 s
  - [x] `test:perf` lulus; tsc bersih; lint 0 error; build OK
  - [x] `pnpm check:bundle` lulus tanpa menaikkan budget: total 3.974 dari 4.000 kB, chunk terbesar 145 dari 175 kB, firstLoad 539 dari 690 kB, notices lulus. Caranya: ikon menu artefak lewat peta tetap (bukan seluruh set Lucide), penulis .xlsx sendiri (SheetJS hanya untuk tes), Monaco hanya fitur editor yang dipakai, sql-formatter hanya dialek MySQL, konten docs per bagian, dan tampilan Studio selain chat dimuat saat dibuka. Sekaligus memperbaiki editor SQL yang macet di build produksi (warna token `#fff` dari minifier CSS)
  - [x] `pnpm test:coverage` dan integrasi engine berjalan di CI dan lulus pada #618 (coverage lokal tidak dijalankan sesuai instruksi)
- [x] Gate backend untuk contract drift berjalan di CI (`Native visualization contract drift` di `ci.yml`)
- [x] Semua frame di-screenshot ulang dan dibandingkan; `audit/PAGES.md` diperbarui (total 398 per 2026-12-07: 280 match, 53 fixed, 0 partial, 65 n/a atau keputusan owner)
- [x] Harness screenshot sudah dihapus: tidak ada skrip `.shot-*`, `harness/` atau halaman harness di `main` (diperiksa 2026-12-07)
- [ ] Verifikasi dengan data asli (butuh backend jalan)
- [x] Commit, push, dan buka PR ke `main` (dengan persetujuan owner): #618 digabung ke `main` sebagai `7a5ce9833`

---

## Keputusan yang menunggu owner

- [x] **Migrasi metadata PG 64 → 66.** Sudah lewat: migrasi kini sampai 0131 dan backend jalan di CI. Favorit dashboard dan pin Home disimpan sebagai preferensi (0083), bookmark di dalam dashboard, artifact sebagai file workspace. Dicek 2026-12-11. Fitur yang dulu diperkirakan butuh tabel metadata:
  - favorit dashboard
  - bookmark
  - penyimpanan artifact
  - Pinned/Activity di Home
- [x] **Label tombol primary di dark mode.** Diputuskan 2026-12-11: tetap putih (4.98:1, lolos AA); warna desain (3.56:1) gagal AA. Lihat [keputusan](../../roadmap/DECISIONS_2026-12-11.md).
- [x] **Tombol notifikasi (G5).** Selesai: API notifikasi dan lonceng di top bar (dicek 2026-12-11).
- [x] **Persona Astro (D3).** Selesai di rebrand R4: teks yang dibaca model memakai Astro (dicek 2026-12-11).
- [x] **Tinggi MetricCard.** Diputuskan 2026-12-06: ikuti frame halaman (280×108), lihat `audit/components.md` Round 14 (sebelumnya 108 di frame vs 111 + border dari isi frame itu sendiri).
- [ ] **Generator desain `s3.mjs`.** Menggambar radius 16, sedangkan RULES §6 menyebut 12/14. Build mengikuti RULES; file desain perlu dibuat ulang.

Perilaku produk yang sudah diputuskan dan tetap berlaku walaupun frame
menggambar lain:

- Dashboard mengikuti role, tanpa share ke orang per orang.
- Studio tanpa approval mode.
- @ mention tanpa tabel.
