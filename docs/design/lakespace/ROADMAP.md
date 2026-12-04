# Roadmap rebrand dan redesign LakeSpace

Rebrand Nova → LakeSpace, Nova Studio → LakeStudio, dan Neva → Astro, plus
penerapan desain LakeSpace (FigCraft, 398 frame) di seluruh frontend. Branch
kerjanya `feat/lakespace-redesign`.

Status terakhir: 2026-12-02.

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
- [x] Audit terhadap SPEC: 49 frame, 18 match, 13 fixed (toast, callout, tooltip, skeleton, tag, segment, toolbar tabel)
- [x] Dialog diletakkan 120 px dari atas seperti desain (di working tree, belum di-commit)
- [ ] Temuan bersama yang masih terbuka:
  - [ ] Select `size="sm"` dan `ItemText` yang tidak melebar
  - [ ] Padding Button `sm`
  - [ ] Tinggi MetricCard 113 vs 108 (perlu keputusan desain)
  - [ ] Jarak header ke body 16 vs 18
  - [ ] `formatDuration` (contoh: "48s", "1.4 s")
  - [ ] AlertDialog belum punya anchor
  - [ ] Duplikasi kit fitur: icon tile, chip, inline stat, trend

## Fase 3 — Shell dan rebrand (tahap 4a dan 4b)

- [x] Sidebar dengan 7 seksi, rail ikon dan flyout
- [x] Top bar dengan breadcrumb, pencarian, role switcher, dan Ask Astro
- [x] Satu content surface; breadcrumb per halaman (`usePageBreadcrumb`)
- [x] Logo, wordmark, favicon, dan touch icon LakeSpace; aset phoenix Nova dihapus
- [x] Teks UI, `index.html`, dan `/docs` di-rebrand (sekitar 42 halaman docs)
- [x] Navigasi `/docs` mengikuti sidebar baru
- [x] Commit `d1eab368`, push ke `origin/feat/lakespace-redesign` (`9dc2c487`)
- [ ] Tombol notifikasi (G5): butuh keputusan produk dan API
- [ ] Persona assistant dan teks yang dibaca model diganti ke Astro (D3): butuh perubahan kontrak backend `ui_components.json` dan eval trajectory
- [ ] Pesan backend yang masih menyebut "Nova" (sekitar 15 kutipan di docs)

## Fase 4 — Halaman (tahap 5)

Setiap halaman sudah di-restyle pada commit `d1eab368`. Hasil audit presisi
2026-12-01 ada di [audit/PAGES.md](audit/PAGES.md). Fase ini sekarang membangun
setiap frame sampai presisi, termasuk fitur yang belum ada.

| Grup | Frame | Status |
| --- | --- | --- |
| 02 Home | 9 | *sedang dikerjakan* |
| 03 Database Explorer | 28 | *sedang dikerjakan* |
| 04 Connections, Stages, Functions, Files | 14 | menunggu gelombang C |
| 05 Workspaces · SQL, explorer, sharing | 24 | *sedang dikerjakan* |
| 06 Workspaces · Notebook | 6 | *sedang dikerjakan* |
| 07 Astro panel | 20 | menunggu gelombang D |
| 08 Intelligence · Agents, tools, skills, debugging | 26 | menunggu gelombang B |
| 09 Intelligence · Semantics dan ontology | 17 | menunggu gelombang B |
| 10 Intelligence · AI Search, ML, Feature Store | 10 | menunggu gelombang B |
| 11 Access | 23 | menunggu gelombang C |
| 12 Operations · Tasks dan Monitor | 28 | menunggu gelombang C |
| 13 Admin | 13 | menunggu gelombang C |

- [x] Restyle awal semua route, light dan dark
- [x] Audit presisi semua frame: 398 frame, 12 laporan area
- [x] Pengelompokan frame per halaman (`audit/PAGES.md`)
- [ ] Gelombang A: Home, Database Explorer, Workspaces SQL, Notebook — *sedang dikerjakan*
- [ ] Gelombang B: Intelligence (grup 08–10)
- [ ] Gelombang C: Access, Operations, Admin, Connections
- [ ] Gelombang D: Shell dan Astro panel

## Fase 5 — LakeStudio (tahap 5i)

### Chat AI dan Capabilities (grup 14, 36 frame) dan News (grup 15, 13 frame)

- [x] Restyle awal sidebar, composer, transcript, Capabilities, dan News
- [x] Perbaikan audit: slash menu 400, submenu akun, tab Capabilities, inset News
- [ ] Presisi 100% untuk sidebar, top bar thread, composer (Attach, agent, model, memori), @ mention, slash menu, transcript (kartu thinking, tool, dan approval), chip memori, kartu artifact, retry/stop, Capabilities, dan News — *sedang dikerjakan*

### Artifacts dan My files (grup 16, 26 frame)

- [ ] Halaman Artifacts, panel artifact di samping chat, dan halaman artifact penuh — *sedang dikerjakan*
- [ ] Kontrak plugin editor (`studio/artifacts/editor-contract.ts`) — *sedang dikerjakan*
- [ ] Editor Sheet, Doc (tracked changes), Slides, Canvas (plus tab Code), Whiteboard, dan Chart designer — *sedang dikerjakan*
- [ ] Review Astro's changes, Version history, region edit, Edit with AI, Share, dan View only — *sedang dikerjakan*
- [ ] My files: pencarian, tab tipe, List/Grid, drawer preview, Attach to chat — *sedang dikerjakan*
- [ ] Penyimpanan artifact: kemungkinan butuh tabel metadata baru (menunggu keputusan migrasi)

### Dashboards (grup 17, 33 frame termasuk responsive)

- [x] Restyle awal; geometri D2, D3, D6, D9, D10b, dan D11 diperbaiki saat audit
- [x] Reflow dashboard di ukuran Medium (4 kolom), menggantikan skala ×0.44
- [ ] Widget: KPI dengan ikon, angka ringkas, sparkline, dan delta; grafik, peta, tabel, bar-list, tooltip — *sedang dikerjakan*
- [ ] View: Home dengan favorit (D1/D1b), header, filter bar, tab halaman, zoom, drill modal (D16), bookmark dan selection pane (D17) — *sedang dikerjakan*
- [ ] Canvas: insert bar (D3), picker shape/ikon/gambar (D12), handle ala PowerPoint (D12b), smart guides (D12c), menu klik kanan (D12d), Layers pane (D12e), connector (D13) — *sedang dikerjakan*
- [ ] Build: Build pane (D4), calculated field (D5/D5b), format dan conditional formatting (D14), filter pane (D15), tooltip page dan what-if (D18) — *sedang dikerjakan*
- [ ] Collab: pane Astro (D6–D8), menu visual (D9), Publish (D10), Version history (D10b), Share berbasis role (D11) — *sedang dikerjakan*

## Fase 6 — Responsive (tahap 6)

- [x] Empat state layout:
  - [x] Compact (< 640) dengan bottom tab bar
  - [x] Medium (640–1023) dengan rail 76 px berlabel
  - [x] Expanded (1024–1279) dengan rail 44 px
  - [x] Wide
- [x] Tidak ada halaman yang scroll ke samping (diperiksa di 58 frame responsive)
- [x] Target sentuh 44 px di tab bar, rail, dan composer Studio
- [ ] Halaman khusus ponsel: app bar Home, Menu page, role sheet, run bar SQL, attach sheet, editor ponsel
- [ ] Menu dan dialog menjadi bottom sheet di Compact; tombol 44 px di semua kontrol

## Fase 7 — Penutup (tahap 7)

- [x] Gate di checkpoint `d1eab368`:
  - [x] tsc bersih
  - [x] lint 0 error
  - [x] build OK
  - [x] vitest 248 file, 2.180 tes
- [ ] Gate penuh pada source akhir, termasuk `pnpm test:coverage`, `test:perf`, dan tes browser docs
- [ ] Gate backend untuk perubahan kontrak: pytest, ruff, mypy, dan contract drift
- [ ] Semua frame di-screenshot ulang dan dibandingkan; `audit/PAGES.md` diperbarui
- [ ] Verifikasi dengan data asli (butuh backend jalan)
- [ ] Commit, push, dan buka PR ke `main` (dengan persetujuan owner)

---

## Keputusan yang menunggu owner

- [ ] **Migrasi metadata PG 64 → 66.** Tanpa migrasi ini backend tidak bisa jalan, jadi semua verifikasi masih memakai API mock. Fitur baru yang mungkin butuh tabel metadata:
  - favorit dashboard
  - bookmark
  - penyimpanan artifact
  - Pinned/Activity di Home
- [ ] **Label tombol primary di dark mode.** Sekarang putih (4.98:1); warna desain hanya 3.56:1 dan gagal AA.
- [ ] **Tombol notifikasi (G5).** Belum ada API notifikasi.
- [ ] **Persona Astro (D3).** Teks yang dibaca model masih "Nova" supaya cocok dengan kontrak backend.
- [ ] **Tinggi MetricCard.** 108 di frame vs 111 + border dari isi frame itu sendiri.
- [ ] **Generator desain `s3.mjs`.** Menggambar radius 16, sedangkan RULES §6 menyebut 12/14. Build mengikuti RULES; file desain perlu dibuat ulang.

Perilaku produk yang sudah diputuskan dan tetap berlaku walaupun frame
menggambar lain:

- Dashboard mengikuti role, tanpa share ke orang per orang.
- Studio tanpa approval mode.
- @ mention tanpa tabel.
