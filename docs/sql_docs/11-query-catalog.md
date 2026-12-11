# 11 — Katalog Query LakeSpace & Semantik Engine LakeSpace

> Katalog konstruksi SQL yang dapat dikirim melalui LakeSpace, siapa yang menanganinya, dan bentuk yang sekarang diterima engine LakeSpace.

- **Engine:** satu engine, engine LakeSpace (Rust). Dialek: [ADR-002](../architecture/native-engine/ADR-002-lakespace-sql-dialect.md), di-parse dan di-plan oleh crate `lakespace-sql`, dijalankan oleh gateway (Flight SQL). Grammar normatif: [grammar LakeSpace SQL](../architecture/native-engine/grammar/README.md). StarRocks (dulu pin `4.1.4`) dan Ranger sudah dihapus pada cutover W5 (7 Desember 2026).
- **Kanal eksekusi:** SQL Workspace (UI) → `POST /api/v1/query/execute`; atau MySQL proxy port 4406 (TLS wajib, user dari user store LakeSpace). Gateway tidak punya port host.
- **Kredensial:** dokumen ini **tidak memuat** nilai kredensial; semua contoh memakai placeholder.

---

## Peta kelas statement

App tidak lagi punya grammar SQL sendiri. Setiap statement dianalisis gateway (`AnalyzeStatements`) pada sesi pemanggil; lihat [01 — The SQL Pipeline](01-dialect-pipeline.md).

| Kelas | Ditangani oleh | Catatan |
|---|---|---|
| SQL reguler (query, DML, DDL, `SHOW`, `DESCRIBE`) | Gateway, pada sesi pemanggil | Hak akses, row access dan masking dari policy store |
| `@stage[/path]`, `LIST`, `REMOVE`, `GET`, `PUT`, `COPY INTO` | Gateway (stage adalah objek schema) | Kunci storage per stage dikeluarkan gateway; tidak ada `FILES()` |
| `CREATE MODEL ... AS query` | App (`gateway_models.train_from_analysis`) setelah analisis gateway | Query training dijalankan sebagai pemanggil |
| `TABLE(PREDICT(...))`, `TABLE(FORECAST(...))` | Gateway, yang meminta jawaban model ke app | Menggantikan `ML_PREDICT`/`ML_FORECAST` |
| `AI_*` (7 fungsi) | Gateway, yang meminta batch ke app | Bukan UDF; tidak ada `ai_query()` |
| `CREATE/ALTER/DROP TASK` | Gateway; app hanya untuk task yang dimiliki scheduler app (Python, atau `AFTER` task milik app) | `WHEN STREAM s HAS DATA` |
| `CREATE/ALTER/DROP USER` | App (user store di `lakespace_meta`) | |
| `CALL SYSTEM$...` | App menjawab sebagai pemanggil | |
| Metadata kontrol (`lakespace_meta`) | Tidak dapat dibaca lewat SQL user | Dulu `LAKESPACE_SYSTEM.*` |

---

## 1. `@stage` — referensi file

**Bentuk yang user tulis:**
```
@landing
@landing/
@landing/2026/orders.csv
@sales.public.landing/2026/
```
Nama stage adalah nama objek biasa (satu sampai tiga bagian, dilengkapi dari database dan schema sesi); path dimulai setelah `/` pertama (`parse_stage_ref`, `engine/crates/lakespace-sql/src/parser/statements.rs`). Bentuk lama `@stage1.data.csv` **bukan** path: titiknya membuat nama stage berkualifikasi. Stage hanya dikenali tepat setelah `FROM`/`JOIN` dan sebagai stage dari `COPY INTO`, `LIST`, `REMOVE`, `GET`, `PUT`; teks dalam literal atau komentar bukan stage.

**Membaca file:**
```sql
SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
```
- Butuh `READ` pada stage; dicek saat planning. Format dari `FORMAT` pada pembacaan, atau dari stage; tanpa keduanya → `LAKESPACE_INVALID_PROPERTY`. Tidak ada deteksi dari ekstensi file.
- Kolom CSV berupa teks bernama `$1`, `$2`, ... (header tidak mengganti nama kolom). Kolom Parquet/JSON memakai namanya sendiri.
- Paling banyak 1000 file per query (`LAKESPACE_RESOURCE_EXHAUSTED`); path tanpa file → `LAKESPACE_OBJECT_NOT_FOUND`.

**Kredensial:** setelah cek hak akses, gateway mengeluarkan kunci STS berumur pendek hanya untuk stage itu (storage user `stage_vendor` milik database). Kunci tidak pernah keluar dari gateway; SQL, plan, hasil dan audit tidak memuatnya.

**Batasan/error path:**
- Stage tidak dikenal atau tidak terlihat oleh role → `LAKESPACE_OBJECT_NOT_FOUND` (jawaban sama).
- Stage eksternal (lewat `CONNECTION` S3) hanya bisa dibaca; `REMOVE`, `PUT`, `COPY INTO @stage` → `LAKESPACE_FEATURE_UNSUPPORTED`.
- `REMOVE` dan `COPY INTO @stage` (unload) butuh konfirmasi; MySQL proxy tidak mengizinkan export ke stage.

**Bukti uji:** conformance `NSQL-STG-001`..`NSQL-STG-009` (`engine/crates/lakespace-sql/conformance/registry.tsv`, semua `pass`); `engine/crates/lakespace-sql/tests/it/stage_reads.rs`, `stages.rs`, `copy.rs`, `unload.rs`.

Rincian: [02 — Stage Queries](02-stage-queries.md).

---

## 2. `CREATE MODEL` — DDL training

**Bentuk** ([grammar DDL §6](../architecture/native-engine/grammar/ddl.md)):
```sql
CREATE [OR REPLACE] MODEL [IF NOT EXISTS] <name>
  TYPE = FORECAST | CLASSIFICATION | REGRESSION | ANOMALY | CLUSTERING
  [TARGET = <column>]
  [TIMESTAMP_COLUMN = <column>]
  [SERIES = (<column>)]
  [OPTIONS = (ALGORITHM = '...', FEATURES = (...), HYPERPARAMETERS = '<json>',
              TEST_SIZE = 0.2, HORIZON = 14, FREQUENCY = '...', MODE = 'fast')]
  AS <query>
```
Gateway mem-parse statement dan mengembalikan detail `model`; app (`backend/app/modules/ml_engine/gateway_models.py`) meminta `AuthorizeCreateModel` (`CREATE MODEL` pada schema aktif) lalu menjalankan query training sebagai pemanggil.

**Validasi/error path:** nama model satu bagian; `SERIES` satu kolom; `OPTIONS` hanya menerima `ALGORITHM`, `FEATURES`, `HYPERPARAMETERS`, `TEST_SIZE`, `HORIZON`, `FREQUENCY`, `MODE`; `COMMENT` ditolak. `CREATE MODEL` tanpa `OR REPLACE` menolak model yang sudah ada. Training tabular butuh minimal 10 baris. Statement yang ditolak memberi kode `model_statement_refused`.

**Output kolom:** `model_id, model_name, model_type, algorithm, version, status, training_rows, feature_columns, metrics`.

**Penyimpanan:** `lakespace_meta.ml_models` dan `lakespace_meta.ml_model_versions` (artefak di artifact store; baris versi memuat URI, sha256 dan ukuran). SQL training disimpan dalam bentuk redacted.

**Sintaks lama:** `CREATE ML_MODEL` dari era StarRocks sudah tidak ada; jalur `QueryService` menolaknya (juga `ML_PREDICT(`, `ML_FORECAST(`, `ML_MATERIALIZE(`) dengan `ML_SYNTAX_REFUSED`.

**Bukti uji:** `backend/tests/unit/test_ml_gateway_models.py`. Rincian: [03 — ML Model DDL](03-ml-model-ddl.md).

---

## 3. `AI_*` — 7 fungsi LLM

Daftar: `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`, `AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE`, `AI_FILTER` ([grammar AI functions](../architecture/native-engine/grammar/ai_functions.md)).

| Fungsi | Argumen | Hasil |
|---|---|---|
| `AI_COMPLETE` | `prompt` | `STRING` |
| `AI_SENTIMENT` | `text` | `STRING` (JSON sentiment) |
| `AI_CLASSIFY` | `text, categories` | `STRING` |
| `AI_SUMMARIZE` | `text` | `STRING` |
| `AI_EXTRACT` | `text, json_schema` | `STRING` (JSON) |
| `AI_TRANSLATE` | `text, language` | `STRING` |
| `AI_FILTER` | `text, criteria` | `BOOLEAN` |

**Semantik engine LakeSpace.** Gateway menjalankan fungsi per batch (16 baris) dan memanggil `POST /api/v1/internal/llm/functions/{type}` di app dengan user, role aktif dan query ID pemanggil. App memilih alias fungsi, model dan provider, lalu merender prompt. Batas per statement: 4 request bersamaan, 10.000 baris, 1.000.000 token, 60 detik per request; lewat batas → `LAKESPACE_RESOURCE_EXHAUSTED`. Fungsi volatile, tidak pernah di-cache. `AI_FILTER` mengembalikan `BOOLEAN`, jadi tulis `WHERE AI_FILTER(...)`.

**Error path bila belum dikonfigurasi:** tanpa alias → `LAKESPACE_FEATURE_UNSUPPORTED`; alias/model/provider dimatikan → `LAKESPACE_PERMISSION_DENIED`. Tidak ada lagi UDF placeholder yang mengembalikan teks `ERROR: ...`.

**Keamanan:** API key provider terenkripsi di `lakespace_meta` dan tidak pernah dikembalikan plaintext. Gateway hanya memegang alamat API internal dan token layanan internal; key tidak pernah masuk ke engine.

Rincian: [05 — AI Functions](05-ai-functions.md).

---

## 4. Prediksi dan forecast ML

**Bentuk** ([grammar query §2.6](../architecture/native-engine/grammar/query.md)):
```sql
SELECT "timestamp", prediction, lower, upper
FROM TABLE(FORECAST(MODEL => daily_demand, HORIZON => 14, LEVEL => 80));

SELECT id, prediction
FROM TABLE(PREDICT(MODEL => churn,
                   INPUT => (SELECT id, visits, spend FROM customers)));
```
Gateway menjalankan query `INPUT` sebagai pemanggil (grant, row filter dan mask berlaku) dan meminta jawaban model ke app (`/api/v1/internal/ml/functions/forecast|predict`). `PREDICT` mengirim baris per batch 1000, paling banyak 1.000.000 baris, timeout 120 detik.

**Status sintaks lama:** `ML_PREDICT`, `ML_PREDICT_TABLE` dan `ML_FORECAST` tidak ada di engine LakeSpace. SQL Workspace menolak pemanggilannya (admission gateway); jalur `QueryService` menolak sintaks ML lama dengan `ML_SYNTAX_REFUSED`. REST tetap tersedia: `POST /api/v1/ml/predict`, `/predict/batch`, `/forecast`.

**Bukti uji:** conformance `NSQL-ML-001`..`NSQL-ML-004` (semua `pass`, `engine/crates/lakespace-sql/tests/it/ml_functions.rs`). Rincian: [04 — ML Predict & Forecast](04-ml-predict-evaluate.md).

---

## 5. Metadata LakeSpace (dulu `LAKESPACE_SYSTEM`)

Database `LAKESPACE_SYSTEM` di StarRocks sudah tidak ada. Metadata kontrol sekarang hanya ada di PostgreSQL 17 (`lakespace_control`, schema `lakespace_meta`) dan **tidak** dapat diakses sebagai koneksi SQL user. Contoh query `SELECT ... FROM LAKESPACE_SYSTEM.ML_MODELS` atau `LAKESPACE_SYSTEM.AUDIT_LOG` tidak lagi berlaku.

| Data | Sekarang |
|---|---|
| Model ML | `lakespace_meta.ml_models`, `ml_model_versions`, `ml_model_aliases`; lewat API: `GET /api/v1/ml/models` |
| Audit | `lakespace_meta.audit_log`; lewat API: `GET /api/v1/query/history` |
| Provider/model/alias AI | `lakespace_meta.config_ai_providers`, `config_ai_models`, `config_model_aliases`; lewat API `/api/v1/ai/...` |
| Task | `lakespace_meta.config_tasks` dkk. untuk scheduler app; task engine lewat `SHOW TASKS` dan `information_schema.tasks` / `task_runs` |
| Stage | Objek schema engine: `SHOW STAGES`, `DESCRIBE STAGE` |

**Discovery lewat SQL:** `SHOW DATABASES | SCHEMAS | TABLES | VIEWS | STAGES | STREAMS | TASKS | LOADS | ...` dan view `information_schema` engine (`databases`, `schemata`, `tables`, `views`, `columns`, `streams`, `tasks`, `dynamic_tables`, `task_runs`, `loads`). Semuanya hanya menampilkan objek yang boleh dilihat role aktif.

Rincian: [06 — LakeSpace Metadata](06-lakespace-system-tables.md).

---

## 6. Grammar

- Grammar StarRocks yang di-vendor (`backend/app/sql_dialect/grammar/StarRocks.g4`) dan parser ANTLR di app sudah dihapus pada W5 R11.
- Grammar sekarang adalah grammar dialek LakeSpace di [docs/architecture/native-engine/grammar/](../architecture/native-engine/grammar/README.md), diimplementasikan parser `lakespace-sql` (`engine/crates/lakespace-sql/src/parser/`). Status per fitur ada di `engine/crates/lakespace-sql/conformance/registry.tsv`.
- `@stage`, `CREATE MODEL`, `TABLE(PREDICT/FORECAST)`, `AI_*` dan `CREATE TASK ... WHEN STREAM s HAS DATA` adalah bagian dari grammar itu, bukan ekstensi app.

---

## 7. Sintaks era StarRocks yang tidak diterima lagi

- `FILES(...)` dan URL storage di SQL user — pakai `@stage`.
- `CREATE ML_MODEL`, `ML_PREDICT(...)`, `ML_FORECAST(...)` — pakai `CREATE MODEL` dan `TABLE(PREDICT/FORECAST(...))`.
- `ai_query()` dan `DROP/CREATE GLOBAL FUNCTION` untuk fungsi AI — fungsi AI dilayani gateway.
- Routine Load — ditolak (`ROUTINE_LOAD_RETIRED`); pakai `COPY INTO` atau pipe.
- `TRUNCATE` — parser menyarankan `DELETE FROM` atau `INSERT OVERWRITE`.

---

## Yang belum terverifikasi

- [BELUM TERVERIFIKASI] Contoh SQL di dokumen ini diambil dari grammar normatif dan kode parser; belum dijalankan terhadap stack engine LakeSpace hidup dalam tugas ini.
- [BELUM TERVERIFIKASI] Perilaku stage, `CREATE MODEL` dan `AI_*` lewat MySQL proxy (4406) dibandingkan SQL Workspace, di luar aturan yang terlihat di kode (`allow_stage_export` tidak diberikan proxy).
