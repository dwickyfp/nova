# DESIGN.md, Design System LakeSpace

> Sumber kebenaran tunggal untuk warna, permukaan, tipe dan ikon di frontend LakeSpace.
> Setiap aturan di sini punya gate yang menjalankannya. Melanggar aturan yang
> punya gate berarti `pnpm lint` atau test gagal, bukan sekadar catatan review.
>
> **LakeSpace adalah tema yang berjalan** (bagian 0). Bagian 1 sampai 6
> menjelaskan bagaimana ia diterapkan di `frontend/`.

---

## 0. LakeSpace

LakeSpace adalah desain baru untuk seluruh frontend: Console (LakeSpace),
Studio (LakeStudio) dan asisten (Astro, sebelumnya Neva). Desainnya digambar di <!-- rebrand-r8: keep -->
FigCraft dari kode generator, jadi nilainya pasti, bukan perkiraan dari gambar.

### 0.1 Di mana desainnya

| Sumber | Isi |
| --- | --- |
| [`docs/design/lakespace/`](docs/design/lakespace/README.md) | Seluruh aset FigCraft, hasil generate: panduan agent (`AGENTS.md`), `tokens.json`, `tokens.css`, `RULES.md`, `INVENTORY.md`, `STATES.md`, gambar light dan dark tiap frame (`screens/INDEX.md`), file desain `.figcraft` dan kode generatornya (`source/`). Jangan diedit di sini. |
| Folder desain FigCraft di mesin desain | Sumber asli. `handoff.py` di sana membangun ulang lalu menyalin semuanya ke folder di atas. |
| Skill Claude Code `lakespace-design` | Mengarahkan agent ke folder di atas. |

Urutan otoritas: `tokens.json` untuk nilai, `SPEC.md` untuk ukuran tiap bagian komponen, `RULES.md` untuk perilaku dan
pemakaian token, kode generator dan file `.figcraft` untuk geometri, gambar
untuk komposisi. Kalau dua sumber bertentangan, laporkan, jangan memilih diam-diam.

### 0.2 Aturan LakeSpace yang paling sering dilanggar

Detail lengkap ada di `RULES.md`; nomor bagian dikutip apa adanya.

- **Huruf:** Geist untuk UI, Geist Mono hanya untuk kode dan identifier. Bobot
  hanya 400 dan 500. Body 12px, tidak ada teks di bawah 11px. Sentence case,
  tanpa label huruf besar. Satu elemen Medium per baris. (§1–3)
- **Warna:** komponen menulis peran (`text/muted`, `bg/selected`,
  `status/danger`), bukan hex. Satu aksen: Lake `#1A66CC`. Status selalu titik
  dan label. Satu tombol primer per tampilan. (§4)
- **Permukaan:** kanvas abu-abu, satu permukaan konten putih per layar, kartu
  dengan border 1px tanpa bayangan. Bayangan hanya untuk lapisan mengambang.
  Tanpa glass, gradien atau glow. (§5)
- **Dark mode:** set token yang berganti, bukan warna pilihan per komponen.
  Laporan dashboard dan konten pengguna mempertahankan warnanya. (§5a)
- **Responsif:** Compact < 640, Medium 640–1023, Expanded 1024–1279,
  Wide ≥ 1280; tiap keadaan adalah layout sendiri. Target sentuh 44px. Halaman
  tidak pernah scroll ke samping. (§5b)
- **Ukuran:** kontrol 26 (kecil 22, field 28), baris list 52, baris tabel 34,
  nav 26, menu 28. Radius menurut peran: 4 kecil, 6 chip, 7 nav, 8 kontrol,
  10 menu, 12 kartu dan permukaan, 14 dialog. Layout memakai langkah 4px;
  di dalam kontrol gap 5 dan 6 memang disengaja. (§6)
- **Detail kecil:** padding, gap, perataan, radius, sisi border, bayangan,
  ukuran ikon dan gaya teks per varian komponen diukur dari file desain di
  [`SPEC.md`](docs/design/lakespace/SPEC.md). Pakai angka itu apa adanya,
  jangan dibulatkan ke grid.

### 0.3 Status dan cutover

**Diterapkan.** `frontend/src/styles/theme.css` berisi token LakeSpace sejak
cutover di branch `feat/lakespace-redesign` (tahap Foundation). Tidak ada tema
lama, flag, atau mode lama/baru. Bagian 1 sampai 6 di bawah menjelaskan tema
LakeSpace sebagaimana ia berjalan di kode, dan gate A1 sampai A4 aktif.

Cutover adalah **satu perubahan**, bukan tema paralel:

1. Nilai `tokens.css` masuk ke `theme.css`. Nama variabel yang sudah dipakai
   komponen tetap, nilainya diarahkan ke token LakeSpace (bagian 2.1).
2. Prinsip, token, permukaan dan tipografi Nova diganti isi LakeSpace dalam <!-- rebrand-r8: keep -->
   perubahan yang sama. Gate A1 sampai A3 dipertahankan dan A4 ditambahkan.
3. Halaman dicocokkan ke layar desainnya lewat ID (`02h`, `D12b`, `P5`), dalam
   light dan dark, plus keadaan terbuka di `STATES.md`, per tahap di
   [rencana implementasi](docs/design/lakespace/IMPLEMENTATION_PLAN.md).

**Nama produk (keputusan pemilik, 2026-12-01).** Di UI produk bernama
**LakeSpace**, Studio menjadi **LakeStudio** dan asisten Neva menjadi <!-- rebrand-r8: keep -->
**Astro**. Item navigasi ke LakeStudio tetap berlabel "Studio" seperti di
frame; nama aplikasi di judul, wordmark dan docs adalah LakeStudio. Sejak
keputusan owner 4 Desember 2026, rename juga mencakup kode, paket, env var,
metrik, skema dan docs, bertahap per fase (AGENTS.md root, "Naming:
LakeSpace"). Yang tetap: path API dan route yang netral, nama database dan
skema StarRocks/PostgreSQL sampai cutover W5, ID opaque, serta alur StarRocks,
Ranger dan ACCOUNTADMIN.

---

## 1. Prinsip

1. **Satu arti, satu token.** Kalau dua tempat butuh makna yang sama, keduanya
   memakai token yang sama. Tidak ada nilai kembar yang dipilih per-komponen.
2. **Warna semantik, bukan warna tampilan.** Komponen menulis *perannya*
   (`text-muted-foreground`, `bg-selected`, `text-status-danger`), bukan
   *warnanya* (`text-emerald-600`). Palet mentah adalah keputusan tema.
3. **LakeSpace adalah satu-satunya tema.** Nilai datang dari
   `docs/design/lakespace/tokens.json`; `theme.css` menyalinnya. Kalau sebuah
   nilai tidak punya token, tanyakan dulu sebelum menambah token (bagian 2.7
   mencatat penyimpangan yang sudah disetujui). Jangan menambah sistem warna
   paralel.
4. **Setiap aturan punya alasan satu baris.** Kalau alasannya tidak muat dalam
   satu baris, keputusannya belum matang.

---

## 2. Token

Semua token didefinisikan di `frontend/src/styles/theme.css`, dipetakan ke
utility Tailwind lewat blok `@theme inline`. Tidak ada file lain yang boleh
mendefinisikan warna. Berkas itu punya tiga lapis:

1. Token LakeSpace dengan nama aslinya (`--bg-canvas`, `--text-muted`,
   `--accent-lake`, `--status-danger-bg`, `--tile-teal`, …) untuk light di
   `:root, .light` dan untuk dark di `.dark`.
2. Nama peran yang dipakai komponen (`--background`, `--card`, `--primary`,
   …), diarahkan ke token di atas. Blok ini dideklarasikan di
   `:root, .light, .dark`, jadi wilayah bersarang `.light` atau `.dark`
   (laporan dashboard, probe Monaco) menghitung ulang terhadap tokennya
   sendiri, bukan mewarisi nilai halaman.
3. `@theme inline`: utility Tailwind, skala tipe, radius dan bayangan.

### 2.1 Peta variabel

| Variabel | Token LakeSpace | Dipakai untuk |
|---|---|---|
| `--background`, `--sidebar` | `bg/canvas` | Kanvas abu-abu di belakang sidebar dan top bar |
| `--card`, `--popover`, `--surface-2`, `--surface-3` | `bg/surface` | Permukaan konten putih, kartu, popover, dialog |
| `--surface-1` | `bg/subtle` | Hover baris, panel workspace |
| `--muted`, `--secondary` | `bg/muted` | Isi teredam, segmen tidak aktif |
| `--sidebar-accent` | `bg/emphasis` | Hover item navigasi |
| `--accent` | `bg/selected` | Baris terpilih, tint baris editor |
| `--foreground`, `--card-foreground`, `--popover-foreground` | `text/primary` | Konten: nama, nilai, sel |
| `--ink-secondary`, `--sidebar-foreground` | `text/secondary` | Deskripsi, item nav dan tab tidak aktif |
| `--muted-foreground` | `text/muted` | Metadata: header tabel, caption, waktu, placeholder |
| `--border`, `--surface-border` | `border/default` | Kartu |
| `--input` | `border/strong` | Input |
| `--sidebar-border` | `border/shell` | Tepi shell, kontrol top bar |
| `--primary`, `--primary-hover` | `action/primary`, `action/primary-hover` | Tombol primer (Lake) |
| `--brand`, `--ring`, `--viz-highlight`, `--accent-foreground` | `accent/lake` | Tautan, focus ring, ikon nav aktif, seri utama |
| `--primary-foreground`, `--brand-foreground` | putih | Label di atas Lake (dark memakai `#2A6CD6` agar putih tetap di atas 4.5:1) |
| `--tooltip-neutral` | `ink` | Tooltip |
| `--destructive`, `--danger` | `status/danger` | Hapus, error |
| `--success(-strong)`, `--warning(-strong)`, `--info(-strong)` | `status/*` | Titik dan label status |
| `--chart-1` … `--chart-7` | `chart/1` … `chart/7` | Seri data |
| `--code-keyword/string/number/comment` | `code/*` | Sintaks |
| `--editor-selection` | `diff/added-strong` | Seleksi teks Monaco |

Utility peran LakeSpace yang baru: `bg-canvas`, `bg-surface`, `bg-subtle`,
`bg-emphasis`, `bg-selected`, `border-shell`, `border-divider`
(`border/subtle`, pemisah baris), `text-disabled`, `text-lake`, `bg-ink`,
`text-status-*`/`bg-status-*-bg`, `text-tile-*`/`bg-tile-*-bg` dan
`bg-diff-added-strong`/`bg-diff-removed-strong`.

### 2.2 Warna status

Status selalu **titik 6px plus label** di atas latar lembutnya
(`--status-*-bg`); warna tidak pernah satu-satunya sinyal (RULES.md §4, §9).
Lima nada: success, warning, danger, info, neutral. Keadaan sebuah record
dipetakan ke nada di `statusTone()` (`components/ui/status-tone.ts`), bukan
diwarnai per layar. Ikon tile memakai enam tint `--tile-*` (lake, green,
amber, rose, teal, slate) untuk membedakan kategori, bukan keadaan.

### 2.3 Permukaan

Shell tenang dan datar: satu kanvas, tanpa gradien, tanpa glass (RULES.md §5).

| Lapisan | Token | Aturan |
|---|---|---|
| Kanvas | `--background` (`bg/canvas`) | Di belakang sidebar (212px) dan top bar (44px); keduanya tanpa panel, border atau blur |
| Permukaan konten | `--card`, radius 12 (`rounded-2xl`), border `border/shell`, `--shadow-surface` | Satu per layar; inspector adalah kolom kanan di dalamnya |
| Kartu dan baris list | `--card`, radius 12 (`rounded-xl`), border `--border`, tanpa bayangan | Di dalam permukaan |
| Lapisan mengambang | popover `--shadow-popover`, dialog `--shadow-dialog` di atas `--scrim-dialog` | Hanya ini yang punya bayangan |

Radius Tailwind mengikuti peran (RULES.md §6, `SPEC.md`): `rounded-xs` 4
(checkbox, bar kecil), `rounded-sm` 6 (chip, kbd, baris menu), `rounded-md` 8
(tombol, input, tab), `rounded-lg` 10 (menu, popover, callout), `rounded-xl`
12 (kartu, baris list), `rounded-2xl` 12 (permukaan konten), `rounded-3xl` 14
(dialog, drawer). Pil nav dan kontrol top bar memakai
`rounded-(--radius-nav)` (7).

Pemisah baris memakai `border/subtle` (`border-divider`), kartu `border/default`,
input `border/strong`, tepi shell `border/shell`. Opacity pada token permukaan
(`bg-card/60`, `border-border/70`) tetap dilarang. Glass shell lama
(`--shell-backdrop`, `--sidebar-navigation-*`) sudah dihapus;
`theme-contrast.test.ts` memastikan ia tidak kembali.

**Dark mode** (RULES.md §5a) adalah set token yang berganti di `.dark`;
komponen tidak memilih warna dark sendiri. Kedalaman datang dari tingkat
permukaan dan border 1px, bukan bayangan (`--shadow-surface: none`). Laporan
dashboard dan konten pengguna mempertahankan warnanya: wilayah ber-class
`.light` tetap terang di dalam halaman gelap.

### 2.4 Tipografi

**Geist** untuk semua teks UI dan **Geist Mono** hanya untuk kode, SQL dan
identifier, keduanya di-host sendiri dari `frontend/public/fonts/` (lisensi
OFL di `LICENSE-Geist`) dan didefinisikan di `fonts.css`. Hanya dua bobot yang
ada: **Regular 400** dan **Medium 500**. `font-semibold`, `font-bold` dan
`font-heading` di-map ke 500, dan gate A4 menolak kelas-kelas itu di kode baru.

Skala Tailwind diarahkan ke skala LakeSpace (RULES.md §3), jadi tidak ada teks
di bawah 11px dan body 12px:

| Kelas Tailwind | Ukuran / line height | Gaya LakeSpace |
|---|---|---|
| `text-xs` | 11 / 14 | Caption |
| `text-sm` (default body) | 12 / 18 | Body |
| `text-base` | 13 / 21 | Body/Prose, Title/Section |
| `text-lg` | 16 / 24 | Title/Page |
| `text-xl` | 20 / 28 | Title/Document, Figure/Large |
| `text-2xl` | 22 / 28 | Display/Small |
| `text-3xl` | 28 / 34 | Display |
| `text-4xl` | 36 / 40 | Display/Large |

Setiap gaya juga punya utility sendiri dengan nama dari `tokens.css`:
`type-title-document`, `type-title-page`, `type-title-section`, `type-body`,
`type-body-medium`, `type-body-prose`, `type-caption`, `type-caption-medium`,
`type-figure-large`, `type-figure-small`, `type-mono`, `type-display-large`,
`type-display`, `type-display-small`, `type-reading-lead`, `type-reading`,
`type-reading-medium`. Display dan Reading hanya untuk permukaan baca (News,
dokumen panjang, judul mobile). `type-unit` (satuan angka) dan `viz-numerals`
(angka tabular) tetap ada.

- Sentence case di mana-mana; tidak ada label huruf besar atau letter spacing
  positif. Judul boleh memakai tracking negatif dari skala.
- Satu elemen Medium per baris: nama atau judulnya.
- Editor SQL dan sel notebook memakai Geist Mono 11/18; sintaks dibedakan
  warna, tanpa tebal atau miring.

### 2.5 Grafik

`--chart-1` sampai `--chart-7` adalah seri LakeSpace dalam urutan gambar:
Lake, amber, hijau, cyan, magenta, merah, lalu abu-abu `--chart-7` untuk
"Other" (selalu berlabel). Grafik dengan lebih dari enam seri berwarna memakai
`--chart-8` (`tile/slate`) dan `--chart-9` (`tile/amber` di light, `accent/lake-strong`
di dark; amber tile dark sama dengan `chart/2`). Konsumen memakai urutan apa
adanya. Dua seri mana pun berjarak lebih dari 0,08 di OKLab, dan setiap seri
berwarna lolos 3:1 terhadap `--card` di kedua tema (`theme-contrast.test.ts`).

`--chart-tone-1..6` adalah ramp satu warna dari Lake, terkuat lebih dulu:
`accent/lake-strong`, `accent/lake`, dua campuran `color-mix` Lake ke
permukaan, `diff/added-strong`, `accent/lake-subtle`. Grafik yang butuh warna
konkret membacanya lewat `readToken` di `src/lib/read-token.ts`; pembaca itu
juga menghitung token `color-mix(...)` menjadi hex.

### 2.6 Permukaan analitik

| Token | Arti |
|---|---|
| `--viz-mark` (`text/muted`) | Isi mark data netral |
| `--viz-line` (`text/secondary`) | Garis dan titik data |
| `--viz-highlight` (`accent/lake`) | Satu mark yang dibicarakan jawaban |
| `--viz-reference` (`text/muted`) | Garis referensi |
| `--viz-grid` (`border/subtle`), `--viz-axis` (`border/strong`) | Gridline dan garis nol |
| `--pill-discrete*`, `--pill-continuous*` | Pill shelf: tile Lake dan tile teal |

Label tick dan sumbu memakai Caption muted; judul grafik Body/Medium dengan
subjudul Caption (RULES.md §10, chart view).

### 2.7 Penyimpangan dari `tokens.json` yang disetujui

Gate kontras (B4) tidak dilonggarkan. Tiga nilai token gagal AA di tema
terang, jadi `theme.css` memakai warna lolos terdekat dengan hue yang sama
(keputusan pemilik, 2026-12-01, opsi A, final). Ini dicatat sebagai
ketidaksepakatan desain untuk desainer, yang diminta mengadopsinya di
`tokens.json`.

| Token | `tokens.json` | `theme.css` | Alasan |
|---|---|---|---|
| `status/danger` (light) | `#DC2626` | `#D12121` | Label Danger di atas `status/danger-bg` hanya 4.38:1 |
| `chart/2` (light) | `#F59E0B` | `#D97706` | 2.15:1 terhadap permukaan putih; seri butuh 3:1 |
| `chart/4` (light) | `#0EA5B7` | `#0E9AAB` | 2.96:1 terhadap permukaan putih |

Token tanpa padanan di LakeSpace dipetakan ke token terdekat (keputusan D5):
`--chart-8/9`, ramp tone, `--code-function/type/attr`, `--search-highlight`,
`--tool-*`, `--pill-*`. Daftarnya ada di rencana implementasi bagian 2a.

### 2.8 Penyimpangan komponen dari desain

Audit frontend atas masukan pemilik (2026-12-12) mengubah ukuran yang terasa
salah walau sesuai SPEC. Desainer diminta mengadopsinya di generator.

| Tempat | Desain | Frontend | Alasan |
|---|---|---|---|
| Field di kartu Sign in (frame 00) | 28 | 32 | Sama tinggi dengan tombol Sign in 32 di bawahnya; field lebih pendek dari tombolnya terlihat tidak sejajar |
| Tombol Reload di header Connections (frame 05) | Tidak digambar | Icon button 26 (bukan 22) | Berdiri di samping tombol New connection 26; ikon 22 di sebelahnya terlihat turun dan tidak sejajar |
| Aksi empty state Connections, Stages, Functions dan stage kosong | Satu aksi (pola empty state) | Secondary, bukan Primary | Header sudah memegang satu-satunya tombol Primary di view itu (RULES §4); dua tombol biru dengan label sama terasa hasil generator |
| Panel results Workspaces dan drawer run history Tasks (02, 09b) | Statis | Tanpa animasi tinggi 200 ms | Sama dengan sidebar: panel yang meluncur terbaca sebagai dekorasi, frame menggambarnya statis |
| Chevron pohon Workspaces dan Database Explorer | Statis | Tanpa animasi rotasi 200 ms | Sama dengan chevron sidebar |
| Grafik kolom/bar satu seri di Results chart (02h) | Lebar bar 14 | Maksimal 30 bila hanya satu seri | 14 adalah lebar bar berkelompok (dua seri); satu seri dengan sedikit kategori tampil seperti jarum |
| Kartu Storage and writes (04) tanpa tulisan | Selalu grafik batang | Teks "No rows written in the last 30 days." | Tiga puluh batang 2 px tampil seperti garis putus-putus, bukan "tidak ada tulisan" |
| LakeStudio · tombol New chat di sidebar (SPEC "LakeStudio · Studio sidebar") | 30, radius 8, padding 8 | 26, radius 7, padding 7 + border 1 | Sama tinggi dengan item nav 26 di bawahnya; ikon dan label sekarang satu kolom dengan News, Dashboards dan seterusnya |
| LakeStudio · baris Role di menu akun (L11) | 32 | 28 | Sama dengan Appearance, Memory dan Sign out di menu yang sama (menu item 28) |
| Dashboards · bintang favorit di kartu dan header (D1, D2) | 24, radius 6 | 22, radius 8 | Sama tinggi dan sudut dengan tombol ikon ghost 22 (⋯, Refresh, Comments) yang berdiri di sebelahnya |
| LakeStudio · My files kosong (F1b) | Start a chat tombol primary, Upload primary di header | Start a chat secondary | Satu tombol primary per tampilan (RULES §4); Upload di header tetap primary |
| AI Search · pemilih index dan tombol Search di bar pencarian (17) | Select 28 + tombol Primary sm 22 | Keduanya 26 (tombol outline md dengan teks Regular, tombol Primary md) | Dua kontrol berdampingan dengan tinggi berbeda terlihat tidak sejajar di dalam bar 44 |
| AI Providers · Save di Default assistant model dan Save key di Web search key (60) | Select/field 28 + tombol Secondary 26; Save key Primary | Tombol 28 (size lg); Save key Secondary | Sama tinggi dengan field di sebelahnya; Add provider di header tetap satu-satunya Primary (RULES §4) |
| Agents · empty state daftar agen | Satu aksi | Browse templates (Secondary) | New agent di header sudah Primary; aksi kosong menawarkan jalan lain, bukan label kembar |
| Kartu pilihan terpilih (New agent "Answers as", Templates) (10a, 10b) | Border lake lebih tebal | Border 1 lake + bg/selected | Border 1,5 membuat kartu terpilih 1 px lebih tinggi dari kartu di sebelahnya |
| Build Semantic View (halaman builder, tidak digambar) | Tidak digambar | PageHeader bersama, tanpa kartu langkah, Add table Secondary 28, impor definisi Secondary "Import as draft" | Kartu langkah mengulang judul bernomor di bawahnya, dan tiga tombol Primary di satu halaman |
| ML Models · Aliases kosong (20, tab Aliases) | Satu aksi (pola empty state) | Tanpa aksi; New alias hanya di toolbar | Toolbar tepat di atasnya sudah memegang New alias; dua tombol berlabel sama di satu layar terasa hasil generator |
| Business Ontology · kanvas kosong (16) | Tidak digambar | Empty state dengan aksi Secondary "Open the list" | Teks lama menyuruh membuka List, padahal toolbar dengan Graph/List tidak tampil saat kanvas kosong; New concept di header tetap satu-satunya Primary |
| Business Ontology · tampilan List: Published/Latest approved dan status Proposals (tidak digambar) | Tidak digambar | Segmented 26 (segmen 22) dengan jumlah, bukan baris tab kedua bergaris bawah | Dua baris tab bertumpuk terbaca sebagai navigasi ganda; RULES §9 memakai segmented filter untuk penyaring dengan jumlah |
| Business Ontology · aksi tab Checks, Derived, Evaluation, Domains dan empty state Concepts (tidak digambar) | Tidak digambar | Suggest names, Propose to stewards, Compile now, Run with ontology, New domain dan Propose a concept Secondary; empty state Domains tanpa aksi kembar | New concept di header adalah satu-satunya Primary per tampilan (RULES §4) |
| Business Ontology · Prepare a release dan Export as OSI di tab Releases (tidak digambar) | Tombol 26 | 28 (size lg) | Berdiri sejajar di samping field Release note 28; tombol 26 di sebelahnya terlihat turun |
| Data Access · tombol Check di Check access (44a) | Primary 26 | Secondary 28 (size lg) | New rule di header tetap satu-satunya Primary (RULES §4); Check berdiri di baris field 28 sehingga sama tinggi |
| Data Access · inspector aturan non-mask (44) | Tab Rule dan Preview | Tanpa strip tab bila hanya ada Rule; garis bawah header tetap | Satu tab yang tidak mengganti apa pun terbaca sebagai hiasan |
| AI Monitoring · tanpa aktivitas (50) | Tidak digambar | Satu empty state; kartu angka 0 dan panel kosong tidak tampil; filter Source/Model/User di atas konten, select 26 | Lima empty state bertumpuk dan deretan kartu 0 terasa hasil generator; kontrol satu baris sama tinggi dengan tombol 26 |
| Role detail · Nested roles tanpa nesting (43b) | Diagram rantai | Diagram tidak tampil bila hanya ada role ini | Rantai satu kotak tidak menjelaskan apa pun; tabel di bawahnya sudah menyatakan belum ada nesting |
| Production Health · temuan Review di Readiness audit (54) | Callout per temuan | Satu kartu "Check these separately" berisi baris polos; Pass/Needs change/Blocked tetap callout | Sepuluh callout biru bertumpuk menenggelamkan temuan yang benar-benar perlu tindakan |
| Cluster Monitor · baris layanan sehat (53) | Teks status dari layanan | Kalimat polos per layanan ("Ready for queries", "N ready"); pesan layanan hanya tampil saat tidak sehat | Pesan layanan menyebut internal (Redis, PING, leader lease) yang tidak boleh tampil di UI (RULES §11) |
| Home · kartu angka yang tidak dicatat engine (01, Rows scanned) | Angka dengan footer jendela waktu ("Last 24 hours") | "—" dengan footer "Not recorded" | Engine tidak mencatat rows scanned untuk setiap pernyataan; footer jendela waktu di bawah tanda pisah terbaca seperti nol, padahal nilainya memang tidak ada |
| Home · kartu Query volume, Pinned, Activity dan Recent work gagal dimuat (tidak digambar) | Pola error frame 83 dengan Try again dan Production Health | Kartu error frame 83 dengan Try again saja, tanpa tautan Production Health | Kartu Home kecil dan dipakai semua role; Production Health hanya bisa dibuka admin, jadi tautannya menjadi jalan buntu bagi role lain. Teks lama ("could not be loaded" sebagai caption abu-abu, atau ajakan Pin saat pin gagal dimuat) tidak membedakan gagal dari kosong |
| Docs · tombol Search docs di Compact (70, tidak digambar untuk ponsel) | Search field 26 berbingkai | Tombol ikon 44 tanpa bingkai, ikon 20 | Sama dengan tombol Search di top bar aplikasi pada Compact dan tombol menu di sebelahnya; kotak putih 44 di tepi layar terlihat terpotong |
| Database Explorer · grup pohon yang dibuka (04) | Statis | Tanpa animasi slideDown 200 ms saat grup membuka/menutup | Sama dengan chevron pohon: konten yang meluncur turun terbaca sebagai dekorasi, frame menggambarnya statis |
| AI Search · Indexes kosong (17) | Satu aksi (pola empty state) | Empty state tanpa aksi, tanpa tabel berheader; New index hanya di header | Tombol New index di header sudah satu-satunya Primary (RULES §4); tabel berheader dengan satu baris keterangan terbaca seperti tabel rusak |
| Workspaces · header Query history (02h) | Hanya tombol collapse "—" | Tanpa tombol tutup "×"; menyembunyikan panel pindah ke File menu (Hide query history / Show query history) | Frame hanya menggambar "—"; tutup tetap tersedia karena frame 02n/02o menggambar keadaan tertutup |
| Active queries · lama berjalan di bawah satu detik (51e) | Tidak digambar | "Under 1 s" | Server menghitung detik bulat; "0 ms" atau "0 s" terbaca seolah kueri tidak berjalan |
| Queries · Autopilot, statistik kartu saran (51c) | Runs affected · 7 d, CPU time saved, Extra storage / Data scanned saved | Runs · 14 d, Median time, lalu Measured gain bila eksperimen sandbox mengukurnya (selain itu Last run); tanpa catatan family: Tables affected, Evidence, Proposed | Jumlah run dan waktu diambil dari baseline family, yang jendelanya 14 hari (bukan 7); tidak ada catatan yang menyimpan waktu CPU, penyimpanan atau data yang dipindai per query, jadi ketiganya tidak ditampilkan; angka tebakan tidak boleh tampil sebagai fakta |
| Queries · Autopilot, kotak SQL di kartu saran (51c) | Kartu pertama menampilkan pernyataan CREATE MATERIALIZED VIEW | Kotak SQL berisi query family yang dinormalisasi (`canonical`, sama seperti di Families), hanya bila tercatat; bukan pernyataan perubahannya | Pernyataan perubahan baru dibuat saat eksperimen dan tidak disimpan di saran. Gateway kini mengembalikan teks normalisasi (setiap literal diganti placeholder bertipe seperti `?number`); family yang tercatat sebelum perubahan ini belum punya teks, jadi kotaknya muncul setelah query itu berjalan lagi |
| Queries · Autopilot, aksi Send to priya (51c) | Secondary "Send to priya" langsung di kartu; dialog dan keadaan sesudahnya tidak digambar | Tombol yang sama untuk ACCOUNTADMIN pada saran terbuka milik orang lain, dengan dialog konfirmasi (pola 51e, catatan Audit) lalu teks "Sent to priya" menggantikan tombolnya | Kiriman tidak bisa ditarik kembali dan muncul di notifikasi penerimanya; RULES §9a meminta konfirmasi. Satu saran dikirim satu kali |
| Queries · Autopilot, bagian Workload di bawah saran (51c) | Tidak digambar | Bagian Workload (mode, versi policy, Overview, Families, Regressions, Experiments, Activity) dengan Refresh dan Policies di kanan judulnya | Frame hanya menggambar saran; kemampuan halaman lama tetap ada tanpa menambah tombol di header frame |
| Queries · Autopilot, konfirmasi Dismiss dan Apply (51c) | Dismiss langsung di kartu; dialog tidak digambar | Dialog konfirmasi (pola 51e: tile, Cancel Ghost, aksi Primary, catatan Audit) sebelum Dismiss suggestion dan Apply change | Saran yang di-dismiss tidak bisa dibuka lagi dan apply mengubah tabel; RULES §9a meminta konfirmasi untuk aksi yang tidak bisa dibatalkan |
| Queries · Autopilot, kartu saran di Compact (51c) | Tidak digambar | Statistik dua kolom, judul boleh dua baris, aksi rata kanan di baris sendiri | Tiga statistik 160 px tidak muat di 390 px; halaman tidak boleh bergulir ke samping (RULES §5b) |
| Item aktif di sidebar, rail ikon dan rail berlabel (utama dan LakeStudio) | Pill putih (rail berlabel 52 × 30 radius 15 dengan border; nav item putih dengan bayangan) | Garis lake 3 px di tepi kiri dan isian `bg-emphasis` tanpa bayangan; rail berlabel memakai kotak ikon 32 px radius 8 | Pemilik, 2026-12-12: pill putih terasa aneh; mengikuti contoh garis aksen yang dia berikan |
| Header Semantic Views (14) | Ask Astro dan New view | Import Ossie YAML pindah ke menu ⋯ di header | Header mengikuti frame; impor tetap tersedia |
| Toolbar Concepts di Business Ontology (16) | Satu aksi New concept | Tombol sekunder "Propose a metric" membuka dialog semua jenis konsep (metric, measure, unit, grain) | New concept (16a) hanya entitas bisnis; fitur metric tidak dihapus, labelnya dibedakan |
| Scrim dialog | `scrim/dialog` rgba(15,23,42,0.28) | Sama (sebelumnya tema memakai rgba(24,24,27,0.28)) | Tema disamakan dengan token |

---

## 3. Aturan yang ditegakkan (gate)

Gate berjalan di `frontend/eslint.config.js` dan **gagal sebagai `error`**, bukan
warning. CI tidak hijau sampai pelanggaran dihapus.

### A1. Palet mentah dilarang di `frontend/src/features/**`

Kelas Tailwind dari keluarga palet baku (`red`, `orange`, `amber`, `green`,
`emerald`, `teal`, `sky`, `blue`, `violet`, `slate`, dan seterusnya) dengan
tingkat `50` sampai `950` dilarang di `features/**`. Contoh yang gagal:
`bg-emerald-600`, `text-amber-500`, `border-sky-300`.

Yang benar: `bg-success`, `text-warning-strong`, `border-destructive`.

**Kenapa hanya `features/**`.** `components/ui/**` adalah lapisan primitif yang
memang merangkai token; membatasinya di sana akan memaksa setiap primitif punya
token sendiri sebelum tokennya ada. Batasnya ditegakkan di lapisan fitur lebih
dulu, tempat 44 + 37 + 31 kemunculan pelanggaran berada. Perluasan ke `ui/**`
adalah keputusan terpisah setelah token terbukti cukup.

**Lingkup efektifnya, supaya tidak salah dibaca.** A1 (`semantic-tokens-features`)
hanya berjalan di `src/features/**` — kelas palet mentah di `components/ui/**`
atau `src/lib/**` **tidak** dilaporkan A1. Yang berlaku di seluruh `src/**` adalah
A2 dan A3: aturan `lakespace/semantic-tokens` memasang `HEX_PATTERN` +
`STORAGE_VENDOR_PATTERN` tanpa batas direktori, jadi hex dan nama vendor storage
tetap dilarang di `components/ui/**` sekalipun A1 tidak menyentuhnya.

### A2. Hex literal dilarang di `frontend/src/**` kecuali `theme.css`

Literal `#rrggbb` dan `#rgb` dilarang di seluruh `src/**`, kecuali
`src/styles/theme.css` (tempat token didefinisikan) dan nilai monaco yang
memang bukan CSS.

#### Pengecualian: fallback pembaca token

Hex **diizinkan** kalau ia adalah argumen ke-N (N > 0) dari pemanggilan fungsi
yang namanya cocok `/^read[A-Za-z]*Token$/` **dan** argumen pertamanya adalah
literal string yang diawali `--`:

```ts
readToken('--chart-1', '#2f6fb0')            // boleh
readColorToken('--x', 'y', '#1f2937')        // boleh
readToken(someVar, '#1f2937')                // dilarang, argumen pertama bukan literal
readToken('chart-1', '#2f6fb0')              // dilarang, bukan custom property
cn('bg-emerald-600', '#1f2937')              // dilarang
`text-[#2f6fb0]`                             // dilarang
'#2f6fb0'                                    // dilarang
```

**Kenapa pengecualian ini ada.** `recharts` menerima warna sebagai nilai
konkret, bukan kelas Tailwind, dan `getComputedStyle` tidak ada di server. Jadi
fungsi pembaca token **wajib** punya fallback, dan fallback itu wajar berupa
hex. Tanpa pengecualian, aturan ini menghukum kode yang benar.

**Kenapa berbasis bentuk kode, bukan path berkas.** Pengecualian per-berkas
(`*/chart-colors.ts`) akan membuat seluruh berkas jadi zona bebas: hex sloppy di
`className` bisa bersembunyi di dalamnya. Membatasi ke posisi sintaksis yang
sempit membuat hex hanya sah di dalam pembacaan token, dan tidak bisa dipakai
untuk hal lain.

#### Jangan pakai `hsl(var(--token))`

Ini justru kelas bug yang aturan ini ada untuk mencegah. Token di `theme.css`
bernilai `oklch(...)` atau hex, **bukan** triplet HSL. Jadi:

```ts
// RUSAK. hsl(oklch(...)) bukan CSS yang valid, deklarasinya diabaikan
// diam-diam dan warna jatuh ke nilai awal SVG.
fill: 'hsl(var(--muted-foreground))'
```

Ada 11 situs pola ini di `workspaces/index.tsx` (10) dan `sidebar.tsx` (1),
semuanya bug laten. Yang benar adalah membaca token lewat `readToken` seperti di
atas, atau memakai `var(--token)` langsung di CSS, bukan dibungkus `hsl()`.

Catatan penting: gate A2 **tidak** menangkap `hsl(var(--x))` karena tidak ada
hex di dalamnya. Aturan ini tidak bisa menyelamatkanmu dari pola itu, jadi ini
larangan yang harus dipegang manusia, bukan mesin.

Saat ini ada 107 hex di `features/`, 43 di antaranya di dalam SVG ilustrasi
`sign-in-visual.tsx`, 28 di tema Monaco `workspaces/index.tsx`, dan 12 di
`users/index.tsx`. Semuanya masuk daftar hutang yang dibersihkan per grup.

### A3. `s3://` dan nama vendor storage dilarang di seluruh `src/**`

Menyusul `AGENTS.md` aturan #1, frontend adalah storage-provider agnostic.
Tidak boleh ada `s3://`, `minio`, `gs://`, `azure`, atau `gcs` di UI, state,
maupun komentar yang dirender.

### A4. Skala tipe LakeSpace di seluruh `src/**`

Aturan `lakespace/type-scale` menolak kelas yang melanggar RULES.md §1–3 di semua
berkas `src/**`, dengan prefix varian apa pun:

- bobot di atas Medium: `font-semibold`, `font-bold`, `font-extrabold`, `font-black`;
- label huruf besar dan renggang: `uppercase`, `tracking-wide`, `tracking-wider`,
  `tracking-widest`, `tracking-[0.12em]` (tracking negatif untuk judul boleh);
- teks di bawah 11px: `text-[10px]`, `text-[9.5px]`, dan seterusnya.

Yang benar: `font-medium` untuk judul, nama baris, tombol dan tab aktif;
sentence case; `text-xs` (11px) sebagai ukuran terkecil. A4 mendarat bersama
cutover dengan **semua pelanggaran sudah diperbaiki**, jadi ia tidak punya
baseline dan berlaku untuk setiap berkas, termasuk yang ada di baseline A1/A2.
Bobot di objek gaya (`fontWeight: 600` untuk ECharts atau Recharts) juga
memakai 500; gate tidak membaca angka, jadi itu dipegang review.

### Baseline hutang lama

Gate ini mendarat di atas repo yang sudah punya 269 pelanggaran (katalog S1-S15
dari audit Fase A). Kalau gate langsung menolak semuanya, PR ini tidak bisa
hijau dan tidak ada yang bisa merge, jadi hutang itu dicatat sekali di
`frontend/eslint.design-system-baseline.json`.

Aturannya:

- Berkas di daftar baseline **dilewati** oleh gate. 22 berkas terdaftar.
- Semua berkas lain **gagal** saat melanggar, tanpa pengecualian.
- **Daftar ini tidak boleh ditambah.** Satu-satunya arah perubahan adalah
  menghapus entri saat grup refactor pemiliknya selesai. Menambah entri berarti
  melemahkan gate, dan itu butuh keputusan eksplisit pemilik desain.
- `src/components/layout/app-title.tsx` sudah dihapus dari daftar di PR ini
  karena pelanggarannya (S4) sudah diperbaiki.

### Cara menjalankan

```
cd frontend
pnpm lint
```

Pelanggaran baru muncul sebagai `error` dengan nama aturan `lakespace/semantic-tokens`,
`lakespace/semantic-tokens-features` atau `lakespace/type-scale`, dan pesannya menyebut
pasal di dokumen ini. (Prefix `lakespace/` adalah nama plugin di kode.)

#### Nilai yang dirakit dari literal

Gate tidak hanya memeriksa node `Literal` dan `TemplateElement`. Nilai yang
dipecah dan disatukan kembali tetap harus terlihat, jadi gate juga
merekonstruksi string dari sintaksis saat bisa diketahui sepenuhnya:

```ts
'bg-' + 'emerald-600'                 // dilarang
['bg', 'emerald', '600'].join('-')    // dilarang
'#' + '2f6fb0'                        // dilarang
`${'#'}2f6fb0`                        // dilarang
```

Rekonstruksinya konservatif: begitu satu operand tidak diketahui dari sintaksis
(sebuah `Identifier`, pemanggilan fungsi, akses properti), tidak ada nilai yang
dihasilkan dan tidak ada yang dilaporkan. Karena itu `(x) => 'p-2 ' + x` dan
`` (n) => `${n} p-2` `` tidak pernah false-positive. Binding yang tidak diketahui
juga **tidak** diperlakukan sebagai string kosong — literal palet yang mengalir
ke dalam template tetap tertangkap di tempat ia ditulis.

#### Test

Dua lapis, dan keduanya harus hijau:

- `src/lib/design-system-gate.test.ts` — sembilan kasus predikat pengecualian A2
  terhadap bentuk AST.
- `src/lib/design-system-gate.rule.test.ts` — plugin asli, termasuk A4, dijalankan lewat
  `Linter.verify` in-process, jadi perilaku rule-nya benar-benar diuji, bukan
  direkonstruksi ulang oleh test. Berkas ini berjalan di project vitest `node`
  (ESLint butuh built-in Node yang tidak bisa di-resolve runner browser).

`pnpm lint` terhadap berkas nyata tetap pemeriksaan terakhir.

### Urutan merge PR design system

`theme.css` berubah di lebih dari satu PR, jadi urutannya mengikat:

1. `grup-1-design-system` (aturan, token, gate)
2. `grup-2-semantic-primitives` (lima primitif)
3. `grup-3-monitoring-adoption` (adopsi di enam halaman monitoring)

PR berikutnya bergantung pada token yang mendarat di PR sebelumnya. Rebase PR
lanjutan tanpa mendahulukan yang sebelumnya akan membawa `theme.css` yang
mengasumsikan keadaan yang belum ada.

---

## 4. Aturan yang belum punya gate

Aturan berikut mengikat dan ditinjau manual sampai tokennya cukup matang untuk
ditegakkan otomatis. Setiap grup refactor yang menyentuh area terkait wajib
mematuhinya.

### B1. Satu ikon, satu arti

`Sparkles`, `Wand2`, dan `Bot` saat ini dipakai di 14 lokasi sebagai ikon fitur
LLM dan ML sekaligus. Ikon fitur harus punya arti tunggal. Sampai bahasa visual
ML dan LLM diputuskan, ikon ini **tidak boleh ditambah ke lokasi baru**, dan
lokasi lama dipindahkan ke ikon yang benar saat grup halamannya dikerjakan.

### B2. Setiap data view punya tiga keadaan

Setiap tampilan data wajib punya keadaan kosong, memuat, dan error. Keadaan
kosong menyebut sebab dan langkah berikutnya, bukan hanya "No data". Keadaan
memuat memakai primitif `LoadingOverlay` yang akan dibangun di Grup 2, bukan
animasi ad-hoc per halaman.

Primitif untuk tiga keadaan ini ada di `src/components/ui/`:

| Primitif | Untuk | Jangan dipakai untuk |
|---|---|---|
| `StatusBadge` | Satu keadaan berlabel: sukses, peringatan, info, gagal, netral | Angka atau metrik, itu `MetricCard` |
| `EmptyState` | Daftar/tabel kosong, dengan sebab dan aksi | Error muat data, pakai `variant='error'` |
| `PageHeader` | Judul halaman plus deskripsi dan aksi level halaman | Judul section di dalam halaman |
| `MetricCard` | Satu angka yang menjawab satu pertanyaan, dengan bobot hierarki | Bulk angka tanpa keputusan, itu tabel |
| `LoadingOverlay` / `LoadingLines` / `RefreshBanner` | Muat pertama, muat daftar, refresh di atas data lama | Skeleton buatan sendiri |

`StatusBadge` hanya memakai token status (`--success-strong`,
`--warning-strong`, `--info-strong`, `--danger`), tidak pernah emerald/teal/sky
mentah. Keadaan sebuah record (Active, Verified, Published, Connected, Pending,
Failed, Deprecated, dan seterusnya) selalu ditampilkan dengan `StateBadge`, yang
mengambil warnanya dari `statusTone()` di `components/ui/status-tone.ts`:
keadaan baik dan hidup hijau (`success`), perlu perhatian kuning (`warning`),
gagal atau hilang merah (`danger`), dipensiunkan atau tidak dikenal netral.
Labelnya sentence case ("Active", bukan "ACTIVE"). Keadaan baru ditambahkan ke
peta itu, bukan diwarnai di layar masing-masing. `MetricCard` mewarnai ikon, tidak pernah angkanya: angka tetap
`--foreground` supaya netral dan terbaca.

### B3. Aksi yang terlihat harus punya perilaku

Kontrol yang dirender harus benar-benar berfungsi. Pengecualian tunggal adalah
kontrol `// TODO` dengan label "Coming soon" yang terlihat pengguna.

### B4. Kontras

Semua teks lolos WCAG AA: 4.5:1 untuk teks normal, 3:1 untuk teks 18px ke atas.
Garis batas dan ikon non-teks lolos 3:1 terhadap warna di sebelahnya. Rasio
dihitung, bukan diperkirakan.

**Warna aksi di LakeSpace.** Lake (`--primary` dan `--brand`, keduanya
`accent/lake`/`action/primary`) adalah satu-satunya aksen: tombol primer,
tautan, focus ring, seleksi, checkbox dan switch yang aktif, ikon nav aktif dan
seri grafik utama. Satu tombol primer per tampilan. Destructive tetap merah dan
jelas berbeda dari Lake.

- Fill aksi utama: `bg-primary text-primary-foreground`, hover `bg-primary-hover`.
- Tautan, tab/toggle aktif, seleksi, item tercentang, indikator progres:
  `text-brand`, `bg-selected`, `bg-brand text-brand-foreground`.
- Logo mark LakeSpace "Horizon" memakai `--logo-mark` (Lake, di dark `#5B9BFF`) tanpa tile;
  wordmark memakai `text-foreground`. Filosofi dan file aset ada di
  `frontend/public/images/BRAND.md`. Phoenix merah dan `--brand-mark` sudah tidak ada.
- `src/styles/theme-contrast.test.ts` mengukur dari stylesheet asli di kedua
  tema: teks utama, sekunder dan muted di kanvas, permukaan, subtle dan muted;
  label status di latar lembutnya; ikon tile; sintaks; label di atas Lake
  (4.5:1); focus ring dan setiap seri berwarna (3:1); jarak antar seri; dan
  tidak adanya glass shell.

---

## 5. Kosakata yang dilarang

| Dilarang | Diganti |
|---|---|
| `bg-emerald-600`, `text-blue-500` | `bg-status-success-bg text-status-success`, `text-lake` |
| `bg-card/60`, `border-border/70` | `bg-subtle`, `border-divider` |
| Hex warna di luar `theme.css` | Token peran (`bg-primary`, `text-brand`) |
| `font-semibold`, `font-bold`, `uppercase`, `tracking-wider`, `text-[10px]` | `font-medium`, sentence case, `text-xs` (A4) |
| Glass, gradien, glow, `backdrop-blur` di shell atau kartu | Kanvas datar, permukaan putih, border 1px |
| Bayangan pada kartu | Border 1px; bayangan hanya untuk popover dan dialog |
| `FILES('s3://...')` di UI | `SELECT * FROM @stage_name.data.csv` |
| Nama vendor storage di UI/state/log | Nama koneksi (`lakespace.yaml`) atau `@stage` |
| `text-primary`/`bg-primary` untuk keadaan aktif atau seleksi | `text-brand`, `bg-brand/10`, `bg-brand text-brand-foreground` |
| Ikon AI generik untuk segala arti | Satu ikon, satu arti (B1); agent memakai `brain-circuit` |
| Tanda seru, emoji, sparkles di copy | Bahasa biasa dan label persis (RULES.md §11) |

---

## 6. Status penerapan

Cutover LakeSpace berjalan per tahap di
[rencana implementasi](docs/design/lakespace/IMPLEMENTATION_PLAN.md): token,
font, skala tipe dan gate (Foundation) lebih dulu, lalu komponen dasar, shell,
penggantian nama, halaman per area, layout responsif dan LakeStudio. Gate A1
sampai A4 aktif penuh. Baseline A1/A2 hanya menyusut; A4 tidak punya baseline.
Halaman yang belum melewati tahap halamannya sudah memakai token dan tipe
LakeSpace, tetapi tata letaknya belum dicocokkan ke frame; log kecocokan frame
ada di rencana implementasi.
