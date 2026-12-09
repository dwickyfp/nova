package lakespace.fixtures;

import java.io.IOException;
import java.io.PrintWriter;
import java.math.BigDecimal;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.TreeMap;
import java.util.UUID;
import java.util.function.Function;
import org.apache.hadoop.conf.Configuration;
import org.apache.iceberg.DataFile;
import org.apache.iceberg.DeleteFile;
import org.apache.iceberg.FileContent;
import org.apache.iceberg.FileFormat;
import org.apache.iceberg.FileScanTask;
import org.apache.iceberg.MetadataColumns;
import org.apache.iceberg.PartitionKey;
import org.apache.iceberg.PartitionSpec;
import org.apache.iceberg.RowDelta;
import org.apache.iceberg.Schema;
import org.apache.iceberg.Snapshot;
import org.apache.iceberg.StructLike;
import org.apache.iceberg.Table;
import org.apache.iceberg.TableProperties;
import org.apache.iceberg.catalog.Namespace;
import org.apache.iceberg.catalog.TableIdentifier;
import org.apache.iceberg.data.BaseDeleteLoader;
import org.apache.iceberg.data.GenericRecord;
import org.apache.iceberg.data.IcebergGenerics;
import org.apache.iceberg.data.InternalRecordWrapper;
import org.apache.iceberg.data.Record;
import org.apache.iceberg.data.parquet.GenericParquetWriter;
import org.apache.iceberg.deletes.BaseDVFileWriter;
import org.apache.iceberg.deletes.EqualityDeleteWriter;
import org.apache.iceberg.deletes.PositionDelete;
import org.apache.iceberg.deletes.PositionDeleteIndex;
import org.apache.iceberg.deletes.PositionDeleteWriter;
import org.apache.iceberg.expressions.Expressions;
import org.apache.iceberg.expressions.Literal;
import org.apache.iceberg.hadoop.HadoopCatalog;
import org.apache.iceberg.io.CloseableIterable;
import org.apache.iceberg.io.DataWriter;
import org.apache.iceberg.io.DeleteWriteResult;
import org.apache.iceberg.io.OutputFile;
import org.apache.iceberg.io.OutputFileFactory;
import org.apache.iceberg.parquet.Parquet;
import org.apache.iceberg.types.Type;
import org.apache.iceberg.types.TypeUtil;
import org.apache.iceberg.types.Types;
import org.apache.iceberg.variants.ShreddedObject;
import org.apache.iceberg.variants.Variant;
import org.apache.iceberg.variants.VariantMetadata;
import org.apache.iceberg.variants.Variants;

/**
 * Writes the engine test tables with Iceberg Java (the mature reference implementation) and records,
 * for every snapshot of interest, the rows Iceberg Java's generic reader returns.
 *
 * <p>Tables are Iceberg format v3 (deletion vectors, row lineage, default values, nanosecond
 * timestamps, variant), plus one v2 table with position and equality delete files kept as a
 * compatibility case.
 *
 * <p>Usage: FixtureGen <output-dir>. The directory receives warehouse/, expected/ and
 * fixtures.json. Data is deterministic (fixed seeds); file names are not (Iceberg uses UUIDs), so
 * expectations are always regenerated together with the tables.
 */
public final class FixtureGen {

  /**
   * A random, fake credential stored as a table property. Catalogs often expose storage
   * credentials through table properties; the Rust tests assert this value never reaches a
   * serialized plan. It is not a real secret.
   */
  static final String CANARY_KEY = "s3.secret-access-key";

  static final String CANARY = "lakespace-canary-" + UUID.randomUUID();

  private static final OffsetDateTime EPOCH = OffsetDateTime.of(1970, 1, 1, 0, 0, 0, 0, ZoneOffset.UTC);
  private static final LocalDateTime EPOCH_LOCAL = LocalDateTime.of(1970, 1, 1, 0, 0);

  private final org.apache.iceberg.catalog.Catalog catalog;
  private final String ns;
  private final Path out;
  private final List<String> manifest = new ArrayList<>();
  private final Map<String, List<String>> expectations = new LinkedHashMap<>();
  private long fileTaskId = 0;

  private FixtureGen(Path out, boolean polaris) {
    this.out = out;
    if (polaris) {
      this.catalog = polarisCatalog();
      this.ns = "fixtures";
    } else {
      this.catalog = new HadoopCatalog(new Configuration(), out.resolve("warehouse").toUri().toString());
      this.ns = "lakespace";
    }
  }

  /**
   * The test stack's Polaris catalog with S3 (MinIO). Credentials come from the environment
   * (the test stack env file) and are never printed.
   */
  static org.apache.iceberg.rest.RESTCatalog polarisCatalog() {
    Map<String, String> p = new TreeMap<>();
    String catalog = envOr("LAKESPACE_TEST_CATALOG", "lakespace_test");
    p.put("uri", envOr("LAKESPACE_TEST_POLARIS_URI", "http://127.0.0.1:28191/api/catalog"));
    p.put("warehouse", catalog);
    p.put("credential", "root:" + env("POLARIS_ROOT_SECRET"));
    p.put("scope", "PRINCIPAL_ROLE:ALL");
    p.put("io-impl", "org.apache.iceberg.aws.s3.S3FileIO");
    p.put("s3.endpoint", envOr("LAKESPACE_TEST_S3_ENDPOINT", "http://127.0.0.1:29110"));
    p.put("s3.path-style-access", "true");
    p.put("s3.access-key-id", env("WRITER_S3_ACCESS_KEY"));
    p.put("s3.secret-access-key", env("WRITER_S3_SECRET_KEY"));
    p.put("client.region", "us-east-1");
    org.apache.iceberg.rest.RESTCatalog c = new org.apache.iceberg.rest.RESTCatalog();
    c.initialize(catalog, p);
    return c;
  }

  private static String envOr(String name, String fallback) {
    String v = System.getenv(name);
    return v == null || v.isEmpty() ? fallback : v;
  }

  private static String env(String name) {
    String v = System.getenv(name);
    if (v == null || v.isEmpty()) throw new IllegalStateException(name + " is not set");
    return v;
  }

  public static void main(String[] args) throws Exception {
    Path out = Path.of(args[0]).toAbsolutePath();
    boolean polaris = args.length > 1 && args[1].equals("--polaris");
    if (Files.exists(out.resolve("expected"))) {
      throw new IllegalStateException("refusing to overwrite existing fixtures in " + out);
    }
    Files.createDirectories(out.resolve("expected"));
    FixtureGen gen = new FixtureGen(out, polaris);
    if (polaris) gen.dropExisting();
    gen.ice001Large();
    gen.ice002V2Compat();
    gen.ice003DeletionVectors();
    gen.ice004EqualityDeletes();
    gen.ice005Evolution();
    gen.ice006V3Types();
    gen.writeManifest();
  }

  // ---------------------------------------------------------------- tables

  /** ICE-001: v3, many files and row groups, partitioned, with deletion vectors. */
  private void ice001Large() throws IOException {
    Schema schema =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.required(2, "region", Types.StringType.get()),
            Types.NestedField.optional(3, "amount", Types.DecimalType.of(12, 2)),
            Types.NestedField.optional(4, "qty", Types.IntegerType.get()),
            Types.NestedField.optional(5, "price", Types.DoubleType.get()),
            Types.NestedField.optional(6, "event_date", Types.DateType.get()),
            Types.NestedField.optional(7, "ts", Types.TimestampType.withZone()),
            Types.NestedField.optional(8, "note", Types.StringType.get()));
    PartitionSpec spec = PartitionSpec.builderFor(schema).identity("region").build();
    Table t = create("ice001_large", 3, schema, spec, Map.of(
        TableProperties.PARQUET_ROW_GROUP_SIZE_BYTES, "131072",
        TableProperties.PARQUET_ROW_GROUP_CHECK_MIN_RECORD_COUNT, "100",
        TableProperties.PARQUET_ROW_GROUP_CHECK_MAX_RECORD_COUNT, "2000"));
    String[] regions = {"apac", "emea", "latam", "na"};
    Random rnd = new Random(1);
    long id = 0;
    List<DataFile> firstFiles = new ArrayList<>();
    for (int batch = 0; batch < 3; batch++) {
      var append = t.newAppend();
      for (String region : regions) {
        List<Record> rows = new ArrayList<>();
        for (int i = 0; i < 25_000; i++) {
          Record r = GenericRecord.create(schema);
          r.setField("id", id++);
          r.setField("region", region);
          r.setField("amount", rnd.nextInt(10) == 0 ? null : BigDecimal.valueOf(rnd.nextInt(10_000_000), 2));
          r.setField("qty", rnd.nextInt(20) == 0 ? null : rnd.nextInt(1000) - 100);
          r.setField("price", rnd.nextInt(30) == 0 ? null : rnd.nextDouble() * 1000);
          r.setField("event_date", LocalDate.of(2026, 1, 1).plusDays(rnd.nextInt(365)));
          r.setField("ts", EPOCH.plus(1_780_000_000_000_000L + rnd.nextInt(1_000_000_000), ChronoUnit.MICROS));
          r.setField("note", rnd.nextInt(4) == 0 ? null : "n" + Long.toHexString(rnd.nextLong()));
          rows.add(r);
        }
        DataFile f = writeData(t, rows);
        append.appendFile(f);
        if (batch == 0) firstFiles.add(f);
      }
      append.commit();
    }
    long beforeDeletes = t.currentSnapshot().snapshotId();
    // Deletion vectors in the middle of later row groups of two files.
    Map<DataFile, long[]> dv = new LinkedHashMap<>();
    dv.put(firstFiles.get(0), longRange(10_000, 10_500));
    dv.put(firstFiles.get(2), new long[] {0, 1, 24_999});
    commitDVs(t, dv);
    expect(t, "ice001_large", beforeDeletes, "appended");
    expect(t, "ice001_large", t.currentSnapshot().snapshotId(), "current");
    register(t);
  }

  /** v2 compatibility case: position delete files and equality delete files. */
  private void ice002V2Compat() throws IOException {
    Schema schema =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.required(2, "part", Types.IntegerType.get()),
            Types.NestedField.optional(3, "payload", Types.StringType.get()));
    PartitionSpec spec = PartitionSpec.builderFor(schema).identity("part").build();
    Table t = create("ice002_v2_compat", 2, schema, spec, smallRowGroups());
    long id = 0;
    DataFile[] files = new DataFile[3];
    var append = t.newAppend();
    for (int p = 0; p < 3; p++) {
      List<Record> rows = new ArrayList<>();
      for (int i = 0; i < 6000; i++) rows.add(row(schema, "id", id++, "part", p, "payload", "p" + p + "-" + (i % 50)));
      files[p] = writeData(t, rows);
      append.appendFile(files[p]);
    }
    append.commit();
    expect(t, "ice002_v2_compat", t.currentSnapshot().snapshotId(), "s1_appended");

    long[] del0 = concat(new long[] {0, 5999}, longRange(3000, 3600));
    t.newRowDelta()
        .addDeletes(writePositionDeletes(t, files[0], del0))
        .addDeletes(writePositionDeletes(t, files[1], new long[] {7, 77, 777, 4444, 5555}))
        .commit();
    expect(t, "ice002_v2_compat", t.currentSnapshot().snapshotId(), "s2_pos_deleted");

    List<Record> rows = new ArrayList<>();
    for (int i = 0; i < 2000; i++) rows.add(row(schema, "id", id++, "part", 0, "payload", "late-" + i));
    DataFile late = writeData(t, rows);
    t.newAppend().appendFile(late).commit();
    // A second position delete file for file 0, deletes on the late file, and an equality delete
    // on payload in partition 1.
    Schema payloadOnly = schema.select("payload");
    t.newRowDelta()
        .addDeletes(writePositionDeletes(t, files[0], longRange(100, 200)))
        .addDeletes(writePositionDeletes(t, late, new long[] {0, 1999}))
        .addDeletes(writeEqualityDeletes(t, t.spec(), partitionOf(t, "part", 1), payloadOnly,
            List.of(row(payloadOnly, "payload", "p1-3"), row(payloadOnly, "payload", "p1-4"))))
        .commit();
    expect(t, "ice002_v2_compat", t.currentSnapshot().snapshotId(), "s3_pos_and_eq");
    register(t);
  }

  /** ICE-003 (v3): deletion vectors over several files, a DV rewrite, and snapshot transitions. */
  private void ice003DeletionVectors() throws IOException {
    Schema schema =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.required(2, "part", Types.IntegerType.get()),
            Types.NestedField.optional(3, "payload", Types.StringType.get()));
    PartitionSpec spec = PartitionSpec.builderFor(schema).identity("part").build();
    Table t = create("ice003_dv", 3, schema, spec, smallRowGroups());
    long id = 0;
    DataFile[] files = new DataFile[3];
    var append = t.newAppend();
    for (int p = 0; p < 3; p++) {
      List<Record> rows = new ArrayList<>();
      for (int i = 0; i < 6000; i++) rows.add(row(schema, "id", id++, "part", p, "payload", "p" + p + "-" + i));
      files[p] = writeData(t, rows);
      append.appendFile(files[p]);
    }
    append.commit();
    expect(t, "ice003_dv", t.currentSnapshot().snapshotId(), "s1_appended");

    Map<DataFile, long[]> first = new LinkedHashMap<>();
    first.put(files[0], concat(new long[] {0, 5999}, longRange(3000, 3600)));
    first.put(files[1], new long[] {7, 77, 777, 4444, 5555});
    commitDVs(t, first);
    expect(t, "ice003_dv", t.currentSnapshot().snapshotId(), "s2_dv");

    List<Record> rows = new ArrayList<>();
    for (int i = 0; i < 2000; i++) rows.add(row(schema, "id", id++, "part", 0, "payload", "late-" + i));
    DataFile late = writeData(t, rows);
    t.newAppend().appendFile(late).commit();
    expect(t, "ice003_dv", t.currentSnapshot().snapshotId(), "s3_appended");

    // More deletes on file 0: v3 allows one DV per data file, so the writer merges the existing
    // DV with the new positions and the commit replaces the old DV.
    Map<DataFile, long[]> second = new LinkedHashMap<>();
    second.put(files[0], longRange(100, 200));
    second.put(late, new long[] {0, 1999});
    commitDVs(t, second);
    expect(t, "ice003_dv", t.currentSnapshot().snapshotId(), "s4_dv_merged");
    register(t);
  }

  /** ICE-004 (v3): equality deletes with null keys, multi-column keys, partition scope, sequence numbers, plus a DV. */
  private void ice004EqualityDeletes() throws IOException {
    Schema schema =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.required(2, "p", Types.IntegerType.get()),
            Types.NestedField.optional(3, "k", Types.StringType.get()),
            Types.NestedField.optional(4, "v", Types.IntegerType.get()));
    PartitionSpec spec = PartitionSpec.builderFor(schema).identity("p").build();
    Table t = create("ice004_eqdel", 3, schema, spec, Map.of());
    String[] keys = {"a", "b", "c", null};
    long id = 0;
    DataFile[] files = new DataFile[3];
    var append = t.newAppend();
    for (int p = 1; p <= 2; p++) {
      List<Record> rows = new ArrayList<>();
      for (int i = 0; i < 400; i++) rows.add(row(schema, "id", id++, "p", p, "k", keys[i % 4], "v", i % 7 == 0 ? null : i % 10));
      files[p] = writeData(t, rows);
      append.appendFile(files[p]);
    }
    append.commit();
    expect(t, "ice004_eqdel", t.currentSnapshot().snapshotId(), "s1_appended");

    // In p=1 only: delete k='a' and k IS NULL (an equality delete null matches null).
    Schema kOnly = schema.select("k");
    t.newRowDelta().addDeletes(writeEqualityDeletes(t, t.spec(), partitionOf(t, "p", 1), kOnly,
        List.of(row(kOnly, "k", "a"), row(kOnly, "k", null)))).commit();
    expect(t, "ice004_eqdel", t.currentSnapshot().snapshotId(), "s2_eq_k_p1");

    // Rows appended after the delete with k='a' in p=1 survive (higher data sequence number).
    List<Record> late = new ArrayList<>();
    for (int i = 0; i < 50; i++) late.add(row(schema, "id", id++, "p", 1, "k", "a", "v", i % 10));
    t.newAppend().appendFile(writeData(t, late)).commit();
    expect(t, "ice004_eqdel", t.currentSnapshot().snapshotId(), "s3_late_append");

    // A two-column key (k, v) in p=2 including a null v, plus a DV on the same p=2 file.
    Schema kv = schema.select("k", "v");
    DeleteFile eqKv = writeEqualityDeletes(t, t.spec(), partitionOf(t, "p", 2), kv, List.of(
        row(kv, "k", "b", "v", 5), row(kv, "k", "c", "v", null), row(kv, "k", null, "v", 3)));
    RowDelta delta = t.newRowDelta().addDeletes(eqKv);
    DeleteWriteResult dv = writeDVs(t, Map.of(files[2], new long[] {0, 1, 2, 3, 399}), path -> null);
    dv.deleteFiles().forEach(delta::addDeletes);
    delta.commit();
    expect(t, "ice004_eqdel", t.currentSnapshot().snapshotId(), "s4_eq_kv_and_dv_p2");
    register(t);
  }

  /** ICE-005 (v3): renamed/added/dropped/promoted columns, a column default, three partition specs, deletes on the old spec. */
  private void ice005Evolution() throws IOException {
    Schema s0 =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.optional(2, "name", Types.StringType.get()),
            Types.NestedField.optional(3, "score", Types.IntegerType.get()),
            Types.NestedField.optional(4, "city", Types.StringType.get()));
    Table t = create("ice005_evolve", 3, s0, PartitionSpec.unpartitioned(), Map.of());
    long id = 0;
    List<Record> rows = new ArrayList<>();
    for (int i = 0; i < 300; i++) rows.add(row(s0, "id", id++, "name", "u" + i, "score", i * 3, "city", "c" + (i % 5)));
    DataFile spec0File = writeData(t, rows);
    t.newAppend().appendFile(spec0File).commit();
    expect(t, "ice005_evolve", t.currentSnapshot().snapshotId(), "s1_spec0");

    // Rename name->full_name, promote score int->long, add tier, add level with default 7
    // (files written before this change read level = 7); partition by identity(tier).
    t.updateSchema().renameColumn("name", "full_name").updateColumn("score", Types.LongType.get())
        .addColumn("tier", Types.StringType.get())
        .addColumn("level", Types.IntegerType.get(), Literal.of(7))
        .commit();
    t.updateSpec().addField("tier").commit();
    Schema s1 = t.schema();
    String[] tiers = {"gold", "silver", null};
    for (String tier : tiers) {
      List<Record> rs = new ArrayList<>();
      for (int i = 0; i < 200; i++) {
        rs.add(row(s1, "id", id++, "full_name", "v" + i, "score", 5_000_000_000L + i, "city", "c" + (i % 3),
            "tier", tier, "level", i % 2 == 0 ? null : i));
      }
      t.newAppend().appendFile(writeData(t, rs)).commit();
    }
    expect(t, "ice005_evolve", t.currentSnapshot().snapshotId(), "s2_spec1");

    // Drop city, add a column, add bucket(4, id) to the spec.
    t.updateSchema().deleteColumn("city").addColumn("flag", Types.BooleanType.get()).commit();
    t.updateSpec().addField(Expressions.bucket("id", 4)).commit();
    Schema s2 = t.schema();
    List<Record> rs = new ArrayList<>();
    for (int i = 0; i < 400; i++) {
      rs.add(row(s2, "id", id++, "full_name", "w" + i, "score", (long) i, "tier", i % 2 == 0 ? "gold" : "bronze",
          "level", 1, "flag", i % 3 == 0));
    }
    Map<String, List<Record>> byKey = new LinkedHashMap<>();
    Map<String, PartitionKey> keys = new LinkedHashMap<>();
    for (Record r : rs) {
      PartitionKey k = partitionKey(t, r);
      byKey.computeIfAbsent(k.toPath(), x -> new ArrayList<>()).add(r);
      keys.putIfAbsent(k.toPath(), k);
    }
    var append = t.newAppend();
    for (var e : byKey.entrySet()) append.appendFile(writeData(t, e.getValue(), keys.get(e.getKey())));
    append.commit();
    expect(t, "ice005_evolve", t.currentSnapshot().snapshotId(), "s3_spec2");

    // An equality delete on the renamed column and a DV, both on the file written before the rename.
    Schema nameOnly = t.schema().select("full_name");
    DeleteFile eq = writeEqualityDeletes(t, t.specs().get(0), null, nameOnly,
        List.of(row(nameOnly, "full_name", "u10"), row(nameOnly, "full_name", "u11")));
    RowDelta delta = t.newRowDelta().addDeletes(eq);
    writeDVs(t, Map.of(spec0File, new long[] {0, 1, 2, 299}), path -> null).deleteFiles().forEach(delta::addDeletes);
    delta.commit();
    expect(t, "ice005_evolve", t.currentSnapshot().snapshotId(), "s4_deletes_on_old_spec");
    register(t);
  }

  /** ICE-V3 types: nanosecond timestamps, variant, a string default, and a DV. */
  private void ice006V3Types() throws IOException {
    Schema schema =
        new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.optional(2, "ts_ns", Types.TimestampNanoType.withZone()),
            Types.NestedField.optional(3, "ts_ntz_ns", Types.TimestampNanoType.withoutZone()),
            Types.NestedField.optional(4, "doc", Types.VariantType.get()));
    Table t = create("ice006_v3_types", 3, schema, PartitionSpec.unpartitioned(), Map.of());
    VariantMetadata meta = Variants.metadata("kind", "n", "tags");
    List<Record> rows = new ArrayList<>();
    for (int i = 0; i < 500; i++) {
      Variant doc = null;
      if (i % 5 != 0) {
        ShreddedObject obj = Variants.object(meta);
        obj.put("kind", Variants.of(i % 2 == 0 ? "even" : "odd"));
        obj.put("n", Variants.of((long) i * 1_000_003L));
        if (i % 3 == 0) obj.put("tags", Variants.of(true));
        doc = Variant.of(meta, obj);
      }
      rows.add(row(schema,
          "id", (long) i,
          "ts_ns", i % 11 == 0 ? null : EPOCH.plus(1_780_000_000_123_456_789L + i * 1_001L, ChronoUnit.NANOS),
          "ts_ntz_ns", i % 13 == 0 ? null : EPOCH_LOCAL.plus(1_780_000_000_987_654_321L - i * 7L, ChronoUnit.NANOS),
          "doc", doc));
    }
    DataFile f = writeData(t, rows);
    t.newAppend().appendFile(f).commit();
    expect(t, "ice006_v3_types", t.currentSnapshot().snapshotId(), "s1_appended");

    t.updateSchema().addColumn("label", Types.StringType.get(), Literal.of("dflt")).commit();
    Schema s1 = t.schema();
    List<Record> more = new ArrayList<>();
    for (int i = 500; i < 600; i++) more.add(row(s1, "id", (long) i, "label", i % 2 == 0 ? "x" + i : null));
    t.newAppend().appendFile(writeData(t, more)).commit();
    commitDVs(t, Map.of(f, new long[] {1, 2, 3, 250, 499}));
    expect(t, "ice006_v3_types", t.currentSnapshot().snapshotId(), "s2_default_and_dv");
    register(t);
  }

  // ---------------------------------------------------------------- writers

  private static Map<String, String> smallRowGroups() {
    return Map.of(
        TableProperties.PARQUET_ROW_GROUP_SIZE_BYTES, "16384",
        TableProperties.PARQUET_ROW_GROUP_CHECK_MIN_RECORD_COUNT, "100",
        TableProperties.PARQUET_ROW_GROUP_CHECK_MAX_RECORD_COUNT, "500");
  }

  private Table create(String name, int formatVersion, Schema schema, PartitionSpec spec, Map<String, String> props) {
    Map<String, String> all = new TreeMap<>(props);
    all.put(TableProperties.FORMAT_VERSION, Integer.toString(formatVersion));
    all.put(TableProperties.DEFAULT_FILE_FORMAT, "parquet");
    all.put(CANARY_KEY, CANARY);
    return catalog.createTable(TableIdentifier.of(Namespace.of(ns), name), schema, spec, all);
  }

  /** Polaris mode reuses one catalog; tables from an earlier run are purged first. */
  private void dropExisting() {
    for (TableIdentifier id : catalog.listTables(Namespace.of(ns))) catalog.dropTable(id, true);
  }

  private DataFile writeData(Table t, List<Record> rows) throws IOException {
    return writeData(t, rows, rows.isEmpty() ? null : partitionKey(t, rows.get(0)));
  }

  private DataFile writeData(Table t, List<Record> rows, StructLike partition) throws IOException {
    OutputFile file = output(t, t.spec(), partition, "data-" + UUID.randomUUID() + ".parquet");
    DataWriter<Record> w = Parquet.writeData(file).forTable(t).withSpec(t.spec())
        .withPartition(t.spec().isUnpartitioned() ? null : partition)
        .createWriterFunc(GenericParquetWriter::create).overwrite().build();
    try (w) {
      for (Record r : rows) w.write(r);
    } catch (RuntimeException | IOException e) {
      throw new IOException("cannot write " + file.location(), e);
    }
    return w.toDataFile();
  }

  /** A new file under the table's data location. An unpartitioned spec would otherwise give
   * ".../data//name", which S3 stores refuse. */
  private static OutputFile output(Table t, PartitionSpec spec, StructLike partition, String name) {
    return t.io().newOutputFile(spec.isUnpartitioned()
        ? t.locationProvider().newDataLocation(name)
        : t.locationProvider().newDataLocation(spec, partition, name));
  }

  /** v2 position delete file (no row data). */
  private DeleteFile writePositionDeletes(Table t, DataFile target, long[] positions) throws IOException {
    PartitionSpec spec = t.specs().get(target.specId());
    OutputFile file = output(t, spec, target.partition(), "pos-del-" + UUID.randomUUID() + ".parquet");
    // forTable() would attach the table schema as row data, which these position deletes omit.
    PositionDeleteWriter<Record> w = Parquet.writeDeletes(file).setAll(t.properties()).withSpec(spec)
        .withPartition(spec.isUnpartitioned() ? null : target.partition())
        .overwrite().buildPositionWriter();
    long[] sorted = positions.clone();
    Arrays.sort(sorted);
    try (w) {
      for (long p : sorted) {
        PositionDelete<Record> d = PositionDelete.create();
        w.write(d.set(target.location(), p));
      }
    }
    return w.toDeleteFile();
  }

  /** v3 deletion vectors (Puffin), merged with any DV a data file already has. */
  private DeleteWriteResult writeDVs(Table t, Map<DataFile, long[]> deletes,
      Function<String, PositionDeleteIndex> previous) throws IOException {
    OutputFileFactory files = OutputFileFactory.builderFor(t, 1, fileTaskId++).format(FileFormat.PUFFIN).build();
    BaseDVFileWriter w = new BaseDVFileWriter(files, previous);
    try (w) {
      for (var e : deletes.entrySet()) {
        DataFile f = e.getKey();
        for (long p : e.getValue()) w.delete(f.location(), p, t.specs().get(f.specId()), f.partition());
      }
    }
    return w.result();
  }

  /** Writes DVs merged with the table's current DVs and commits them, replacing the old DVs. */
  private void commitDVs(Table t, Map<DataFile, long[]> deletes) throws IOException {
    Map<String, DeleteFile> current = new TreeMap<>();
    try (CloseableIterable<FileScanTask> tasks = t.newScan().planFiles()) {
      for (FileScanTask task : tasks) {
        for (DeleteFile d : task.deletes()) {
          if (d.format() == FileFormat.PUFFIN && d.content() == FileContent.POSITION_DELETES) {
            current.put(task.file().location(), d);
          }
        }
      }
    }
    BaseDeleteLoader loader = new BaseDeleteLoader(d -> t.io().newInputFile(d.location()));
    DeleteWriteResult result = writeDVs(t, deletes, path -> {
      DeleteFile existing = current.get(path);
      return existing == null ? null : loader.loadPositionDeletes(List.of(existing), path);
    });
    // Validate from the snapshot the merge was based on, so only truly concurrent DVs conflict.
    RowDelta delta = t.newRowDelta().validateFromSnapshot(t.currentSnapshot().snapshotId());
    result.deleteFiles().forEach(delta::addDeletes);
    result.rewrittenDeleteFiles().forEach(delta::removeDeletes);
    delta.commit();
  }

  private DeleteFile writeEqualityDeletes(Table t, PartitionSpec spec, StructLike partition, Schema deleteSchema,
      List<Record> keys) throws IOException {
    OutputFile file = output(t, spec, partition, "eq-del-" + UUID.randomUUID() + ".parquet");
    int[] ids = deleteSchema.columns().stream().mapToInt(Types.NestedField::fieldId).toArray();
    EqualityDeleteWriter<Record> w = Parquet.writeDeletes(file).forTable(t).withSpec(spec)
        .withPartition(spec.isUnpartitioned() ? null : partition).rowSchema(deleteSchema)
        .createWriterFunc(GenericParquetWriter::create).equalityFieldIds(ids).overwrite().buildEqualityWriter();
    try (w) {
      for (Record r : keys) w.write(r);
    }
    return w.toDeleteFile();
  }

  private static PartitionKey partitionKey(Table t, Record r) {
    PartitionKey key = new PartitionKey(t.spec(), t.schema());
    key.partition(new InternalRecordWrapper(t.schema().asStruct()).wrap(r));
    return key;
  }

  private static PartitionKey partitionOf(Table t, String column, int value) {
    Record r = GenericRecord.create(t.schema());
    r.setField(column, value);
    return partitionKey(t, r);
  }

  private static Record row(Schema schema, Object... kv) {
    Record r = GenericRecord.create(schema);
    for (int i = 0; i < kv.length; i += 2) r.setField((String) kv[i], kv[i + 1]);
    return r;
  }

  private static long[] longRange(long from, long to) {
    long[] out = new long[(int) (to - from)];
    for (int i = 0; i < out.length; i++) out[i] = from + i;
    return out;
  }

  private static long[] concat(long[] a, long[] b) {
    long[] out = Arrays.copyOf(a, a.length + b.length);
    System.arraycopy(b, 0, out, a.length, b.length);
    return out;
  }

  // ---------------------------------------------------------------- reference reads

  /**
   * Reads one snapshot with Iceberg Java's generic reader and stores canonical sorted rows. For
   * v3 tables a second file holds the row lineage columns of every live row.
   */
  private void expect(Table t, String table, long snapshotId, String label) throws IOException {
    Snapshot snap = t.snapshot(snapshotId);
    Schema schema = t.schemas().get(snap.schemaId());
    List<String> lines = new ArrayList<>();
    try (CloseableIterable<Record> rows = IcebergGenerics.read(t).useSnapshot(snapshotId).build()) {
      for (Record r : rows) lines.add(canonical(schema, r));
    }
    writeLines(table, label + ".jsonl", lines);

    int format = ((org.apache.iceberg.HasTableOperations) t).operations().current().formatVersion();
    String lineageRef = "null";
    if (format >= 3) {
      Schema lineage = TypeUtil.join(schema.select("id"),
          new Schema(MetadataColumns.ROW_ID, MetadataColumns.LAST_UPDATED_SEQUENCE_NUMBER));
      List<String> lin = new ArrayList<>();
      try (CloseableIterable<Record> rows = IcebergGenerics.read(t).useSnapshot(snapshotId).project(lineage).build()) {
        for (Record r : rows) lin.add(canonical(lineage, r));
      }
      writeLines(table, label + ".lineage.jsonl", lin);
      lineageRef = "\"expected/" + table + "/" + label + ".lineage.jsonl\"";
    }

    int dataFiles = 0;
    int deleteFiles = 0;
    int dvs = 0;
    try (CloseableIterable<FileScanTask> tasks = t.newScan().useSnapshot(snapshotId).planFiles()) {
      for (FileScanTask task : tasks) {
        dataFiles++;
        deleteFiles += task.deletes().size();
        dvs += (int) task.deletes().stream().filter(d -> d.format() == FileFormat.PUFFIN).count();
      }
    }
    expectations.computeIfAbsent(table, x -> new ArrayList<>()).add(String.format(
        "{\"label\":\"%s\",\"snapshot_id\":%d,\"schema_id\":%d,\"format_version\":%d,\"rows\":%d,"
            + "\"data_files\":%d,\"delete_refs\":%d,\"dv_refs\":%d,\"expected\":\"expected/%s/%s.jsonl\",\"lineage\":%s}",
        label, snapshotId, snap.schemaId(), format, lines.size(), dataFiles, deleteFiles, dvs, table, label, lineageRef));
  }

  private void writeLines(String table, String name, List<String> lines) throws IOException {
    lines.sort(String::compareTo);
    Path dir = out.resolve("expected").resolve(table);
    Files.createDirectories(dir);
    Files.write(dir.resolve(name), lines, StandardCharsets.UTF_8);
  }

  private void register(Table t) {
    String name = t.name().substring(t.name().lastIndexOf('.') + 1);
    var ops = ((org.apache.iceberg.HasTableOperations) t).operations();
    manifest.add(String.format("{\"table\":\"%s\",\"format_version\":%d,\"metadata_location\":\"%s\",\"snapshots\":[%s]}",
        name, ops.current().formatVersion(), ops.current().metadataFileLocation(), String.join(",", expectations.get(name))));
  }

  private void writeManifest() throws IOException {
    try (PrintWriter w = new PrintWriter(out.resolve("fixtures.json").toFile(), StandardCharsets.UTF_8)) {
      w.println("{\"writer\":\"iceberg-java " + org.apache.iceberg.IcebergBuild.version()
          + "\",\"namespace\":\"" + ns
          + "\",\"table_property_canary\":\"" + CANARY + "\",\"tables\":[");
      w.println(String.join(",\n", manifest));
      w.println("]}");
    }
  }

  /**
   * Canonical JSON: keys sorted by column name; doubles as IEEE bits; decimals as plain strings;
   * timestamps as micros (or nanos for _ns types) since the epoch; variants as hex of the
   * metadata and value encodings.
   */
  static String canonical(Schema schema, Record r) {
    TreeMap<String, String> m = new TreeMap<>();
    for (Types.NestedField f : schema.columns()) m.put(f.name(), value(f.type(), r.getField(f.name())));
    StringBuilder sb = new StringBuilder("{");
    boolean first = true;
    for (var e : m.entrySet()) {
      if (!first) sb.append(',');
      first = false;
      sb.append(json(e.getKey())).append(':').append(e.getValue());
    }
    return sb.append('}').toString();
  }

  private static String value(Type type, Object v) {
    if (v == null) return "null";
    switch (type.typeId()) {
      case INTEGER:
      case LONG:
      case BOOLEAN:
        return v.toString();
      case DOUBLE:
        return json("f64:" + Long.toHexString(Double.doubleToRawLongBits((Double) v)));
      case DECIMAL:
        return json(((BigDecimal) v).toPlainString());
      case DATE:
        return json(v.toString());
      case TIMESTAMP:
        return Long.toString(((Types.TimestampType) type).shouldAdjustToUTC()
            ? ChronoUnit.MICROS.between(EPOCH, (OffsetDateTime) v)
            : ChronoUnit.MICROS.between(EPOCH_LOCAL, (LocalDateTime) v));
      case TIMESTAMP_NANO:
        return Long.toString(((Types.TimestampNanoType) type).shouldAdjustToUTC()
            ? ChronoUnit.NANOS.between(EPOCH, (OffsetDateTime) v)
            : ChronoUnit.NANOS.between(EPOCH_LOCAL, (LocalDateTime) v));
      case STRING:
        return json(v.toString());
      case VARIANT:
        Variant variant = (Variant) v;
        ByteBuffer meta = ByteBuffer.allocate(variant.metadata().sizeInBytes()).order(ByteOrder.LITTLE_ENDIAN);
        variant.metadata().writeTo(meta, 0);
        ByteBuffer val = ByteBuffer.allocate(variant.value().sizeInBytes()).order(ByteOrder.LITTLE_ENDIAN);
        variant.value().writeTo(val, 0);
        return json("variant:" + HexFormat.of().formatHex(meta.array()) + ":" + HexFormat.of().formatHex(val.array()));
      default:
        throw new IllegalArgumentException("unsupported fixture type " + type);
    }
  }

  private static String json(String s) {
    StringBuilder sb = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') sb.append('\\').append(c);
      else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
      else sb.append(c);
    }
    return sb.append('"').toString();
  }
}
