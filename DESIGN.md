# DESIGN.md, Design System Nova

> Sumber kebenaran tunggal untuk warna, permukaan, dan ikon di frontend Nova.
> Setiap aturan di sini punya gate yang menjalankannya. Melanggar aturan yang
> punya gate berarti `pnpm lint` gagal, bukan sekadar catatan review.
>
> **Target: LakeSpace.** Sistem desain yang dituju adalah LakeSpace (bagian 0).
> Bagian 1 sampai 6 menjelaskan tema Nova yang **masih berjalan** sampai cutover.

---

## 0. LakeSpace: sistem desain target

LakeSpace adalah desain baru untuk seluruh frontend: Console (LakeSpace),
Studio (LakeStudio) dan asisten (Astro, sebelumnya Neva). Desainnya digambar di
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

**Belum diterapkan.** `frontend/src/styles/theme.css` masih berisi tema Nova
yang dijelaskan di bagian 1 sampai 6. Sampai cutover, bagian itu tetap berlaku
dan gate A1 sampai A3 tetap aktif. Cutover LakeSpace adalah satu-satunya jalan
mengganti tema itu; prinsip 3 di bagian 1 berlaku untuk semua perubahan lain.

Cutover adalah **satu perubahan**, bukan tema paralel:

1. Nilai `tokens.css` masuk ke `theme.css`. Nama variabel yang sudah dipakai
   komponen tetap, nilainya diarahkan ke token LakeSpace. Tidak ada flag atau
   mode lama/baru.
2. Prinsip 3 di bagian 1 serta bagian token, permukaan dan tipografi Nova diganti
   isi LakeSpace dalam perubahan yang sama. Gate A1 sampai A3 dipertahankan.
3. Halaman dicocokkan ke layar desainnya lewat ID (`02h`, `D12b`, `P5`), dalam
   light dan dark, plus keadaan terbuka di `STATES.md`.

Pemetaan awal variabel. PR cutover yang memastikan sisanya.

| Variabel Nova | Token LakeSpace |
| --- | --- |
| `--background` | `bg/canvas` |
| `--card`, `--popover`, `--surface-1` | `bg/surface` |
| `--surface-2`, `--surface-3` | `bg/subtle`, `bg/muted` |
| `--foreground`, `--card-foreground` | `text/primary` |
| `--muted`, `--secondary` | `bg/muted` |
| `--muted-foreground` | `text/muted` |
| `--accent` | `bg/selected` |
| `--border` / `--input` | `border/default` / `border/strong` |
| `--sidebar` | `bg/canvas` (shell tanpa panel) |
| `--primary`, `--ring` | `action/primary`, `accent/lake` |
| `--brand`, `--brand-foreground` | `accent/lake`, `text/inverse` (tema graphite di `main`: Lake menjadi satu-satunya aksen, jadi `--primary` dan `--brand` bertemu di Lake) |
| `--brand-mark`, `--brand-mark-accent` | Diganti logo LakeSpace (`ink`); phoenix dan merahnya hilang bersama logo Nova |
| `--primary-foreground` | `text/inverse` |
| `--destructive`, `--danger` | `status/danger` |
| `--success-strong`, `--warning-strong`, `--info-strong` | `status/success`, `status/warning`, `status/info` |
| `--chart-1` … `--chart-7` | `chart/1` … `chart/7` |
| `--code-*` | `code/*` |
| `--font-sans`, `--font-mono` | Geist, Geist Mono |
| `--weight-medium`, `--weight-semibold` | 500, 500 (tidak ada 600) |

Mengganti nama produk di UI (Nova → LakeSpace, Neva → Astro) adalah keputusan
terpisah dari pemilik repo; cutover warna dan tipe tidak otomatis mengganti nama.

---

## 1. Prinsip

1. **Satu arti, satu token.** Kalau dua tempat butuh makna yang sama, keduanya
   memakai token yang sama. Tidak ada nilai kembar yang dipilih per-komponen.
2. **Warna semantik, bukan warna tampilan.** Komponen menulis *perannya*
   (`text-success`), bukan *warnanya* (`text-emerald-600`). Palet mentah adalah
   keputusan tema, bukan keputusan komponen.
3. **Bangun di atas `theme.css`.** Token sudah ada dan sudah berkarakter:
   `--primary` graphite netral untuk aksi, `--brand` biru-baja untuk semua
   keadaan interaktif. Jangan menambah sistem warna paralel.
4. **Setiap aturan punya alasan satu baris.** Kalau alasannya tidak muat dalam
   satu baris, keputusannya belum matang.

---

## 2. Token

Semua token didefinisikan di `frontend/src/styles/theme.css`, dipetakan ke
utility Tailwind lewat blok `@theme inline`. Tidak ada file lain yang boleh
mendefinisikan warna.

### 2.1 Warna inti

| Token | Arti | Dipakai untuk |
|---|---|---|
| `--background` | Kanvas aplikasi | `<body>`, area scroll utama |
| `--foreground` | Teks utama di atas `--background` | Body copy, heading |
| `--card`, `--card-foreground` | Permukaan isi tingkat 1 | Kartu, panel, dialog |
| `--popover`, `--popover-foreground` | Permukaan mengambang | Dropdown, tooltip, command palette |
| `--muted`, `--muted-foreground` | Permukaan teredam dan teks sekunder | Label, deskripsi, header tabel |
| `--border`, `--input`, `--ring` | Garis struktur dan fokus | Border kartu, border input, focus ring |
| `--primary`, `--primary-foreground` | Aksi utama, graphite netral | Tombol primer, fill aksi, tooltip, gelembung pesan |
| `--brand`, `--brand-foreground` | Aksen interaktif biru-baja, satu keluarga dengan backdrop `#8fb4c4` | Tautan, focus ring (`--ring`), tab/toggle aktif, checkbox/switch tercentang, seleksi, rute peta, `--viz-highlight` |
| `--editor-selection` | Seleksi teks di editor SQL | Monaco `editor.selectionBackground` |
| `--brand-mark`, `--brand-mark-accent` | Merah bata dan tembaga phoenix; satu-satunya merah di antarmuka | Hanya logo (`Logo`, bintang di `Wordmark`, favicon). Bukan warna UI, bukan `--primary` |

### 2.2 Warna status

| Token | Arti | Dipakai untuk |
|---|---|---|
| `--success` | Operasi berhasil, keadaan sehat | Badge sukses, "success rate", status aktif |
| `--success-strong` | Teks sukses di atas permukaan terang | Teks status sukses, bukan latar |
| `--warning`, `--warning-strong` | Perhatian, ambang terlampaui | Badge peringatan, "slow queries" |
| `--info`, `--info-strong` | Informasi netral, bukan ajakan bertindak | Badge informasi, hint |
| `--destructive` | Kerusakan, penghapusan, kegagalan | Tombol hapus, error |
| `--danger` | Alias `--destructive` | Dipertahankan agar kosakata status konsisten |

**Aturan varian.** Token dasar (`--warning`, `--info`, `--success`) adalah warna
yang aman dipakai sebagai **latar** dengan `-foreground` gelap di atasnya.
Varian `-strong` adalah warna yang lolos AA sebagai **teks**, dan diukur di
ketiga permukaan tempatnya benar-benar muncul: `--background`, tint `/10` dari
warna dasarnya sendiri, dan `--accent`. Ini yang membedakan `text-warning` dari
`text-warning-strong`.

Mengukur hanya di atas `--background` tidak cukup: tint `/10` menaikkan
luminansi latar, dan itu yang menjatuhkan `#a06b11` ke 4.21:1 saat dipakai di
dalam `StatusBadge`. Nilai sekarang (`#986411`, `#4369c4`, `#107c70`) dipilih
supaya lolos di ketiganya sekaligus.

### 2.3 Permukaan

Satu permukaan = satu token. Sembilan variasi `bg-card/40` sampai `bg-card/90`
dan `border-border/50` sampai `border-border/80` dihapus sebagai kosakata.
Opacity desimal pada token permukaan dilarang karena angkanya tidak punya arti
dan setiap penulis kode berikutnya menambah nilai kesepuluh.

| Token | Arti |
|---|---|
| `--surface-1` | Permukaan bersarang di dalam `--card`, mis. baris tabel yang di-hover |
| `--surface-2` | Permukaan kartu standar di atas `--background` |
| `--surface-3` | Permukaan yang harus lebih menonjol, mis. kartu metrik utama |
| `--surface-border` | Garis batas semua permukaan di atas |

**Larangan.** `bg-card/60`, `bg-card/85`, `border-border/70`, dan sejenisnya
tidak boleh dipakai lagi. Nilai yang sudah ada sebelumnya tersebar di 33
kemunculan `bg-card/*` dan 22 kemunculan `border-border/*`; penggantinya adalah
`--surface-*`. Migrasi dilakukan per grup refactor, bukan serentak.

### Nova Glass Shell

**Satu backdrop, dua ketebalan tint.** Shell aplikasi punya satu lukisan latar
(`--shell-backdrop`) yang dipasang pada koordinat viewport. Navigasi dan
workspace sama-sama berdiri di atasnya dan sama-sama memakai warna tint
`--background`; yang berbeda hanya opacity-nya. Karena itu sidebar dan konten
selalu berada di satu keluarga hue, dan gradasi backdrop menyambung melewati
batas kolom.

| Lapisan | Dipakai oleh | Tint | Filter |
|---|---|---|---|
| Chrome (tipis) | Sidebar global, sidebar Studio, rail ikon, drawer mobile, frame inset Console | `--sidebar-navigation-tint` | Satu `backdrop-filter` pada shell |
| Pane (tebal) | `SidebarInset` di bawah sidebar bermaterial navigasi, `<main>` Studio (`shell-pane`) | `--shell-pane-tint` | Tidak ada; komposit statis di atas `--background` opak |
| Isi | Kartu, tabel, editor, transcript, inspector, dialog, popover, menu portal | `--card`, `--surface-*`, `--popover` | Tidak ada; tetap solid |

Glass berhenti di pane. Permukaan isi tidak pernah transparan dan tidak pernah
memakai `backdrop-filter`; material bukan tingkat `--surface-4`.

| Token | Arti |
|---|---|
| `--shell-backdrop` | Lukisan latar shell: teal-slate di kiri atas, slate-biru di kiri bawah, amber di kanan bawah |
| `--shell-pane-tint` | Tint workspace di atas backdrop; 100% di tema terang, 82% di tema gelap |
| `--sidebar-navigation-tint` | Tint chrome di atas backdrop atau konten di belakang drawer |
| `--sidebar-navigation-tint-opacity` | Alpha tint chrome; 45% terang, 46% gelap |
| `--sidebar-navigation-fallback` | Latar opak saat blur tidak tersedia atau transparansi dikurangi |
| `--sidebar-navigation-edge` | Hairline transparan; juga `--inset-border` di tema gelap |
| `--sidebar-navigation-shadow` | Hairline pada sisi yang berbatasan dengan workspace; tidak dipakai pada Console inset |
| `--sidebar-navigation-hover` | Plate interaksi transparan |
| `--sidebar-navigation-selected` | Plate transparan lebih kuat untuk pilihan aktif |
| `--sidebar-navigation-selected-shadow` | Hairline dan bayangan halus plate aktif di tema terang; `none` di tema gelap |
| `--sidebar-navigation-foreground` | Teks navigasi; slate di tema terang, `--foreground` di tema gelap |
| `--sidebar-navigation-muted-foreground` | Teks sekunder yang lolos AA di atas plate navigasi |
| `--sidebar-navigation-ring` | Fokus biru-baja tua (`--accent-foreground`) dengan kontras terhadap plate navigasi |

**Backdrop harus punya variasi hue.** Kaca hanya terbaca kalau ada sesuatu di
belakangnya. Gradien abu-abu netral di bawah tint terlihat sama dengan warna
solid, jadi backdrop memakai teal-slate, slate-biru dan amber dari palet Nova sendiri.
Blur tidak menggantikan variasi itu.

**Plate dan hairline transparan, bukan hex opak.** Hover, selected, dan edge
adalah putih ber-alpha di kedua tema, sehingga gradasi backdrop tetap terlihat
di bawah baris aktif. Di tema terang plate mengangkat baris (lebih terang dari
sekitarnya, dengan hairline dan bayangan halus); plate gelap di atas backdrop
terang terbaca sebagai cat abu-abu, bukan kaca. Edge tetap slate di tema terang. Kontras diukur pada hasil kompositnya di
setiap stop backdrop, bukan pada warna plate itu sendiri.

**Pane terang tetap 100%.** `--brand` (5.2:1) dan token `-strong` diukur
sebagai teks di atas `--background` tanpa ruang untuk tint, jadi pane tema
terang tidak tembus. Tema gelap punya margin (teks sekunder 7.1:1 pada stop
paling terang) dan memakai 82%. Mengubah opacity pane berarti menghitung ulang
B4 untuk semua token teks.

`--sidebar` dan `--background` tetap opak untuk layout dan konsumen lama.
Sidebar global memilih `material="navigation"`; Studio memakai
`sidebar-navigation-material` dan `shell-pane` tanpa menggabungkan implementasi
navigasi kedua produk. Halaman tidak boleh mengecat `bg-background` selebar
pane, karena itu menutup backdrop; latar pane milik shell.

Material chrome mengisi seluruh kolom sidebar desktop sampai tepi viewport,
termasuk padding layout di sekitar menu. Shell dalam transparan tanpa border,
radius, atau shadow pembentuk card, termasuk pada variant `inset` dan
`floating`. Header, menu, dan footer berada pada satu bidang kaca yang kontinu;
tidak ada permukaan kaca kedua di dalam sidebar. Frame inset Console
menggabungkan tint chrome dan backdrop sebagai latar statis tanpa filter.
Provider dengan sidebar solid memakai latar sebelumnya. Biru-baja `--brand` untuk
identitas dan penanda aktif, bukan latar seluruh sidebar.

Shell memiliki paling banyak satu lapisan backdrop blur statis; header, baris,
history, dan footer tidak memiliki blur sendiri. Sidebar Console inset tidak
mengecat lapisan sendiri: kolomnya bening di atas frame wrapper, sehingga
navigasi dan frame adalah satu permukaan tanpa tepi yang harus disejajarkan.
Brand di header sidebar tidak pernah mendapat plate hover atau selected. `sidebar-navigation-item` berbagi hover dan
selection di dalam shell saja. Drawer mobile memfilter shell agar animasi Sheet
tidak membatasi backdrop; lapisan tint internal dinonaktifkan dan underlay
memakai campuran tint yang sama pada opacity 90%. Blur dan tint tidak
dianimasikan. Lebar, posisi kontrol, radius baris, kepadatan, dan perilaku
navigasi tidak berubah.

Fallback opak berlaku sebelum pemeriksaan `@supports`. Dukungan standar dan
WebKit mengaktifkan blur; `prefers-reduced-transparency` mematikan blur dan
gambar backdrop pada chrome, frame, dan pane. Forced colors memakai warna
sistem dan pilihan aktif yang tetap terbaca. Keterbacaan tidak boleh bergantung
pada blur.

### 2.4 Tipografi

Satu keluarga huruf untuk seluruh UI: **Inter**, di-host sendiri dari
`frontend/public/fonts/` dan didefinisikan di `fonts.css`. `--font-sans` menunjuk
ke `--font-inter`; IBM Plex Sans dan font sistem tetap tersedia lewat
`src/config/fonts.ts` sebagai pilihan, bukan default. Kode memakai JetBrains Mono.

| Peran | Ukuran | Bobot | Contoh |
|---|---|---|---|
| Judul halaman | `text-lg` | 600 gelap, 550 terang | `PageHeader` |
| Label navigasi, judul baris, kontrol | `text-sm` | 500 gelap, 450 terang | Menu sidebar, judul riwayat Studio, tombol |
| Body dan isi tabel | `text-sm` (14px) | 400 | Paragraf, sel |
| Teks sekunder | `text-xs` (12px) | 400 | Timestamp, subjudul brand, label grup |

- **Bobot dikoreksi per tema.** Teks gelap di atas latar terang terlihat lebih
  tebal daripada bobot yang sama dalam keadaan terbalik. `--weight-medium` dan
  `--weight-semibold` bernilai 450/550 di tema terang dan 500/600 di tema gelap;
  `font-medium`, `font-semibold`, `font-bold`, dan `font-heading` membacanya.
  Di dalam chrome navigasi tema terang keduanya turun sekali lagi ke 400/500
  (`--sidebar-navigation-weight-*`): teks di atas tint tetap terasa tebal pada 450.
  Komponen tidak menulis angka bobot sendiri.
- **Teks utama tema terang adalah slate, bukan hitam.** `--foreground` bernilai
  `#1e293b` (14.6:1 di atas putih). Hampir-hitam di atas putih membuat seluruh
  halaman terasa tebal walau bobotnya 400. `--card-foreground`,
  `--popover-foreground`, `--secondary-foreground`, dan teks navigasi mengikuti
  token yang sama.
- **Bobot maksimum 600.** `--font-weight-bold` dipetakan ke 600, jadi `font-bold`
  tidak pernah lebih berat dari `font-semibold`. Hierarki dibangun dari ukuran
  dan warna, bukan dari bobot ekstra.
- **Teks terkecil 12px.** `text-[11px]` dan `text-[10px]` tidak dipakai untuk
  teks baru; yang tersisa adalah label huruf besar di menu akun.
- **Letter spacing body `-0.006em`**, rekomendasi Inter untuk 14px. Judul boleh
  memakai `tracking-tight`; teks kecil tidak dirapatkan lagi.
- `font-synthesis-weight: none` mencegah browser menebalkan huruf secara
  sintetis saat berkas font belum termuat.

### 2.5 Grafik

`--chart-1` sampai `--chart-9` dan `--chart-tone-1` sampai `--chart-tone-6`
hanya untuk seri data di dalam grafik. Warna grafik tidak boleh dipakai sebagai
warna UI, dan `--success` diambil dari `--chart-2` supaya bahasa status dan
bahasa grafik tidak bercabang.

- `--chart-1..9` adalah palet kategori dalam urutan gambar: biru-baja,
  teal, amber, violet, coral, magenta, hijau, zaitun, cokelat. Konsumen memakai
  urutan 1..9 apa adanya; jangan mengurutkan ulang di komponen. Dua slot
  mana pun tidak boleh mirip (ΔE OKLab > 0,08 untuk setiap pasangan), dan setiap slot lolos 3:1 terhadap `--card`
  di kedua tema (`src/styles/theme-contrast.test.ts`).
- `--chart-1` sama dengan `--brand`; "aksen" di Dataviz (format kondisional,
  rute) memakai `--chart-1`/`--brand`, bukan slot lain.
- `--chart-tone-1..6` adalah ramp satu warna dari `--chart-1`, terkuat lebih dulu
  (terang di tema gelap).

Grafik yang butuh warna konkret (recharts) membacanya lewat `readToken` di
`src/lib/read-token.ts`, bukan menyalin hex. Token dibaca ulang saat tema
berubah, jadi chart tidak memakai palet lama setelah toggle.

### 2.6 Permukaan analitik (Explore, chart chat, dashboard)

Layar analitik punya bahasa sendiri di atas token inti: data digambar netral,
dan aksen hanya menunjuk temuan.

| Token | Arti |
|---|---|
| `--viz-mark` | Isi mark data (bar, slice) dalam slate netral; lolos 3:1 terhadap card |
| `--viz-line` | Garis dan titik data |
| `--viz-highlight` | Satu mark yang dibicarakan jawaban view (`--brand`) |
| `--viz-reference` | Garis referensi rata-rata, putus-putus |
| `--viz-grid`, `--viz-axis` | Gridline horizontal dan garis sumbu |
| `--pill-discrete*`, `--pill-continuous*` | Pill shelf: fill tint, border, teks kuat. Biru = header diskret, hijau = sumbu kontinu |
| `--ink-secondary` | Tinta kedua: prosa dan pertanyaan, di antara `--foreground` dan `--muted-foreground` |

**Aturan highlight.** `--viz-highlight` hanya untuk mark yang disebut di
jawaban (`describeView` di `features/viz/insight.ts`), dan teks subjek jawaban
memakai warna yang sama hanya kalau subjek itu mark tersebut. Encoding warna
kategorikal tetap memakai `--chart-*`, karena di sana hue adalah data.

**Peran tipe.** Setiap teks di layar analitik memakai tepat satu utilitas
`type-*` dari `theme.css`; line-height di grid 4px, bobot membaca token
`--weight-*` per tema.

| Utilitas | Spesifikasi | Untuk |
|---|---|---|
| `type-display` | 32/36, semibold | Judul halaman |
| `type-answer` | 26/32, semibold | Temuan sebuah view |
| `type-figure` | 48/48, 400 | Satu angka utama per zona |
| `type-title` | 15/20, semibold | Section, zona, kartu |
| `type-question` | 13/20, medium, `--ink-secondary` | Pertanyaan yang dijawab view |
| `type-body` | 14/22, `--ink-secondary` | Kalimat pendukung, maks 64ch |
| `type-ui` | 13/20 | Kontrol, baris, tab |
| `type-label` | 12/16, semibold | Judul panel, tanpa huruf kapital |
| `type-meta` | 12/16, `--muted-foreground` | Caption, sumbu, status |
| `type-code` | `--font-mono` 12/16, nol bergaris | Nama field, sumber, formula |
| `type-unit` | 0.6em, `--muted-foreground` | Satuan angka (T, M, %) |

`viz-numerals` menyalakan angka tabular dan set huruf `ss02` (I/l/1, 0/O
dibedakan) untuk permukaan data. `--font-mono` menunjuk JetBrains Mono lalu
font mono sistem; JetBrains Mono belum di-host sendiri, jadi saat ini yang
tampil adalah mono sistem.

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
A2 dan A3: aturan `nova/semantic-tokens` memasang `HEX_PATTERN` +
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

Pelanggaran baru muncul sebagai `error` dengan nama aturan `nova/semantic-tokens`
atau `nova/semantic-tokens-features`, dan pesannya menyebut pasal di dokumen ini.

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
- `src/lib/design-system-gate.rule.test.ts` — plugin asli dijalankan lewat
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

**Keputusan yang mengikat untuk warna aksi (pemilik, 2026-11-24).** Oranye
`#d04738` diganti arah "graphite + biru-baja". `--primary` graphite (`#1f2937`
terang, `#e5e7eb` gelap) dipakai untuk tombol dan fill aksi; `--brand` biru-baja
(`#2f6fb0` terang, `#6aa5e0` gelap) adalah satu-satunya aksen interaktif.
Keduanya lolos AA sebagai teks di kedua tema, jadi larangan lama "`text-primary`
di gelap" tidak berlaku lagi. Aturannya sekarang:

- Fill aksi utama: `bg-primary text-primary-foreground`.
- Tautan, tab/toggle aktif, seleksi, item tercentang, indikator progres:
  `text-brand`, `border-brand`, `bg-brand/10`, atau `bg-brand
  text-brand-foreground`. Jangan memakai `--primary` untuk keadaan, karena
  graphite tidak terbaca sebagai "aktif".
- Destructive tetap merah dan sekarang jelas berbeda dari aksi utama.
- Logo phoenix tetap merah bata (keputusan pemilik, 2026-11-24) lewat
  `--brand-mark`. Di tema gelap merahnya diangkat (`#da614e`) agar 3:1 di atas
  kaca navigasi; `Logo` menukar ke raster `-dark` pada `.dark`. Merah ini tidak
  dipakai untuk elemen UI lain.
- Wordmark "nova" (`src/assets/wordmark.tsx`, opsi A "Orbit spark", keputusan
  pemilik 2026-11-24) digambar sebagai SVG, bukan font: garis `currentColor`
  sehingga ikut tema, dan bintang empat sudut merah `--brand-mark` di orbit
  huruf "o". Label di sampingnya (`STUDIO` di sidebar Studio, "Enterprise
  Intelligence OS" di Console dan sign-in) kecil, renggang, dan `muted`. Saat
  sidebar diciutkan hanya phoenix yang tampil.
- `src/styles/theme-contrast.test.ts` mengukur pasangan teks (4.5:1), focus ring
  dan seri chart (3:1) dari stylesheet asli di kedua tema.

---

## 5. Kosakata yang dilarang

| Dilarang | Diganti |
|---|---|
| `bg-emerald-600`, `text-blue-500` | `bg-success`, `text-info-strong` |
| `bg-card/60`, `border-border/70` | `bg-surface-2`, `border-surface-border` |
| Hex warna di luar `theme.css` | `bg-primary`, `text-brand` |
| `FILES('s3://...')` di UI | `SELECT * FROM @stage_name.data.csv` |
| Nama vendor storage di UI/state/log | Nama koneksi (`nova.yaml`) atau `@stage` |
| `text-primary`/`bg-primary` untuk keadaan aktif atau seleksi | `text-brand`, `bg-brand/10`, `bg-brand text-brand-foreground` |
| Ikon AI generik untuk segala arti | Satu ikon, satu arti (B1) |

---

## 6. Status penerapan

Dokumen ini berlaku sejak Grup 1. Gate A1 sampai A3 aktif penuh; pelanggaran
lama yang belum dimigrasi akan muncul sebagai error sampai grup pemiliknya
dikerjakan. Karena itu A1 dan A2 hanya menargetkan berkas yang belum masuk
daftar hutang, dan daftar hutang menyusut setiap PR.

Aturan B1 sampai B4 belum bisa diekspresikan sebagai gate dan bergantung pada
Grup 2 untuk primitifnya.
