# NOVA NATIVE ENGINE - PANDUAN SPESIFIKASI (BAHASA INDONESIA)

**Versi:** 2.0-draft | **Tanggal:** 27 November 2026 (konten V1 dipertahankan) | **Status:** Rancangan target, belum audit implementasi codebase saat ini.

Paket ini adalah spesifikasi engineering untuk menggantikan StarRocks di Nova dengan **Apache DataFusion + Apache Ballista** dan membangun **Nova SQL Language Engine**, **managed Iceberg storage**, **transaksi**, **Stream/Task/Dynamic Table**, serta **automatic table maintenance** secara native.

> **V2:** Mulai dari bagian 13 panduan ini dan Master Spec bagian 25, lalu baca seluruh dokumen terkait. Kontrak V2 mengikat dan mempertegas desain V1.

## 1. Cara membaca dokumen

1. `NOVA_NATIVE_ENGINE_MASTER_SPEC.md`: spesifikasi utama yang mengikat keputusan arsitektur, seluruh alur SQL, SELECT terdistribusi, DML, transaksi, maintenance, stream/task, security, metadata, deployment, QA, migrasi dan risiko.
2. `BENCHMARK_PROTOCOL.md`: metode pengujian engine yang reproducible, benchmark fairness, data/dataset, cold-vs-warm cache, concurrency, chaos, metrik, definisi hasil, dan go/no-go migrasi.
3. `IMPLEMENTATION_HANDOFF.md`: pembagian pekerjaan untuk engineering/coding agent, urutan milestone, artefak wajib, pengujian dan quality gates.

Dokumen utama sengaja memakai **technical English** agar kontrak API, nama modul, dan instruksi engineering dapat langsung dipakai tim pengembang dan coding agent lintas platform. Panduan ini menjelaskan keputusan serta alurnya dalam Bahasa Indonesia.

## 2. Arsitektur final

```mermaid
flowchart TB
  U["Nova Studio / Dataviz / Notebook / SQL Client"]
  G["Nova SQL Gateway + Session + Security"]
  L["Nova SQL Language Engine: Parser / AST / Semantics"]
  Q["Nova Durable Query Coordinator"]
  B["Ballista Scheduler: DAG / AQE / Tasks"]
  E1["Worker 1: DataFusion + Arrow"]
  E2["Worker 2: DataFusion + Arrow"]
  EN["Worker N: DataFusion + Arrow"]
  P["Polaris / Iceberg REST Catalog"]
  M["PostgreSQL Nova System State"]
  O["Object Storage: Parquet + Iceberg"]
  S["Nova Services: Stream / Task / Dynamic / Maintenance"]
  U --> G --> L --> Q --> B
  L --> S --> M
  Q --> M
  B --> E1 & E2 & EN
  E1 & E2 & EN --> O
  L -.-> P
  S --> P
  P --> O
```

- **DataFusion** adalah mesin yang benar-benar menjalankan JOIN, filter, GROUP BY, window, sort dan physical operators di dalam proses executor.
- **Ballista** membagi dan menjadwalkan pekerjaan DataFusion menjadi stages/tasks pada banyak proses/mesin. Jadi bukan query engine kedua.
- **Iceberg** mengatur isi tabel melalui snapshots/manifests/metadata dan atomic per-table commits.
- **Parquet** menyimpan baris/kolom secara fisik sebagai file.
- **Polaris** menyimpan dan memvalidasi referensi metadata Iceberg; bukan scheduler compaction.
- **PostgreSQL** menyimpan state Nova: query jobs, leases, stream offsets, tasks, maintenance, audit.
- **S3-compatible object storage** menjadi storage persisten; temporary shuffle ada di local scratch executor dan bukan data tabel.

## 3. Bagaimana satu SELECT terjadi

1. Client kirim SQL dan parameter ke Nova Gateway.
2. Nova memverifikasi identity, session, quota, permission, RLS/CLS dan kemampuan dialect.
3. Nova parser membangun AST, semantic analyzer menyelesaikan nama tabel dan tipe kolom.
4. Nova mengakses Polaris untuk mendapatkan metadata tabel Iceberg dan memilih **snapshot tetap** selama query. Jika external Parquet table, jalurnya langsung melalui FileProvider dan tidak menjanjikan snapshot transaction Iceberg.
5. DataFusion membentuk/optimasi logical dan physical plan. Planner memakai statistik untuk pruning, join, aggregation dan sort.
6. Ballista membuat stage DAG, membagi scan partitions dan menjadwalkan tasks pada beberapa executor.
7. Setiap executor memakai DataFusion untuk membaca row group Parquet menjadi Arrow RecordBatches, filter dan partial aggregation/join.
8. Ballista mengatur shuffle dan stage berikutnya. Default staged mode menulis intermediate Arrow IPC files ke scratch; adaptive query execution dapat memanfaatkan statistik stage selesai.
9. Executor final menghasilkan RecordBatches. Nova Results Gateway mengalirkan hasil kepada client secara authorized.
10. Query Coordinator mencatat status, metrics, errors, membersihkan pins/leasing dan temporary files.

**P0 penting:** plugin Iceberg Ballista saat ini masih eksperimental, read-only dan satu scan satu task. Nova WAJIB membangun `NovaDistributedIcebergScan` supaya SELECT Iceberg benar-benar terbagi di banyak worker, termasuk delete-file correctness, snapshot konsisten, dan codec terdistribusi.

## 4. Bagaimana INSERT terjadi

1. Nova membuat durable **write intent** sebelum pekerjaan distributed dimulai.
2. Ballista menjalankan sumber SELECT/transformation.
3. Executor menulis Parquet baru menggunakan identitas `transaction_id + task attempt`, bukan mengubah file lama di tempat.
4. Semua metadata file diserahkan ke Transaction Coordinator.
5. Coordinator memvalidasi schema, source snapshot, konflik dan file set.
6. Coordinator meminta Polaris melakukan atomic Iceberg table commit. File baru terlihat sebagai bagian tabel **hanya setelah snapshot baru dipublikasikan**.
7. Jika respons commit hilang, state menjadi `UNKNOWN_COMMIT` lalu **reconcile**; jangan ulang INSERT secara buta.
8. File dari aborted transaction dibersihkan setelah terbukti orphan dan melewati grace/safety checks.

UPDATE, DELETE dan MERGE P0/P1 dimulai menggunakan **Copy-on-Write** agar correctness lebih sederhana. Merge-on-Read/deletion vectors dan optimasi update ditunda sampai kebutuhan dan compatibility terbukti. Ini tidak otomatis menyamai performa StarRocks Primary Key table.

## 5. Automatic data maintenance

**Nova Maintenance Engine** terpisah dari scheduler query biasa. Nova memiliki policy resolver, Table Health Analyzer, durable Maintenance Scheduler, worker komputasi, dan worker GC.

- **Compaction:** gabungkan file kecil menjadi file besar dengan distributed rewrite via Ballista/DataFusion, kemudian commit snapshot Iceberg. Jumlah logical rows tidak boleh berubah; old files tidak langsung dihapus.
- **Snapshot expiration:** hapus historical version yang melewati retention tetapi tetap lindungi current snapshot, named refs, long queries, active writers dan Stream yang membutuhkan history.
- **Orphan-file cleanup:** inventaris file -> hitung reference graph -> kurangi in-flight writer -> grace period -> dry-run -> revalidasi -> hapus objek dengan audit. Jangan membandingkan dengan current snapshot saja.
- **Manifest/metadata rewrite:** mengurangi biaya query planning tanpa mengubah logical data.
- **Delete-file compaction:** membersihkan read amplification dari row-level deletes, mengikuti format Iceberg v2/v3 yang berbeda.
- **Statistics/clustering:** meningkatkan pruning dan kualitas optimizer.
- **Row TTL:** transaksi DELETE berdasarkan umur baris; berbeda dari snapshot expiry.
- **Table Health:** mengukur ukuran/jumlah file, metadata, delete files, lag Stream, waktu planning, query scan efficiency.
- **Resource isolation:** maintenance memakai pool sendiri agar tidak membebani Dataviz interaktif.

**Prinsip utama:** safety dan durabilitas lebih penting daripada segera membebaskan storage. Jika metadata tidak konsisten atau ada kemungkinan file dipakai, cleanup harus STOP/SAFE_HOLD.

## 6. Stream, Task, Dynamic Table

- `APPEND_ONLY` Stream membaca data tambahan; harus membedakan append asli dari compaction rewrite agar tidak duplicate events.
- `CHANGE_TRACKING` membutuhkan sumber perubahan durable. Snapshot diff Iceberg bukan CDC sempurna untuk semua update/delete/external writer.
- Cursor Stream durable dan fenced. Cursor baru maju setelah efek sink commit terbukti; karena PostgreSQL+Iceberg bukan satu transaksi ACID, implementasi membutuhkan idempotency dan reconciliation.
- Task memakai kondisi **`schedule_ready AND stream_has_data`**. Jika schedule tiba tapi stream kosong, run `SKIPPED`.
- Dynamic Table full refresh dahulu, incremental hanya bagi operator dan CDC sumber yang benar-benar bisa dipertahankan correctness-nya. `TARGET_LAG` adalah target freshness, bukan alias cron interval.

## 7. Kemampuan SQL custom

Nova berhak menambah `CREATE STREAM`, `CREATE TASK`, `CREATE DYNAMIC TABLE`, `OPTIMIZE TABLE`, `SHOW TABLE HEALTH`, time travel, UDF, PIVOT, geospatial hingga custom relational operators. Namun setiap feature punya level implementasi berbeda: parser -> semantic -> logical plan -> physical runtime -> distributed codec -> transaksi bila ada efek storage. Syntax baru bukan bukti fitur sudah berfungsi. Setiap fitur melewati capability registry dan conformance tests.

## 8. Keamanan dan operasional

- Tidak boleh mengekspos Ballista scheduler/Flight SQL internal ke pengguna. Nova Gateway menjadi satu-satunya ingress resmi.
- RBAC, RLS, CLS, object storage permissions dan result cache isolation diuji end-to-end.
- Tidak menyimpan long-lived S3 secret dalam serialized physical plan.
- Untrusted UDF/Notebook dijalankan dalam sandbox terbatas; container non-root, read-only, no-new-privileges, resource limits.
- PostgreSQL, Polaris, object storage, dan query coordinator harus memiliki backup/recovery dan observability.
- Ballista History Server menyimpan history; tidak otomatis memulihkan active query saat scheduler restart. Nova Durable Query Coordinator menangani retry aman.

## 9. Benchmark engine tidak boleh sekadar adu total durasi

Ada **tiga perbandingan utama**:

1. **Pengalaman produk:** StarRocks native vs Nova Iceberg. Berguna untuk menentukan layak migrasi, tetapi storage/indexing berbeda.
2. **Compute lebih adil:** StarRocks external Iceberg vs Nova Iceberg dengan snapshot/file/store sama, agar perbedaan engine lebih terlihat.
3. **Tuning internal:** local DataFusion vs Ballista staged/pipelined di cluster yang setara.

Suite: TPC-H, TPC-DS, ClickBench, SSB, query BI Nova, DML, CDC, maintenance, fault injection. Ukur p50/p95/p99, first row vs last byte, concurrency, CPU-seconds, GiB-seconds, peak RSS, I/O, network, shuffle, spill, pruning, conflict, commit latency, dan recovery. **Hasil query harus benar dulu sebelum dianggap benchmark valid.**

Threshold PoC seperti "p95 <=1.5x StarRocks" adalah kandidat kriteria yang perlu disepakati berdasarkan query penting bisnis, bukan klaim capaian Nova saat ini.

## 10. Urutan engineering dan hard gates

| Fase | Fokus | Syarat lulus |
|---|---|---|
| M0 | SQL Gateway + DataFusion/Ballista + direct Parquet | Multi-worker SELECT correct |
| M1 | Distributed Iceberg Read | Scan lebih dari satu executor, snapshot/deletes/schema correct |
| M2 | Distributed Append + Atomic Commit | Tidak ada commit parsial atau double effect saat retry |
| M3 | UPDATE/DELETE/MERGE | Concurrency dan row correctness |
| M4 | Compaction/expiry/orphan/health | Zero logical data loss, no protected file deleted |
| M5 | Stream/Task/Dynamic Table | Durable cursor, AND semantics, correct refresh |
| M6 | Security, HA, BI perf, migration | QA, chaos, benchmark, backup/DR, rollback gates |

**Sebelum produksi**, empat bukti teknis terpenting: distributed Iceberg scan, durable atomic write, maintenance/GC safety, dan performa BI pada benchmark asli Nova.

## 11. Risiko open-source yang perlu diputuskan di awal

- Ballista 55.0.0 mengunci DataFusion 55.1.0; DataFusion 56 tidak boleh langsung ditukar tanpa compatibility test.
- `iceberg-rust` 0.10.x adapter DataFusion yang dipublikasikan masih memakai major lebih lama. Perlu adapter kompatibel atau menggunakan core Iceberg tanpa menarik dua tipe DataFusion berbeda ke satu binary.
- Iceberg v2 menjadi baseline; v3/v4 masuk feature gates karena delete dan metadata representation berbeda.
- Polaris 1.9 memiliki maintenance policies, tetapi tidak menjalankan job-nya.
- Semua komponen yang digunakan Nova harus melewati pemeriksaan lisensi permisif dan transitive dependencies, tanpa mengandalkan paid enterprise extensions.

## 12. Status dokumen

**Yang sudah disediakan:** rancangan lengkap, kontrak dan pseudocode/SQL target, diagram, state machines, test catalogue, benchmark protocol, risiko dan gates.

**Yang belum diklaim:** audit source repository Nova saat ini, kode implementasi production-ready, hasil benchmark aktual, validasi `Cargo.lock` pada repo nyata, sertifikasi konektor Iceberg, atau pengujian cluster pengguna. Semua itu merupakan pekerjaan implementasi dan QA berikutnya.

**Catatan:** Seluruh aspek di atas dibahas lebih teknis dan mendetail pada dokumen master. Jangan menggunakan README ini sendirian untuk mengerjakan database core.

---

## 13. Perubahan V2.0: hasil gap review sudah menjadi bagian spesifikasi

V2 mempertahankan seluruh cakupan V1 dan menambahkan sepuluh spesifikasi subsystem. **Baca Master Spec bagian 25.1-25.2 terlebih dahulu**, karena bagian tersebut mengunci precedence dan keputusan teknis yang lebih ketat. Dokumen V1 tetap tersedia sebagai riwayat terpisah; paket ini sudah terintegrasi dan tidak memerlukan ZIP V1 agar dapat dibaca.

| Dokumen | Fungsi | Prioritas implementasi |
|---|---|---|
| [Master Spec](NOVA_NATIVE_ENGINE_MASTER_SPEC.md) | Source of truth, arsitektur V1 + keputusan dan flow V2 | Semua |
| [SQL Language](NOVA_SQL_LANGUAGE_SPEC.md) | Dialect, AST, types, decimal/timezone/NULL, registry, errors dan kompatibilitas | M0-M3 |
| [Ingestion Engine](NOVA_INGESTION_ENGINE_SPEC.md) | COPY, Pipe, bulk, CDC, schema mapping, batch, checkpoint, DLQ dan backpressure | M2-M5 |
| [Transaction Protocol](NOVA_TRANSACTION_PROTOCOL.md) | Isolation, optimistic commit, unknown outcome, constraints/keys | M2-M3 |
| [Storage Safety](NOVA_STORAGE_SAFETY_SPEC.md) | Pin/expiry race, fencing remote, deletion reservation, integrity check, legal hold | M1-M4 |
| [Query Optimizer](NOVA_QUERY_OPTIMIZER_SPEC.md) | Pruning, statistik, skew, adaptive routing, cache, materialized view dan index | M1-M6/P2 |
| [Object Lifecycle](NOVA_OBJECT_LIFECYCLE_SPEC.md) | Stable UUID, DDL saga, dependency graph, time travel, UNDROP dan clone | M3-M5/P2 |
| [Change Tracking](NOVA_CHANGE_TRACKING_SPEC.md) | Event publication, satu offset standard stream, consumer groups opsional, Task AND | M2-M5 |
| [Governance](NOVA_DATA_GOVERNANCE_SPEC.md) | Lineage, data quality, legal hold, revocation, audit dan keamanan temp files | M0-M6 |
| [Client Protocol](NOVA_CLIENT_PROTOCOL_SPEC.md) | Flight SQL, REST, SDK/JDBC/ADBC, streaming results dan conformance | M0-M6 |
| [Recovery Protocol](NOVA_RECOVERY_PROTOCOL.md) | Verified checkpoint, backup/restore konsisten, failover, RPO/RTO | M2-M6 |
| [Benchmark](BENCHMARK_PROTOCOL.md) | B1-B16 asli + B17-B21 V2: dataset, runbook, metrik, hard gates dan report | M0-M6 |
| [Implementation Handoff](IMPLEMENTATION_HANDOFF.md) | M0-M6, work packages V2, PR checklist, release gate | Semua |
| [Traceability Matrix](TRACEABILITY_MATRIX_ID.md) | Kebutuhan V1 dan V2 ke spesifikasi serta test IDs | Semua |

### Keputusan tambahan yang perlu dipahami

- **Ingestion:** ACK diterima bukan commit sukses. Checkpoint baru maju setelah snapshot Iceberg terverifikasi, bukan saat file selesai ditulis. CDC harus punya source identity dan urutan yang jelas.
- **Constraint:** NOT NULL dan CHECK diterapkan pada semua write path; PRIMARY KEY/UNIQUE tidak boleh dianggap enforce otomatis oleh Iceberg. Mode ENFORCED dibatasi pada tabel yang semua writer-nya mengikuti validasi commit Nova dan baru aktif jika test lulus.
- **Transaksi:** atomic satu tabel dan snapshot per statement. Multi-table ACID, savepoint, general BEGIN/COMMIT dan prosedur kompleks tetap scope lanjutan, bukan fitur palsu pada parser.
- **Storage safety:** PostgreSQL lease saja tidak bisa memblokir stale commit di Polaris. Commit authority harus benar-benar mengontrol izin mutasi. Jika outcome tidak diketahui, blokir mutasi/GC terkait. GC harus mereservasi file sebelum delete dan menolak referensi baru terhadap file tersebut. Shared external writer mode tidak boleh menerima destructive GC atau jaminan kuat tanpa protokol bersama.
- **Streams:** STANDARD_STREAM satu offset per stream, SELECT tidak consume; DML consume setelah efek output verified. Event-level CDC dan net-change berbeda; consumer group adalah mode opsional. Change artifact harus terhubung ke bukti commit tabel.
- **DDL dan recovery:** objek memiliki UUID stabil, saga lintas PostgreSQL/Polaris, tidak ada objek setengah jadi aktif. Restore tidak boleh menggabungkan backup acak dari tiga sistem. Baseline checkpoint quiesced dengan referensi data terverifikasi.
- **Performance:** satu compute engine DataFusion, Ballista distributed. Local DataFusion hanya optimasi query kecil yang terisolasi, staged tetap baseline. Advanced indexing, skew handling dan materialized rewrite harus dibuktikan; cache tidak boleh melewati security atau freshness.

### Status dan batasan

Seluruh dokumen adalah rancangan target, sebagian keputusan dan nilai threshold merupakan proposal engineering yang perlu diverifikasi pada kode serta workload nyata. Belum ada benchmark aktual, implementasi, compile test, audit kode, atau security/DR drill yang dilakukan dalam penyusunan revisi ini. Upstream versions dari V1 dipertahankan sebagai baseline kandidat; verifikasi kompatibilitas versi aktual merupakan gate M0. Fitur P1/P2 tidak dihapus, tetapi capability harus disabled sampai kontrak dan QA-nya terpenuhi. Jangan menganggap dokumen ini sebagai klaim production-ready.
