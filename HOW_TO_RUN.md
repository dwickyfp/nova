# Menjalankan LakeSpace

Panduan ini menjelaskan cara menjalankan environment development LakeSpace.

Refactor produksi sedang berlangsung mengikuti
[kontrak acceptance](docs/architecture/production-refactor/ACCEPTANCE.md) dan
[baseline terverifikasi](docs/architecture/production-refactor/BASELINE_AUDIT.md).
Runtime memakai caller PostgreSQL dan mensyaratkan PG17 serta metadata epoch
yang sudah dipublikasikan. Operator memasang schema dan mengimpor data sebelum
aplikasi dimulai; startup hanya memverifikasi authority. Lihat
[status delivery](docs/architecture/production-refactor/DELIVERY_STATUS_AND_QA_BACKLOG.md)
dan [provisioning PG](docs/architecture/production-refactor/PG_BOOTSTRAP.md).
Schema terpasang belum berarti import atau cutover selesai.
Compose produksi tunggal dan pemisahan seluruh runtime belum tersedia. Perintah
development di bawah tetap memakai stack yang ada, tanpa membuat stack duplikat.

Komponen development:

- Infrastructure: PostgreSQL 17 untuk metadata, LakeSpace engine (gateway,
  katalog Polaris dan lake), Redis, dan object storage
- Web API: port `8000`; query API: `8001`; proxy MySQL: `4406`
- Scheduler serta worker task, ML, notebook, automation, Autopilot,
  maintenance, dan outbox berjalan sebagai proses terpisah
- Frontend React/Vite: port `5173`

Untuk workflow Studio baru, baca [arsitektur governed Studio](docs/arch-15-governed-studio.md)
dan [panduan migrasi/acceptance](docs/governed-studio-operations.md).
Workflow Studio aktif melalui route normal; prerequisite provider, consent dan
isolasi executor tetap berlaku. Uji metadata dan gate governance di gateway
(policy store) memakai bukti terpisah. Suite seed/fault hanya dijalankan di CI atau target disposable
yang sudah disetujui, tanpa membuat stack duplikat di device ini.

## Prasyarat

Pastikan software berikut sudah tersedia:

- Docker dan Docker Compose
- Python 3.11+
- [uv](https://docs.astral.sh/uv/)
- Node.js
- [pnpm](https://pnpm.io/)

Periksa instalasi:

```bash
docker --version
docker compose version
python3 --version
uv --version
node --version
pnpm --version
```

Semua perintah di bawah diasumsikan dijalankan dari root project:

```bash
cd "$(git rev-parse --show-toplevel)"
```

---

## 1. Jalankan Infrastructure

LakeSpace memakai satu engine: LakeSpace engine berbasis Rust di `engine/`,
yang dilayani gateway Flight SQL `lakespace-gateway`. StarRocks dan Apache
Ranger sudah dihapus dari produk dan dari file Compose sejak cutover W5
(keputusan owner, 7 Desember 2026). Tabel disimpan sebagai tabel Iceberg di
katalog Polaris, dengan datanya di object store. Gateway menegakkan role,
hierarki role, privilege, row access policy dan masking policy; aplikasi
membuka sesi gateway dengan identity assertion, tanpa password user
([IDENTITY_ASSERTION.md](docs/architecture/native-engine/IDENTITY_ASSERTION.md)).

Stack lokal ada di `docker/docker-compose-engine.yml`:

| Bagian | Service | Isi |
|---|---|---|
| Default | `redis`, `object-store`, `object-store-init`, `opensandbox-server` | Redis, object storage RustFS untuk stage dan payload (bucket `stages`, `exports`, `temp`), dan server OpenSandbox untuk runtime notebook |
| Profile `lakespace-engine` | `lakespace-catalog-db`, `lakespace-lake`, `lakespace-lake-init`, `lakespace-polaris-bootstrap`, `lakespace-polaris`, `lakespace-engine-bootstrap`, `lakespace-gateway` | LakeSpace engine: PostgreSQL 17 untuk Polaris dan database engine, lake RustFS dengan STS, katalog Iceberg REST Polaris 1.9.1, bootstrap sekali jalan, dan gateway |
| Profile `app` | `lakespace-backend`, `lakespace-worker`, `lakespace-ml-worker`, `lakespace-notebook-worker`, `lakespace-automation-worker`, `lakespace-autopilot-worker`, `lakespace-maintenance-worker`, `lakespace-outbox-worker` | Backend dan worker sebagai container. Untuk development, proses ini biasanya dijalankan di host lewat `./dev.sh` (bagian 2) |
| Profile `catalog-test` | `catalog-test-postgres` | Sumber PostgreSQL sekali pakai untuk acceptance katalog |

PostgreSQL 17 untuk metadata LakeSpace (database `lakespace_control`, schema
`lakespace_meta`) tidak ada di file ini. Operator menyiapkannya terpisah dan
memasang schema dengan migrator sekali jalan
([panduan metadata](backend/metadata_migrations/AGENTS.md)); startup tidak
membuat tabel metadata.

Untuk instalasi pertama, siapkan file environment; pertahankan file yang
sudah ada bila stack sedang berjalan.

```bash
cd docker
cp .env.example .env
```

Selain nilai di `.env.example`, isi juga:

- `LAKESPACE_OPENSANDBOX_API_KEY`: wajib untuk `opensandbox-server`.
- `LAKESPACE_SECRET_KEY` dan `LAKESPACE_FERNET_KEY`: wajib untuk service
  profile `app`.
- Secret LakeSpace engine. Bootstrap berhenti bila salah satunya kosong, dan
  tidak ada yang mencetak secret:

  | Variabel | Untuk |
  |---|---|
  | `LAKESPACE_CATALOG_DB_ADMIN_PASSWORD`, `LAKESPACE_POLARIS_OWNER_PASSWORD`, `LAKESPACE_POLARIS_APP_PASSWORD` | Admin database katalog, pemilik schema Polaris dan login server Polaris |
  | `LAKESPACE_ENGINE_DB_OWNER_PASSWORD`, `LAKESPACE_ENGINE_DB_APP_PASSWORD` | Pemilik migrasi database engine dan login gateway |
  | `LAKESPACE_POLARIS_ROOT_SECRET`, `LAKESPACE_POLARIS_TOKEN_KEY` | Root principal realm Polaris (hanya untuk bootstrap) dan penandatanganan token |
  | `LAKESPACE_LAKE_ROOT_PASSWORD`, `LAKESPACE_POLARIS_S3_ACCESS_KEY`, `LAKESPACE_POLARIS_S3_SECRET_KEY` | Login root lake dan user storage Polaris |
  | `LAKESPACE_ASSERTION_SIGNING_KEY`, `LAKESPACE_ASSERTION_KEY_ID` | Kunci identity assertion aplikasi; gateway hanya menerima bagian publiknya |

Detail service, TLS, nama database engine dan nama Polaris ada di
[docker/lakespace-engine/README.md](docker/lakespace-engine/README.md).

Di Compose development, bootstrap tidak menerima `LAKESPACE_POLICY_STORE_DSN`,
sehingga gateway tidak membaca policy store dan memakai file policy operator
(`LAKESPACE_ENGINE_POLICY_FILE`). File default
`docker/lakespace-engine/policy.example.json` tidak memuat user, jadi gateway
menolak setiap identitas sampai file policy yang berisi user dan role
dipasang. Template produksi di
[deploy/production](deploy/production/README.md) menghubungkan gateway ke
policy store di `lakespace_meta`
([POLICY_STORE.md](docs/architecture/native-engine/POLICY_STORE.md)).

Untuk stack baru, setelah konfigurasi lengkap:

```bash
docker compose -f docker-compose-engine.yml --profile lakespace-engine up -d
```

Untuk stack yang sudah berjalan, gunakan nama project dan seluruh file Compose
yang tercatat pada `docker compose ls`.

Tunggu hingga seluruh container sehat dan service bootstrap selesai:

```bash
docker compose -f docker-compose-engine.yml --profile lakespace-engine ps -a
```

Service yang seharusnya berjalan dan sehat: `redis`, `object-store`,
`opensandbox-server`, `lakespace-catalog-db`, `lakespace-lake`,
`lakespace-polaris` dan `lakespace-gateway`. Service sekali jalan
(`object-store-init`, `lakespace-lake-init`, `lakespace-polaris-bootstrap`,
`lakespace-engine-bootstrap`) harus selesai dengan exit code 0. Gateway baru
start setelah `lakespace-engine-bootstrap` selesai.

Pantau proses startup bila diperlukan:

```bash
docker compose -f docker-compose-engine.yml --profile lakespace-engine logs -f
```

Tekan `Ctrl+C` untuk keluar dari tampilan log. Container akan tetap berjalan.

### Verifikasi infrastructure

```bash
docker compose -f docker-compose-engine.yml --profile lakespace-engine ps lakespace-gateway
docker compose -f docker-compose-engine.yml --profile lakespace-engine logs --tail 50 lakespace-engine-bootstrap
```

Kolom `STATUS` untuk `lakespace-gateway` harus `healthy`. Healthcheck-nya
membaca `/ready` gateway di dalam container. Gateway, Polaris, database katalog
dan lake tidak dipublikasikan ke host; akses data selalu lewat LakeSpace.

Alamat development:

| Service | Address |
|---|---|
| LakeSpace gateway | `grpc+tls://lakespace-gateway:32010`, hanya jaringan Docker |
| Polaris, database katalog, lake | tidak dipublikasikan (hanya jaringan Docker) |
| Object Storage API | `http://localhost:9000` |
| Object Storage Console | `http://localhost:9001` |
| Redis | `localhost:6379` |
| OpenSandbox server | `http://127.0.0.1:8090` |

---

## 2. Jalankan Backend

Buka terminal baru:

```bash
cd "$(git rev-parse --show-toplevel)/backend"
```

### Siapkan environment

Untuk instalasi pertama:

```bash
cp .env.example .env
uv sync
```

Pastikan nilai pada `backend/.env` sesuai dengan nilai yang digunakan pada
`docker/.env`.

Contoh konfigurasi development:

```dotenv
REDIS_URL=redis://:lakespace_redis_2026@localhost:6379/0

SECRET_KEY=<hasil openssl rand -hex 32>
# Wajib diisi. Backend menolak start bila kosong atau masih memakai nilai
# contoh dari repo: key yang di-generate per proses membuat secret tersimpan
# tidak bisa didekripsi setelah restart / antar-worker.
FERNET_KEY=<hasil generate di bawah>

S3_ENDPOINT=http://localhost:9000
S3_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
S3_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
S3_BUCKET=stages

CORS_ORIGINS=["http://localhost:5173"]
DEBUG=true
LOG_LEVEL=INFO
```

Nilai Redis dan object storage harus sama dengan:

- `REDIS_PASSWORD`
- `LAKESPACE_OBJECT_STORE_ACCESS_KEY` (sama dengan `S3_ACCESS_KEY`)
- `LAKESPACE_OBJECT_STORE_SECRET_KEY` (sama dengan `S3_SECRET_KEY`)

yang terdapat di `docker/.env`.

Untuk meng-generate kedua key yang wajib:

```bash
# SECRET_KEY (JWT signing)
openssl rand -hex 32

# FERNET_KEY (enkripsi secret tersimpan)
uv run python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Salin masing-masing hasilnya ke `SECRET_KEY` dan `FERNET_KEY` pada
`backend/.env`. Backend menolak start bila salah satunya kosong atau masih
memakai nilai contoh.

### Hubungkan ke LakeSpace gateway

Web, query, proxy MySQL, scheduler dan worker (kecuali outbox) menjalankan SQL
di gateway dan menunggu gateway siap saat start. Proses menolak start bila
konfigurasi gateway belum lengkap; pesan error menyebut nama setting, bukan
nilainya. Isi di `backend/.env`:

```dotenv
LAKESPACE_GATEWAY_LOCATION=grpc+tls://lakespace-gateway:32010
# CA dari volume state engine (lakespace_engine_state), file tls/ca.crt
LAKESPACE_GATEWAY_TLS_ROOT_CERTS=/path/ke/ca.crt
# Sama dengan nilai di docker/.env yang dipakai bootstrap engine
LAKESPACE_ASSERTION_SIGNING_KEY=<base64 standar dari 32 byte private key Ed25519>
LAKESPACE_ASSERTION_KEY_ID=<kid>
# Sertifikat dan key proxy MySQL dari volume yang sama (tls/proxy.crt, tls/proxy.key)
PROXY_TLS_CERT_FILE=/path/ke/proxy.crt
PROXY_TLS_KEY_FILE=/path/ke/proxy.key
```

- `grpc://` tanpa TLS hanya diterima untuk gateway di loopback; alamat lain
  wajib `grpc+tls://`.
- Sertifikat gateway diterbitkan bootstrap untuk nama `lakespace-gateway`,
  `localhost` dan `127.0.0.1`. Gateway tidak memiliki port host, dan repository
  ini tidak menyediakan override Compose yang mempublikasikannya. Proses yang
  berjalan di host (`./dev.sh`) harus bisa menjangkau port 32010 gateway lewat
  salah satu nama tersebut; caranya bergantung pada setup Docker Anda.
- Aplikasi menandatangani identity assertion dengan
  `LAKESPACE_ASSERTION_SIGNING_KEY`; bootstrap memberi gateway kunci publiknya
  di bawah `LAKESPACE_ASSERTION_KEY_ID`. Gateway memeriksa user dan role yang
  dibawa assertion, jadi tidak ada password user yang dikirim ke engine.
- Proxy MySQL di LakeSpace engine hanya menerima login
  `caching_sha2_password` lewat TLS dan tidak start tanpa
  `PROXY_TLS_CERT_FILE` dan `PROXY_TLS_KEY_FILE`.

> Konfigurasi di atas hanya contoh untuk development lokal. Jangan gunakan
> secret development di production.

Setting runtime yang dulu berprefiks `NOVA_` sekarang memakai `LAKESPACE_`, <!-- rebrand-r8: keep -->
misalnya `LAKESPACE_PROCESS_ROLE`, `LAKESPACE_METADATA_HOST` dan
`LAKESPACE_GATEWAY_LOCATION`. Nama lama tidak dibaca lagi. Proses menolak start bila
environment atau `.env` masih memuatnya, dan pesannya menyebut setiap key lama
beserta penggantinya. Ganti nama key di file env dan di deployment file tanpa
mengubah nilainya:

```bash
scripts/rebrand/r5a-runtime-env.sh --env-file docker/.env
scripts/rebrand/r5a-runtime-env.sh --deployment-file <deployment file>
```

Skrip hanya mengganti nama key dan referensi `${...}`. Nilai, termasuk secret,
tidak dicetak dan tidak diubah, dan permission file tetap.

### Jalankan seluruh proses development

Setelah infrastruktur, kredensial workload PG, schema dan epoch siap, jalankan
dari root repository:

```bash
./dev.sh
```

Launcher memeriksa konfigurasi, menyalakan proses dan menunggu `/ready`,
heartbeat worker serta frontend. `GET /health` hanya memeriksa liveness.
Untuk menghentikan semua child milik launcher, gunakan `Ctrl+C` di terminalnya.
Jangan menjalankan launcher bersamaan dengan worker container pada deployment
yang sama.

### Kepemilikan proses

| Proses | Entrypoint | Peran |
| --- | --- | --- |
| Web | `LAKESPACE_PROCESS_ROLE=web PROXY_ENABLED=false uvicorn app.main:app --port 8000` | API aplikasi, assistant dan Agent interaktif; memakai login metadata web. |
| Query | `LAKESPACE_PROCESS_ROLE=query PROXY_ENABLED=false uvicorn app.main:app --port 8001` | SQL dan route ML; training memakai worker sesuai kontrak eksekusinya. |
| Proxy MySQL | `python -m app.proxy` | SQL LakeSpace di port 4406. |
| Scheduler | `python -m app.scheduler` | Reservasi jadwal dan pemeliharaan Streams. |
| Worker launcher | `python -m app.worker` | Task, ML, notebook, automation, Autopilot, maintenance dan outbox. |

Perintah masing-masing proses hanya untuk diagnosis atau supervision terpisah;
`./dev.sh` menjalankannya bersama dengan environment yang sesuai.

`python -m app.worker` menjalankan supervisor lokal dengan tujuh child process.
Jika salah satu child keluar, supervisor menghentikan yang lain dan keluar dengan
status gagal. SIGINT/SIGTERM diteruskan; setelah 40 detik child yang belum berhenti
dihentikan paksa. Setiap role memiliki pool dan event loop sendiri. Untuk container
atau kapasitas berbeda, gunakan `python -m app.worker --role ROLE`, dengan `ROLE`
bernilai `task`, `ml`, `notebook`, `automation`, `autopilot`, `maintenance`, atau `outbox`.
Role `task` dan `automation` membutuhkan akun impersonasi khusus. Maintenance
menangani build Search, refresh katalog/News dan pembersihan artifact ML; proses
HTTP hanya menyimpan permintaan build Search untuk diambil poller.

Profile `app` pada Compose engine menjalankan tujuh container worker dengan batas
CPU, memori, PID, dan waktu shutdown masing-masing. Ini masih konfigurasi development,
bukan Compose produksi satu file yang ditargetkan refactor. Healthcheck container
`app/worker/health.sh ROLE [--ready]` hanya membaca file health yang ditulis proses
worker di `/tmp/lakespace-health` (status up, readiness metadata, heartbeat), tanpa
menjalankan Python; `python -m app.worker.health ROLE` memeriksa hal yang sama lewat
endpoint metrics. Health ini belum membuktikan recovery job atau readiness semua
dependency domain.
Port metrics: task 9102, ML 9106, notebook 9107, automation 9108,
autopilot 9109, maintenance 9110, outbox 9111. Override port memakai `LAKESPACE_METRICS_<SERVICE>_PORT`, misalnya
`LAKESPACE_METRICS_ML_WORKER_PORT`. Jangan menjalankan supervisor lokal bersamaan
dengan container worker pada stack yang sama.

Outbox hanya memerlukan PG dan Redis. Untuk service container development,
`LAKESPACE_METADATA_OUTBOX_PASSWORDS` berisi JSON dengan satu login `lakespace_meta_outbox`;
`LAKESPACE_METADATA_CERT_DIR` menyediakan `ca.crt`. Host, port, schema version dan
epoch memakai pengaturan metadata deployment yang sudah tervalidasi. Tanpa
schema/epoch tersebut startup menolak berjalan. Service ini tidak membuka pool
engine dan tidak mendapat kredensial engine, storage, session, atau kunci
enkripsi aplikasi.
Ini wiring development; acceptance Compose produksi satu file tetap terpisah.

`LAKESPACE_PROCESS_ROLE` bernilai `all` (default), `web`, atau `query`. Setiap peran
tetap memasang semua route; yang menentukan tujuan request adalah gateway
(`docker/gateway/routes.conf`):

| Path | Tujuan | Catatan |
| --- | --- | --- |
| `/api/v1/query/*`, `/api/v1/ml/*` | Query tier, bergiliran | |
| `/api/v1/assistant/*`, `/api/v1/agents/*`, `/api/v1/intelligence/actions/*` | Web, **satu replika per sesi** | Prompt persetujuan, grant, dan pembatalan run disimpan di proses yang menjalankannya, jadi gateway mengikat sesi (bearer token) ke satu replika. Bila replika itu hilang, prompt yang sedang menunggu di sana ditolak, tidak dijawab replika lain. |
| `/api/v1/internal/*` | Ditolak (404) | Hanya untuk jaringan internal. |
| Lainnya | Web, bergiliran | |

Setiap proses memverifikasi schema dan epoch PG yang sudah dipasang operator.
Web tidak melakukan migrasi dan bukan migrator untuk proses lain. Proses yang
menggunakan sesi wajib memakai `SECRET_KEY`, `FERNET_KEY`, dan Redis deployment
yang sama. Consent/cancel Agent masih lokal pada proses web; pemisahan Agent
interaktif dan recovery lintas replika belum selesai.

### Backfill sekali jalan setelah migrasi 0096

Migrasi 0096 mengindeks referensi metrik dari agent dan dashboard yang
definisinya ada di PG. Isi file SQL di Workspaces tersimpan di object storage
yang tidak dibaca migrasi, jadi file yang disimpan sebelum 0096 diindeks satu
kali oleh operator. File yang disimpan sesudahnya diindeks saat disimpan.
Jalankan di luar proses aplikasi, dengan login migrator dan metadata dalam
keadaan freeze untuk maintenance:

```bash
cd backend
LAKESPACE_METADATA_MIGRATOR_DSN=... python -m app.modules.intelligence.metric_reference_backfill
```

Setiap file diindeks ulang dari awal, jadi menjalankannya lagi aman. File yang
object-nya tidak terbaca dilaporkan menurut ID entry dan dibiarkan tanpa indeks.

`GET /ready` menjawab 200 hanya setelah startup selesai dan dependency serta
authority metadata yang diperiksa role tersebut siap; `GET /health` hanya menyatakan proses hidup. Gunakan `/ready` untuk
healthcheck dan load balancer.

Lokal, satu perintah menjalankan semuanya dan Vite merutekan path seperti
gateway:

```bash
./dev.sh
```

Dengan Docker, tambahkan file override. Gateway nginx mengambil alih port API
dan port MySQL, dan membagi klien MySQL ke replika proxy:

```bash
docker compose -f docker/docker-compose-engine.yml \
  -f docker/docker-compose.split.yml --profile app up -d \
  --scale lakespace-query=3 --scale lakespace-proxy=2
```

HTTPS di gateway bersifat opsional: salin `docker/gateway/tls.conf.example` ke
`docker/gateway/tls/tls.conf`, taruh `tls.crt` dan `tls.key` di
`LAKESPACE_TLS_CERT_DIR` (default `docker/gateway/tls`, tidak ikut git), lalu restart
`lakespace-edge`. Listener tersedia di `LAKESPACE_API_TLS_PORT` (default 8443).

Pengaturan beban, semuanya per proses:

| Variabel | Default | Arti |
| --- | --- | --- |
| `QUERY_MAX_CONCURRENCY` | `64` | Statement yang dijalankan sekaligus lewat API query (execute, explain), route eksekusi ML, dan proxy MySQL. Di atas batas, request ditolak (429 dengan `Retry-After`, atau error MySQL) dan tercatat di audit sebagai `REFUSED`. Statement di dalam transaksi proxy yang sedang terbuka tidak pernah ditolak. `0` mematikan. |
| `SQL_PARSE_OFFLOAD_MIN_CHARS` | `8192` | Statement sepanjang ini atau lebih diproses (guard, parse, build, plan) di thread terpisah agar event loop tidak tertahan. `0` mematikan. |
| `SQL_PARSE_THREADS` | `2` | Jumlah thread tersebut. Tiap thread menyimpan cache parser sendiri (terukur di bawah 20 MB per thread untuk korpus uji). Saat start, API dan proxy MySQL memanaskan cache parser di thread utama dan di tiap thread ini (maksimal 2 detik, durasinya tercatat di log). |
| `PROXY_MAX_CONNECTIONS` | `100` | Sesi MySQL per proses proxy. |
| `PROXY_MAX_ROWS` | `0` (tanpa batas) | Batas baris per statement lewat proxy. Hasil yang melebihi batas ditolak, tidak dipotong. |
| `LLM_GATEWAY_MAX_CONCURRENCY` | `32` | Panggilan provider LLM yang diteruskan sekaligus untuk fungsi `AI_*`; sisanya menunggu. |

Angka kapasitas implementasi audit lama (di StarRocks, yang sudah dihapus)
tidak berlaku untuk audit di PostgreSQL ini. Audit sukses bergabung dengan transaksi metadata pemanggil
yang identitasnya cocok; penolakan dan kegagalan dicatat dalam transaksi
terpisah. Pemisahan proses belum membuktikan replica safety. Perintah scale di
atas menjelaskan wiring Compose lama, bukan acceptance scaling hasil refactor;
jangan menaikkan replika sebelum claim/fencing, pemulihan efek dan batas sesi
tervalidasi pada deployment yang sama.

### Training ML di worker

`ML_TRAINING_EXECUTOR=worker` (dipakai `./dev.sh` dan compose split)
membuat `CREATE ML_MODEL` dan `POST /api/v1/ml/train` mengantrekan job untuk
`lakespace-worker`, lalu menunggu hasilnya; kontrak respons tidak berubah. Job tidak
menyimpan kredensial. Worker melatih sebagai user pemanggil hanya selama sesi
yang sama masih hidup dengan user, role aktif, dan versi security-context yang
sama; bila tidak, job gagal dengan `session_expired`. Job yang tidak diambil
worker dalam `ML_JOB_QUEUE_TIMEOUT_SECONDS` (30 detik) ditarik dan pemanggil
mendapat pesan bahwa worker tidak berjalan. `GET /api/v1/ml/jobs/{job_id}`
menampilkan status job kepada sesi yang mengantrekannya. Pemanggil tanpa sesi
(tool agent, feature store) tetap melatih di proses yang menerima request.

### Fungsi `AI_*` lewat API internal

Di LakeSpace engine, fungsi `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`,
`AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE` dan `AI_FILTER` dijalankan
gateway. Gateway mengirim baris-barisnya per batch ke API internal aplikasi
(`POST /api/v1/internal/llm/functions/{function_type}`) bersama user, role
aktif dan query ID statement pemanggil. LakeSpace memilih alias, model dan
prompt, menambahkan key provider, dan mencatat pemakaian token di metadata PG
(terlihat di AI Monitoring sebagai "Measured AI function tokens"). Engine hanya
menyimpan alamat API ini dan token layanan internal, dan membatasi baris,
token, request paralel dan waktu per statement.

- Gateway memakai API ini hanya bila `lakespace-engine-bootstrap` mendapat
  `LAKESPACE_AI_ENDPOINT` dan `LAKESPACE_AI_TOKEN_FILE`. Profile
  `lakespace-engine` di Compose development tidak meneruskan kedua variabel
  itu; template produksi mengisinya. Backend memeriksa token tersebut terhadap
  `LAKESPACE_INTERNAL_TOKEN`.
- Fungsi tanpa alias terpilih menjawab `404`. Alias, model atau provider yang
  dimatikan administrator menjawab `403`, dan gateway meneruskan alasannya ke
  pemanggil SQL.
- Setiap batch, dijawab atau ditolak, tercatat di audit atas nama pemanggil
  (`AI_FUNCTION`), tanpa isi baris atau jawaban provider.
- `LLM_GATEWAY_URL` dan route `/api/v1/internal/llm/chat/completions` berasal
  dari jalur StarRocks lama; gateway LakeSpace tidak memakainya.

### Provider LLM lokal

Admin bisa mendaftarkan provider di mesin sendiri atau jaringan lokal lewat
`http://`, misalnya `http://localhost:11434/v1` untuk Ollama. Alamat metadata
cloud dan link-local tetap ditolak.

Di dalam container, `localhost` berarti container itu sendiri. Karena itu
backend dan worker di compose memakai `AI_PROVIDER_LOOPBACK_HOST`
(default `host.docker.internal`): panggilan provider ke `localhost`,
`127.0.0.1`, atau `::1` diteruskan ke host tersebut. Backend yang jalan
langsung di host membiarkan variabel ini kosong. Di Docker Linux tanpa
`host.docker.internal`, isi dengan alamat gateway host.

Daftarkan endpoint provider di host sebagai `localhost` (misalnya
`http://localhost:20128/v1`), bukan `host.docker.internal`. Nama itu hanya
dikenal di dalam container, sehingga backend di host akan gagal dengan
`provider_error`; `localhost` berlaku di host dan diteruskan otomatis di compose.

---

## 3. Jalankan Frontend

Buka terminal baru:

```bash
cd "$(git rev-parse --show-toplevel)/frontend"
```

Install dependency:

```bash
pnpm install
```

Jalankan development server:

```bash
pnpm dev
```

Frontend tersedia di:

[http://localhost:5173](http://localhost:5173)

Vite secara otomatis meneruskan request `/api` ke backend:

```text
http://localhost:5173/api/*
              ↓
http://localhost:8000/api/*
```

Karena itu, backend harus tetap berjalan pada port `8000`.

### Studio Dataviz

Dashboard, chart dan dataset adalah dokumen native LakeSpace
([arsitektur](docs/arch-19-studio-dataviz.md)); tidak ada service tambahan
yang perlu dijalankan selain backend dan frontend. Di Studio, tab **Dataviz**
membuka daftar dashboard native di samping panel **Assistant**. Setiap query
chart berjalan dengan login dan role aktif penonton, jadi row access policy dan
masking policy yang ditegakkan gateway tetap berlaku. Panduan pemakaian ada di `/docs` bagian **Dataviz**.

Apache Superset (dulu di `/bi`) sudah dihapus sejak 2026-11-16
([catatan historis](docs/arch-17-superset.md)). Variabel `SUPERSET_*` dan
`NOVA_SUPERSET_SERVICE_TOKEN` di `docker/.env` lama tidak dipakai lagi dan <!-- rebrand-r8: keep -->
boleh dihapus.

Backup engine bukan backup lengkap control plane PG. Backup deployment harus
mencakup PG LakeSpace (`lakespace_control`), database katalog dan database
engine, lake, serta payload storage dengan recovery manifest yang cocok
([recovery drill](engine/README.md#run-a-recovery-drill)). Pengujian restore dan
salinan di luar host memiliki gate tersendiri; jangan menganggap backup engine
memulihkan PG LakeSpace.

### LakeSpace Notebook di Workspaces

File `.ipynb` di Workspaces terbuka sebagai notebook: sel Python, SQL, dan
Markdown yang berjalan di runtime terisolasi, satu container OpenSandbox per
notebook aktif ([arsitektur](docs/arch-20-lakespace-notebook.md)). DuckDB di dalam
kernel membaca data LakeSpace lewat proxy MySQL dengan role aktif user, read-only.

Sekali saja:

```bash
cd docker
# docker/.env: LAKESPACE_OPENSANDBOX_API_KEY=   (openssl rand -hex 32)
docker build -t lakespace-notebook-runtime:dev notebook-runtime
docker compose -p docker -f docker-compose-engine.yml up -d --no-deps opensandbox-server
```

Lalu di `backend/.env` (lihat `backend/.env.example`):

```bash
OPENSANDBOX_API_KEY=            # sama dengan LAKESPACE_OPENSANDBOX_API_KEY
NOTEBOOK_PROXY_ADDRESS=         # IP host dilihat dari container, OrbStack: 0.250.250.254
NOTEBOOK_SANDBOX_NETWORKS=      # OrbStack: 127.0.0.1/32,0.250.250.0/24
```

Runtime dijalankan oleh `lakespace-worker` (langkah 5), jadi worker harus hidup.
Di notebook, `con = lakespace.connect()` (tanpa import) sudah terhubung
ke semua catalog yang dilihat role aktif (`lakespace`, Postgres, Snowflake). Contoh
lengkap (baca tiga catalog, transformasi, merge ke LakeSpace dan Postgres) ada di
[`docs/examples/lakespace-tour.ipynb`](docs/examples/lakespace-tour.ipynb); upload
ke Workspaces untuk mencobanya. `con.write(...)`,
`con.merge_into(...)` dan `con.put(df, "@stage/path/file.parquet")` menulis
sebagai user tersebut. Menulis ke Postgres/Snowflake butuh *write credential*
di connection-nya: Catalog → Connections → ⋯ → Notebook writes.

Backend yang berjalan di host (`dev.sh`) tidak mengenal hostname jaringan
compose seperti `catalog-test-postgres`, padahal engine memakainya. Untuk
koneksi yang dibuka backend sendiri (metadata dan write-back), petakan host itu
di `backend/.env`; engine tetap memakai alamat aslinya:

```bash
CATALOG_DIRECT_HOSTS={"catalog-test-postgres":"lakespace-catalog-test-postgres.orb.local"}
```
Buka **Workspaces → Notebook**, lalu **Start** pada pil runtime. Sel pertama
siap kira-kira 10–20 detik setelah start. Tes kernel berjalan di dalam image:

```bash
docker run --rm --entrypoint python lakespace-notebook-runtime:dev -m pytest -q -p no:cacheprovider /opt/lakespace/tests
```

Cek ujung ke ujung terhadap stack dev yang sedang berjalan. Skrip membuat
notebook `live-check-*.ipynb` di Workspace user, menjalankan sel DuckDB, LakeSpace,
dan Python, lalu menghentikan runtime; password dibaca dari environment dan
tidak dicetak:

```bash
cd backend
read -rs LAKESPACE_PASSWORD && export LAKESPACE_PASSWORD
LAKESPACE_USER=lakespace_admin uv run --no-sync python scripts/notebook_live_check.py
```

---

## 4. Jalankan lakespace-scheduler

`lakespace-scheduler` adalah proses terpisah (bukan bagian dari FastAPI) yang
menghitung waktu cron/interval dan menyimpan reservasi, graph run, job serta
outbox secara atomik di PG. Redis membawa wakeup. Scheduler membaca timezone
engine dan menangani pemeliharaan Streams; eksekusi SQL task dimiliki worker.

Buka terminal baru:

```bash
cd "$(git rev-parse --show-toplevel)/backend"
uv run python -m app.scheduler
```

Prasyarat: authority PG terpasang dan epoch aktif, login scheduler benar,
gateway LakeSpace dan Redis dapat dijangkau. Startup tidak membuat tabel metadata.

Setting yang dibutuhkan (default sudah cukup untuk development):

```dotenv
REDIS_URL=redis://:lakespace_redis_2026@localhost:6379/0

SCHEDULER_POLL_INTERVAL_SECONDS=15
SCHEDULER_LEADER_LOCK_TTL_SECONDS=60
# Kosongkan (default) agar scheduler memakai timezone sesi engine yang
# dikonfirmasi gateway. Isi hanya untuk override.
# SCHEDULER_ENGINE_TIMEZONE=Asia/Jakarta

TASK_STREAM_KEY=lakespace:tasks:graph_runs
TASK_STREAM_GROUP=lakespace-workers
TASK_STREAM_MAXLEN=10000
```

Secara default `SCHEDULER_ENGINE_TIMEZONE` **kosong**, artinya scheduler
memakai timezone sesi engine. LakeSpace memasang `LAKESPACE_TIMEZONE` (default
`Asia/Jakarta`) pada setiap sesi gateway, dan gateway mengonfirmasi zona itu
saat readiness. Ini penting:
Timestamp PG memiliki timezone; hasil import mempertahankan instant berdasarkan
provenance writer dan clock binding yang telah ditinjau. Timezone engine masih
diperiksa untuk nilai engine tanpa timezone dan ekspresi SQL. Jangan mengganti
clock binding historis dengan timezone host saat ini.

Bila variabel ini **diisi**, saat start scheduler memverifikasinya terhadap
timezone engine tersebut dan **menolak start** bila tidak cocok (offset seperti `+07:00`
diterima sebagai sinonim zona IANA yang cocok). Override yang salah akan
menggeser semua anchor interval — kelalaian yang menjadi dasar NOVA-39 — jadi
lebih baik gagal saat start daripada diam-diam salah.

Hentikan dengan `Ctrl+C`. Hanya satu instance yang boleh jalan pada saat yang
sama — instance lain menunggu leader-lock dan tidak akan enqueue.

Untuk memverifikasi job masuk stream:

```bash
docker exec -it lakespace-redis redis-cli -a lakespace_redis_2026 XLEN lakespace:tasks:graph_runs
```

---

## 5. Jalankan lakespace-worker

`lakespace-worker` adalah proses terpisah yang mengonsumsi job graph-run dari Redis
Streams, mengklaim job durable, mengeksekusi node DAG yang siap, dan memajukan
state graph di PG. Setiap node SQL berjalan sebagai statement pada sesi gateway
LakeSpace: run manual memakai sesi user yang memicunya, sedangkan run terjadwal
memakai service principal worker yang bertindak sebagai pemilik task di bawah
role task tersebut. Gateway memeriksa role dan privilege setiap statement;
LakeSpace tidak mengganti role dan tidak memakai identitas layanan sebagai
pengganti pemilik task.

Untuk satu proses task (replikanya berbagi stream lewat consumer group):

```bash
cd "$(git rev-parse --show-toplevel)/backend"
uv run python -m app.worker --role task
```

Prasyarat:

- Authority PG dan epoch aktif, dengan login task yang sesuai.
- Gateway LakeSpace dan Redis dapat dijangkau. Setiap role menunggu gateway
  dan Redis siap paling lama 180 detik saat start, lalu keluar bila belum siap.
- Akun impersonasi worker (`WORKER_IMPERSONATION_USER`,
  `WORKER_IMPERSONATION_PASSWORD`, `WORKER_IMPERSONATION_ROLE`) sudah diisi.
  Role `task` dan `automation` menolak start tanpa ketiganya atau dengan akun
  `root`/`lakespace_admin`. Role worker itu memerlukan grant
  `IMPERSONATE` atas setiap pemilik task di policy store
  (`GRANT IMPERSONATE ON USER <user> TO ROLE <role>`,
  [POLICY_STORE.md](docs/architecture/native-engine/POLICY_STORE.md)).

Setting yang dibutuhkan (default sudah cukup untuk development):

```dotenv
REDIS_URL=redis://:lakespace_redis_2026@localhost:6379/0

TASK_STREAM_KEY=lakespace:tasks:graph_runs
TASK_STREAM_GROUP=lakespace-workers

WORKER_NAME=lakespace-worker
WORKER_TASK_POLL_INTERVAL_SECONDS=1
WORKER_TASK_POLL_TIMEOUT_SECONDS=14400
WORKER_HEARTBEAT_TIMEOUT_SECONDS=120
WORKER_RECONCILE_INTERVAL_SECONDS=30
WORKER_REGISTRY_KEY=lakespace:workers:heartbeats
WORKER_PROCESS_HEARTBEAT_INTERVAL_SECONDS=10
WORKER_PROCESS_STALE_SECONDS=30
```

Heartbeat proses di registry Redis membuat worker yang sedang idle tetap tampak
di **Monitoring → Cluster**. Scheduler dinilai dari leader lease PG aktif, sedangkan
Redis diperiksa dengan `PING`; tidak ada credential atau body task yang disimpan
di registry health ini.

Catatan operasional:

- **At-least-once.** Redis hanya transport; state sebenarnya ada di PG. Mengirim ulang job yang sama tidak mengeksekusi node dua kali —
  setiap transisi adalah conditional write pada state saat ini.
- **Restart-safe.** Kalau Redis di-flush atau worker mati di tengah node, baris
  `RUNNING` yang heartbeat-nya basi dianggap *abandoned* dan dievaluasi ulang
  oleh reconciler, bukan dipercaya. Tidak ada pekerjaan yang hilang permanen.
- **Tanpa credential di mana pun.** Tidak ada password di `CONFIG_TASK*`,
  stream, atau log; hanya id, state, dan timing.
- Hasil node SQL adalah hasil statement-nya di gateway. Script task
  (`BEGIN … END` atau `$$ … $$`) dijalankan statement demi statement dan
  berhenti pada kegagalan pertama; statement yang sudah berjalan tidak
  di-rollback.

### Semantik runtime `CREATE TASK`

Di LakeSpace engine, gateway mem-parse setiap statement task. `CREATE TASK`
biasa dengan body SQL menjadi task milik gateway. Scheduler aplikasi menyimpan
dan menjalankan task dengan body Python, task yang `AFTER` task aplikasi
(graph campuran), serta `ALTER`, `DROP` dan `EXECUTE TASK` atas task-task itu.
Task milik scheduler aplikasi dieksekusi worker dengan aturan berikut. Detail
lengkap + alasan keputusan ada di `docs/08-task-manager.md` § Runtime semantics.

- **`AFTER`** — urutan dependency biasa; join menunggu **semua** parent.
- **`FINALIZE`** — bukan dependency. Berjalan hanya setelah **seluruh dependency
  graph** selesai sukses, dan **di-skip bila graph gagal** (keputusan sadar: ia
  task engine, bukan callback; menjalankannya di atas run gagal akan menulis
  klaim palsu). Kegagalan finalizer sendiri menggagalkan graph.
- **`WHEN`** — false melewati node **dan** turunannya; error evaluasi
  menggagalkan node, bukan diam-diam di-skip.
- **`OVERLAP_POLICY`** — `skip` (default) menolak run baru saat satu run graph
  masih aktif; `queue` menundanya sampai run aktif selesai; `allow` menjalankan
  konkuren. Nilai tak dikenal berperilaku `skip`.

Task baru dibuat **SUSPENDED**: jadwal dan trigger stream baru berjalan setelah
`ALTER TASK <root> RESUME` (atau tombol Resume di Tasks). `EXECUTE TASK` tetap
bisa menjalankannya sekali. Task dengan `WHEN SYSTEM$STREAM_HAS_DATA('…')` tanpa
`SCHEDULE` dijalankan scheduler saat stream punya data; lihat
`docs/08-task-manager.md` § Stream-triggered tasks.

### LakeSpace Streams: akun stream writer

Di LakeSpace engine, perubahan stream adalah commit tabel sumber itu sendiri di
gateway, jadi tidak ada akun stream writer yang perlu dibuat. Script
`provision_stream_writer.py` untuk StarRocks dan Ranger sudah dihapus (W5).
Hanya penulisan lewat LakeSpace yang ditangkap; penulisan langsung ke engine membuat
stream `BLOCKED` sampai dibuat ulang. Perubahan yang belum dikonsumsi disimpan
`STREAM_RETENTION_DAYS` hari (default 14); lewat dari itu stream menjadi `STALE`.
Scheduler menjalankan pemeliharaan stream (tandai stale, bersihkan journal,
perbarui metrik) setiap `STREAM_MAINTENANCE_INTERVAL_SECONDS` (default 300).
Detail: `docs/sql_docs/13-lakespace-streams.md`.

Amati graph dan node run lewat read API berikut serta audit LakeSpace.
Metadata PG tidak tersedia melalui SQL pengguna; salinan `LAKESPACE_SYSTEM`
sebelum cutover tidak mencerminkan aktivitas runtime baru.

### Read API orkestrasi

Halaman Tasks memakai `/api/v1/task-orchestration`. Route lama `/api/v1/tasks`
membungkus surface task native StarRocks; di LakeSpace engine route itu selalu
menjawab `501` dan meminta SQL dijalankan di worksheet.

Graph di read API ini mencakup graph scheduler aplikasi dan task milik gateway.
Task gateway dibaca dengan `SHOW TASKS` dan `SHOW TASK RUNS` di sesi gateway
pemanggil dengan role aktifnya, jadi gateway yang menentukan task dan run mana
yang terlihat; `graph_id`-nya adalah `database.schema.name` task root.

```bash
# Daftar graph + root task, jumlah node, jadwal, overlap policy, run terakhir
curl -s -H "Authorization: Bearer $TOKEN" \
  localhost:8000/api/v1/task-orchestration/graphs | jq

# Definisi satu graph: node (termasuk finalizer) + edge dengan edge_kind
curl -s -H "Authorization: Bearer $TOKEN" \
  localhost:8000/api/v1/task-orchestration/graphs/<graph_id> | jq

# Riwayat graph run
curl -s -H "Authorization: Bearer $TOKEN" \
  localhost:8000/api/v1/task-orchestration/graphs/<graph_id>/runs | jq

# Satu graph run + node runs (error_message sudah di-redact)
curl -s -H "Authorization: Bearer $TOKEN" \
  localhost:8000/api/v1/task-orchestration/runs/<graph_run_id> | jq
```

Endpoint memakai prefix yang sama dengan API lain; ganti `localhost:8000` dengan
host backend Anda. Untuk graph scheduler aplikasi, otorisasi ditegakkan di
backend: pemanggil hanya melihat graph yang **setiap** task di dalamnya ia miliki
(`created_by`); role admin melihat semuanya. `graph_id` yang tidak dikenal
**atau** bukan milik pemanggil sama-sama `404`. Body task tidak pernah
dikembalikan, dan `error_message` di-redact.

Graph yang node-nya dimiliki beberapa user berbeda **sengaja** fail-closed:
tidak terlihat oleh non-admin mana pun. Ini disengaja karena graph bisa tersusun
dari node yang bukan milik pembuatnya (`CREATE TASK x AFTER a` tidak memeriksa
pemilik `a`); aturan yang lebih longgar akan membuat satu pemilik membaca
definisi task pemilik lain — `when_expr`, jadwal, dan `created_by`-nya.

Untuk memverifikasi worker mengonsumsi:

```bash
docker exec -it lakespace-redis redis-cli -a lakespace_redis_2026 XPENDING lakespace:tasks:graph_runs lakespace-workers
```

### Rekonsiliasi

Reconciler berjalan **di dalam proses `lakespace-worker`**, setiap
`WORKER_RECONCILE_INTERVAL_SECONDS` (default 30 detik), sebagai task latar
terpisah dari loop konsumsi sehingga node yang lambat tidak menahan pemulihan.
Setiap pass:

1. **State native.** Di StarRocks, node SQL dulu berjalan sebagai task native
   dan reconciler membaca jejaknya dari engine. Di LakeSpace engine setiap node
   berjalan sebagai statement pada sesi gateway, jadi tidak ada run native:
   observer default tidak membaca apa pun dari engine dan langkah ini tidak
   menulis apa pun.
2. **Node yang heartbeat-nya berhenti.** `Reconciler.abandon_stale_nodes`
   men-transisi kondisional setiap baris `running` yang `heartbeat_at`-nya
   lewat `WORKER_HEARTBEAT_TIMEOUT_SECONDS` menjadi `abandoned`, dengan audit
   `NODE_ABANDONED`. Worker yang mati berhenti menstempel heartbeat, jadi ini
   sinyal durable bahwa run hilang; node sehat tidak terkena karena workernya
   terus menstempel heartbeat.
3. **Penyelesaian node abandoned.** Node abandoned menahan graph run tetap
   `running`. Setelah batas waktu efeknya lewat (timeout heartbeat ditambah
   `WORKER_TASK_POLL_TIMEOUT_SECONDS` untuk node SQL, atau
   `TASK_PYTHON_TIMEOUT_SECONDS` plus margin untuk node Python), graph run diselesaikan `failed` dan node tetap `abandoned`
   dengan penjelasan. Node tidak dijalankan ulang: hasil yang tidak diketahui
   dilaporkan, tidak diulang.
4. **Re-enqueue delivery yang hilang** (Redis flush, scheduler mati di antara
   menyimpan dan mengirim, atau worker mati).

Idempoten: dua kali reconcile pada state yang sama tidak mengubah apa pun,
karena setiap transisi adalah conditional write. Tidak ada setting tambahan
yang wajib.

---

## 6. Login ke LakeSpace

Buka:

[http://localhost:5173/sign-in](http://localhost:5173/sign-in)

Instalasi baru belum punya user. Buat administrator pertama sekali dari folder
`backend`:

```bash
cd backend
python -m app.modules.auth.first_admin --user <nama> --password-out <file>
```

Perintah ini membuat user dengan role `accountadmin` dan password sementara acak
yang ditulis ke `<file>` (hanya bisa dibaca pemiliknya). Login dengan user dan
password itu, lalu ganti password saat diminta. Hapus file tersebut setelahnya.
User berikutnya dibuat dari halaman Access. Detailnya ada di
[USER_STORE.md](docs/architecture/native-engine/USER_STORE.md).

---

## Mode Development Cepat (hot reload)

Selama development, infrastruktur (PG17, LakeSpace engine, Redis, object store
RustFS) yang berjalan di Docker. Backend, scheduler, worker, dan Vite
berjalan di host lewat satu perintah, sehingga perubahan kode langsung berlaku
tanpa rebuild image:

```bash
cd "$(git rev-parse --show-toplevel)"
# Sekali, jika profile app pernah dijalankan:
docker compose -p docker -f docker/docker-compose-engine.yml stop \
  lakespace-backend lakespace-worker lakespace-ml-worker lakespace-notebook-worker \
  lakespace-automation-worker lakespace-autopilot-worker \
  lakespace-maintenance-worker lakespace-outbox-worker
UV_NO_SYNC=1 ./dev.sh
```

- Web dan query memakai `uvicorn --reload` yang mengawasi `backend/app`.
  Proxy MySQL berjalan sebagai proses tersendiri. `--split` tetap diterima
  untuk kompatibilitas; pemisahan ini adalah perilaku default.
- Scheduler dan `lakespace-worker` dijalankan lewat
  `watchfiles` dan restart sendiri saat file Python di `backend/app` berubah.
- Vite me-reload UI seperti biasa.
- `UV_NO_SYNC=1` menjaga venv host apa adanya. Di macOS yang tidak bisa memuat
  scipy versi lock (`dlopen ... zero-fill section type`), pasang versi yang
  bisa dimuat dan selalu jalankan dengan variabel ini:
  `cd backend && VIRTUAL_ENV=.venv uv pip install scipy==1.17.1`.
- Log tiap proses ada di `.dev-logs/` dengan izin `600`. Ctrl+C menghentikan
  admission dan memberi proses serta turunannya hingga 50 detik untuk keluar.
- Launcher menolak port yang bertabrakan, lalu menunggu readiness web/query,
  metadata epoch, heartbeat worker dan frontend. Batas startup diatur melalui
  `DEV_STARTUP_SECONDS` (default 240). Startup yang gagal keluar nonzero dan
  membersihkan proses yang sudah dimulai. `--kill` hanya menghentikan listener
  dari checkout ini; listener milik checkout lain harus dihentikan oleh pemiliknya.

Setelah cutover tervalidasi, konfigurasi runtime host juga memerlukan
`LAKESPACE_METADATA_HOST`, `LAKESPACE_METADATA_PORT`, `LAKESPACE_METADATA_SSLROOTCERT`,
`LAKESPACE_METADATA_SCHEMA_VERSION`, dan `LAKESPACE_METADATA_EPOCH`. Gunakan tepat satu
`LAKESPACE_METADATA_PASSWORDS` atau `LAKESPACE_METADATA_PASSWORDS_FILE`; isinya JSON
login workload ke password. File harus milik user proses dengan izin `600`,
bukan symlink. Field runtime PG yang dikenal boleh berada di `backend/.env`
bersama konfigurasi aplikasi; masing-masing dibaca dan divalidasi oleh pemiliknya.
Field yang tidak dikenal tetap ditolak tanpa menampilkan nilainya. Jangan masukkan
login owner/migrator. `dev.sh` memeriksa
konfigurasi seluruh role sebelum memulai aplikasi; `--no-infra-check` hanya
melewati probe infrastructure, bukan validasi metadata atau readiness.

Gunakan schema version dan epoch dari manifest cutover yang tervalidasi.
Jangan membuat epoch sendiri atau memakai fixture tes untuk menjalankan data
development. Status aktivasi dan hasil startup tercatat di
[laporan cutover](docs/reports/production-refactor/importer-agent-cutover/README.md).

Jangan jalankan container aplikasi dan `dev.sh` bersamaan: keduanya memakai
port 8000 dan worker yang sama akan berebut antrean run.

## Urutan Startup Harian

Periksa `docker compose ls` dan `docker ps`, lalu gunakan konfigurasi proyek
infrastruktur yang sudah ada. File PG deployment berada di luar Git; restart
harus memakai file yang sama dan volume yang sama. Jangan menggantinya dengan
fixture tes atau menyalakan stack kedua.

Setelah infrastruktur sehat dan konfigurasi PG sesuai epoch deployment, jalankan
satu terminal dari root repository:

```bash
./dev.sh
```

Scheduler dan seluruh worker wajib berjalan untuk flow background; launcher
memulai semuanya. Perintah individual pada bagian sebelumnya berguna untuk
diagnosis, bukan pengganti startup harian ini.

Job task memakai PG dan Redis wakeup.
Penambahan replika harus mengikuti gate claim/fencing dan recovery workload. Pastikan
backend dan worker memakai nilai `FERNET_KEY`, `REDIS_URL`, dan
`LAKESPACE_CONFIG_PATH` yang sama.
Jika koneksi sumber memakai `secret_ref`, worker juga harus memiliki konfigurasi
dan akses ke penyedia secret yang sama dengan backend. Worker membuka koneksi
ke cluster sumber dan menyelesaikan referensi secret saat job berjalan.

Untuk deployment Compose dengan profil `app`, `docker-compose-engine.yml`
menjalankan `lakespace-worker` bersama backend. Isi kredensial akun worker khusus
(`WORKER_IMPERSONATION_USER`, `WORKER_IMPERSONATION_PASSWORD` dan
`WORKER_IMPERSONATION_ROLE`) di `docker/.env` sebelum mengaktifkan profil
tersebut; role `task` dan `automation` menolak start tanpa ketiganya. Jangan gunakan akun `root` atau `lakespace_admin`.

Otomasi agen terjadwal di Studio juga berjalan di `lakespace-worker`, sebagai pemilik
jadwal. Di LakeSpace engine, gateway memeriksa privilege `IMPERSONATE` atas
pemilik itu dari policy store; berikan dengan `GRANT IMPERSONATE` untuk setiap
pemilik yang jadwalnya perlu berjalan.

Studio's Mission workflow, Actions, quality monitoring, and analysis workspace
are always on; there are no rollout flags. The analysis workspace still needs
an isolated executor: the shipped one reports `BLOCKED_BY_INFRASTRUCTURE` and
execution returns `503` until a reviewed isolated executor is configured. Each
process logs its Studio capability snapshot at startup, and Studio's Business
workflow capability view shows the same state.

Kemudian buka:

```text
http://localhost:5173
```

---

## Upgrade: metric, header dan key Redis LakeSpace

Mulai rebrand R5c, metric Prometheus memakai prefiks `lakespace_` (misalnya
`lakespace_http_requests_total`). Dashboard Grafana dan alert di
`docker/observability` sudah memakai nama baru. UID dan URL dashboard tidak
berubah. Query atau dashboard buatan sendiri yang masih memakai `nova_*` perlu <!-- rebrand-r8: keep -->
diganti dengan nama barunya. Header respons run Agent sekarang
`X-LakeSpace-Run-ID`.

Key Redis pindah dari `nova:` ke `lakespace:`. Sesi login, state worksheet, <!-- rebrand-r8: keep -->
data token, sesi delegated dan sesi job ML yang dibuat sebelum upgrade
dipindahkan saat pertama kali dibaca, jadi tidak ada yang perlu login ulang.
Saat startup, satu proses memegang leader lock dan memindahkan key runtime
notebook sekali. Web dan worker notebook menunggu sampai pemindahan selesai. Lock, cache dan stream wakeup dibuat ulang dengan nama baru.

Hentikan semua proses versi lama sebelum proses versi baru start. Jangan menjalankan
proses lama dan baru bersamaan.

---

## Upgrade nama service dan konfigurasi LakeSpace

Hentikan proses lama sebelum menyalakan versi baru. Gunakan nama project Compose
yang sama agar volume data yang terpasang tetap sama. Periksa nama fisik volume di
hasil `docker compose config`. Ganti referensi file konfigurasi lokal menjadi
`lakespace.yaml`, sesuaikan bind mount dan hostname service, lalu build image
dengan tag baru. Untuk volume engine yang sudah berisi sertifikat, ikuti
[rotasi sertifikat offline](docker/lakespace-engine/README.md#offline-certificate-rotation).

## Menghentikan LakeSpace

Hentikan launcher `dev.sh` dengan `Ctrl+C`; launcher meneruskan shutdown ke
seluruh proses miliknya.

Untuk menghentikan infrastruktur, gunakan proyek Compose beserta daftar file
deployment yang sama seperti saat start. Pertahankan semua volume dan file
private PG. Reset volume atau reseed memerlukan otorisasi terpisah; jangan
melakukannya sebagai bagian shutdown atau restart harian.

---

## Development Checks

### Backend

```bash
cd backend
uv run pytest tests/unit --cov=app
uv run mypy app
# Jalankan Ruff pada file Python yang berubah; full-tree Ruff bersifat report-only.
```

Aplikasi tidak lagi memiliki grammar SQL; sintaks baru masuk lewat frontend SQL
engine (`engine/crates/lakespace-sql`).

Test khusus `lakespace-scheduler` (unit, tanpa engine/Redis):

```bash
cd backend
uv run pytest tests/unit/test_task_schedule.py \
              tests/unit/test_task_scheduler_tick.py \
              tests/unit/test_task_scheduler_leader_lock.py
```

Test khusus `lakespace-worker` (unit, tanpa engine/Redis):

```bash
cd backend
uv run pytest tests/unit/test_task_orchestration_dag.py \
              tests/unit/test_task_orchestration_worker.py
```

Test integrasi task di gateway (marker `gateway`). Test ini menjalankan binary
gateway di loopback (`LAKESPACE_GATEWAY_BIN`, atau hasil
`cargo build -p lakespace-gateway` di `engine/target`) terhadap catalog stack
sekali pakai di `engine/catalog-stack` (`LAKESPACE_INSPECT_TEST_CATALOG`), dan
skip otomatis bila salah satunya tidak ada.

- `test_task_graphs_stack.py`: task dari `CREATE TASK` biasa tampil di
  halaman Tasks, dibaca dengan `SHOW TASKS`/`SHOW TASK RUNS` di sesi gateway
  pemanggil, dan aksi Run, Suspend, Resume serta Delete berjalan sebagai
  statement di jalur SQL yang di-govern.
- `test_task_worker_owner_run_stack.py` (juga marker `metadata_pg`): run
  terjadwal berjalan sebagai pemilik task lewat grant `IMPERSONATE` di policy
  store, dan ditolak setelah grant dicabut. Test ini juga butuh PG17 sekali
  pakai (`LAKESPACE_TEST_METADATA_ADMIN_DSN` dan
  `LAKESPACE_TEST_METADATA_DISPOSABLE=acknowledged`) dan skip tanpa itu.

```bash
cd backend
uv run pytest tests/integration/test_task_graphs_stack.py \
              tests/integration/test_task_worker_owner_run_stack.py -m gateway -v -rs
```

Test rekonsiliasi (unit, tanpa engine/Redis):

```bash
cd backend
uv run pytest tests/unit/test_task_reconciler.py
```

Suite integrasi memakai fixture PG nyata dan stack gateway sesuai
[CI](.github/workflows/ci.yml). Fixture dapat memasang ulang schema, menulis data
uji atau mengganti akun melalui seed. Jalankan suite reseed/fault hanya di CI
atau environment disposable yang sudah diotorisasi. Jangan menunjuknya ke
metadata PG hasil cutover.

Sebelum perintah Docker, periksa `docker compose ls` dan `docker ps`, lalu
identifikasi setup/teardown fixture. Jangan membuat stack engine kedua untuk
menghindari port yang sudah dipakai. Pemeriksaan read-only dan smoke yang
membuat resource disposable miliknya sendiri dapat memakai stack development.
Tes yang skip atau tidak memiliki prerequisite tidak dihitung lulus.

### Frontend

```bash
cd frontend
pnpm build
pnpm lint
```

Test frontend menggunakan Playwright. Install Chromium sebelum menjalankannya:

```bash
pnpm test:browser:install
pnpm test
```

---

## Troubleshooting

### Port sudah digunakan

Periksa proses yang memakai port:

```bash
lsof -i :5173
lsof -i :8000
lsof -i :8001
lsof -i :4406
```

Frontend LakeSpace menggunakan `5173`, web `8000`, query `8001` dan proxy MySQL
`4406`. `./dev.sh` menolak start bila salah satu port sudah dipakai; port bisa
diganti dengan `FRONTEND_PORT`, `BACKEND_PORT`, `QUERY_PORT` dan `PROXY_PORT`.

### Backend gagal terhubung ke LakeSpace gateway

Pesan yang menyebut setting, misalnya `LAKESPACE_GATEWAY_LOCATION is required`
atau `LAKESPACE_GATEWAY_TLS_ROOT_CERTS cannot be read`, berarti konfigurasi
gateway di `backend/.env` belum lengkap (lihat bagian 2). Pesan
`The LakeSpace gateway is not ready` berarti gateway belum bisa dijangkau atau
belum siap; `refuses the configured time zone` berarti gateway menolak
`LAKESPACE_TIMEZONE`.

Periksa container engine:

```bash
cd docker
docker compose -f docker-compose-engine.yml --profile lakespace-engine ps -a
docker compose -f docker-compose-engine.yml --profile lakespace-engine logs --tail 100 lakespace-engine-bootstrap
docker compose -f docker-compose-engine.yml --profile lakespace-engine logs --tail 100 lakespace-gateway
```

Bootstrap berhenti bila ada secret engine yang kosong, dan gateway tidak start
sebelum bootstrap selesai. Polaris dan gateway butuh waktu lebih lama daripada
service lain pada startup pertama. Bila gateway sehat tetapi menolak setiap
identitas, periksa file policy gateway (bagian 1).

### Backend gagal terhubung ke Redis

Pastikan password di `backend/.env` sama dengan `REDIS_PASSWORD` pada
`docker/.env`.

Format URL Redis dengan password:

```dotenv
REDIS_URL=redis://:PASSWORD@localhost:6379/0
```

### Login menghasilkan network error

Periksa backend:

```bash
curl http://localhost:8000/health
```

Kemudian pastikan frontend dijalankan melalui `pnpm dev`, karena proxy `/api`
dikonfigurasi oleh Vite.

### Perubahan frontend tidak tampil

Hentikan lalu jalankan kembali Vite:

```bash
pnpm dev
```

Jika dependency berubah:

```bash
pnpm install
```

### Reset environment lokal

```bash
cd docker
docker compose -f docker-compose-engine.yml --profile lakespace-engine down -v
docker compose -f docker-compose-engine.yml --profile lakespace-engine up -d
```

Perintah tersebut menghapus seluruh data development sebelumnya, termasuk lake,
katalog Polaris, database engine dan CA engine; bootstrap menerbitkan CA baru,
jadi `LAKESPACE_GATEWAY_TLS_ROOT_CERTS` harus menunjuk ke CA yang baru.
Metadata PG LakeSpace berada di luar file Compose ini dan tidak ikut terhapus.
