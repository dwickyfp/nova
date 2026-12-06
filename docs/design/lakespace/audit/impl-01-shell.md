# Grup 01 · Shell dan global (ronde 7, 2026-12-05)

Standar: frame menang, data harness sama dengan data frame, status `match` atau `blocked` dengan alasan eksternal. Shot ada di `.lakespace-audit/shots/01-shell/` (`*-light-comp.png`, `*-dark-comp.png`; frame di kiri, build mulai x=1448); diff = persentase piksel berbeda.

| Frame | Diff terang / gelap | Penyimpangan | Status |
| --- | --- | --- | --- |
| S1 Notifications | 3,09 / 3,21 (popover 6,61) | Hanya sorotan hover baris pertama di frame | match |
| S2 Collapsed sidebar | 2,06 / 2,35 | — (OPS_ADMIN dihitung peran admin, keputusan koordinator) | match |
| S3 Section flyout | 1,82 / 2,01 (rail 2,71, flyout 5,12) | Frame menggambar cincin fokus keyboard dan item pertama tersorot | match |
| S4 Sidebar ANALYST | 3,03 / 3,30 (sidebar 4,79) | Teks item ±2 px (rendering font) | match |
| S5 Customize sidebar | 2,65 / 2,77 (dialog 2,99) | Cincin fokus pada pegangan pertama. Keputusan koordinator: Cluster Monitor dan Production Health wajib, jadi dialog hanya mendaftar halaman yang bisa disembunyikan (S4 5 halaman, S5 3 chip) | match |
| 00 Sign in | 0,13 / 0,13 | Keputusan koordinator: tombol tampilkan kata sandi (ikon mata di kanan dalam kolom Password) dipertahankan untuk aksesibilitas | match |
| 70 Docs · Article | 5,40 / 7,63 | Tata letak, nav dan tipografi sama (logo x 18, header x 260); teks adalah konten | match |
| 80 Command menu | 2,66 / 1,95 | Kbd di frame tertulis N/Q; tombolnya ⌥N/⌥Q agar mengetik tetap jalan | match |
| 81 Dialogs | — | Lembar referensi, bukan layar | n/a |
| 82 Account menu | 3,71 / 4,65 (menu 4,89) | Keputusan koordinator: ⌥⌘R, bukan ⌘R (reload browser), selisih 1 glyph. Menu 32 px lebih rendah karena frame menggambar sidebar kerangka tanpa kartu | match |
| 83 States | 9,66 / 9,72 (crop kartu) | `LoadErrorCard` dipasang di halaman Agents (ronde 8); teks "Try again" menggantikan "within 10 seconds" | match |
| P12 Phone · Menu | 2,47 / 2,71 | — | match |
| P12b Switch role sheet | 5,69 / 5,73 | Header 2 px lebih tinggi | match |
| M24 Phone · More | 2,68 / 3,05 | — | match |
| M25 More · Switch role | 4,84 / 4,93 | — | match |

Sembilan frame "Row ·" (caption papan) dan R0 (lembar aturan) bukan layar. Ringkasan: 14 match, 1 blocked, 1 n/a.

## Yang dibangun di ronde 7

- **Pencarian tergovernansi (80)**: modul `app/modules/search` (`GET /search?q=`). Tabel memakai pencarian katalog dengan visibilitas yang sama dengan explorer, dibaca di sesi engine pemanggil (Ranger per peran). File berasal dari entri workspace milik pemanggil (RLS). Actions memakai registri perintah yang ada: Ask Astro dan New query. Tes negatif: ANALYST yang mencari "payroll" tidak mendapat tabel `hr.payroll` maupun file orang lain (`test_global_search.py`, 4/4). Stage belum masuk hasil File.
- **Account menu (82)** mengikuti frame: Customize sidebar dan Information keluar dari menu. Customize sidebar dibuka lewat klik kanan sidebar atau ⌘K. Information menjadi "Connection details" di ⌘K, karena frame 62 Profile tidak memuatnya. Switch role memakai ⌥⌘R.
- **Sidebar**: OPS_ADMIN masuk peran administrasi (backend dan frontend); halaman wajib ditolak oleh API.
- **Keputusan owner M9**: sakelar Agent/Dataviz dihapus dari top bar LakeStudio (desktop, tablet, ponsel). Entri Dashboards di rail dan tab bar membuka Dataviz (`?tab=dataviz`) dan tetap aktif di sana. Tautan lama (`?view=dashboards`, Add to Dataviz, tautan share, menu Home) tetap jalan. Chat di ponsel mendapat app bar frame M1/M2 (New chat / peran, Chat history, New chat).
- **Kartu error lake-kit (83)**: `LoadErrorCard` (latar danger, padding 14 16, radius 12, Try again, Production Health).

File bersama yang diubah: `app/main.py`, `navigation/service.py`, `navigation/schemas.py`, `command-menu.tsx`, `app-sidebar.tsx`, `nav-user.tsx`, `top-bar.tsx`, `assistant-provider.tsx`, `database-explorer/index.tsx`, `routes/_authenticated/database-explorer.tsx`, `studio/index.tsx`, `studio-tabs.tsx`, `dataviz-workspace.tsx`, tes `search-provider`, `studio-app`, `navigation-material`, `dataviz`. Docs: `getting-started/03-navigating.md`, `01-welcome.md`, `administration/03-your-settings.md`, `sql/09-mysql-clients.md`, `studio/01-what-is-studio.md`, `studio/06-add-to-dataviz.md`, `dataviz/01-what-is-dataviz.md`, `dataviz/05-dataviz-assistant.md`.

## Gerbang

- **Vitest** (`--maxWorkers=2`):
  - layout, search-provider, explorer dan dataviz: 125/125 setelah perbaikan;
  - docs, assistant dan studio index: 257/257;
  - error card: 2/2.
- **Vitest Studio** penuh pada `--maxWorkers=1`: 467/467. Pada `--maxWorkers=2`, screenshot kehabisan waktu menunggu font di bawah beban; berkas yang sama lulus saat dijalankan ulang.
- **Eslint**: 0 error.
- **Backend**: ruff bersih, unit test 8/8, dan mypy bersih di seluruh `app` (848 file).
- **tsc**: 1 error di `features/agents/agent-detail/observability-tab.tsx`, file grup 08.
