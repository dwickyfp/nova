package lakespace.fixtures;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.apache.iceberg.AppendFiles;
import org.apache.iceberg.DataFile;
import org.apache.iceberg.DeleteFile;
import org.apache.iceberg.FileContent;
import org.apache.iceberg.FileFormat;
import org.apache.iceberg.FileScanTask;
import org.apache.iceberg.HasTableOperations;
import org.apache.iceberg.MetadataColumns;
import org.apache.iceberg.PartitionKey;
import org.apache.iceberg.PartitionSpec;
import org.apache.iceberg.Schema;
import org.apache.iceberg.Snapshot;
import org.apache.iceberg.StructLike;
import org.apache.iceberg.Table;
import org.apache.iceberg.TableMetadata;
import org.apache.iceberg.TableMetadataParser;
import org.apache.iceberg.catalog.TableIdentifier;
import org.apache.iceberg.data.GenericRecord;
import org.apache.iceberg.data.IcebergGenerics;
import org.apache.iceberg.data.InternalRecordWrapper;
import org.apache.iceberg.data.Record;
import org.apache.iceberg.data.parquet.GenericParquetReaders;
import org.apache.iceberg.data.parquet.GenericParquetWriter;
import org.apache.iceberg.io.CloseableIterable;
import org.apache.iceberg.io.DataWriter;
import org.apache.iceberg.parquet.Parquet;
import org.apache.iceberg.rest.RESTCatalog;
import org.apache.iceberg.types.Comparators;
import org.apache.iceberg.types.TypeUtil;

/**
 * Write gate, Iceberg Java side: loads tables LakeSpace wrote into Polaris, re-parses their
 * metadata, plans every snapshot, checks snapshot summaries and deletion vectors, and writes
 * canonical rows (with row lineage on v3) per snapshot for the Rust test to compare with LakeSpace's
 * reader. For a partitioned table it recomputes the partition of every row of every live data
 * file with Iceberg Java's transforms and reports a file whose rows do not all belong to its
 * recorded partition. With {@code --interop-append <table>} it also commits a Java append on top
 * of LakeSpace's last snapshot.
 *
 * <p>Usage: ReadBack out-dir [--interop-append ns.table] ns.table...
 */
public final class ReadBack {
  public static void main(String[] args) throws Exception {
    Path out = Path.of(args[0]);
    Files.createDirectories(out);
    RESTCatalog catalog = FixtureGen.polarisCatalog();
    List<String> tables = new ArrayList<>();
    String interop = null;
    for (int i = 1; i < args.length; i++) {
      if (args[i].equals("--interop-append")) interop = args[++i];
      else tables.add(args[i]);
    }
    StringBuilder report = new StringBuilder("{\"reader\":\"Iceberg Java 1.12.0\",\"tables\":[");
    boolean firstTable = true;
    if (interop != null) interopAppend(catalog, interop);
    for (String name : tables) {
      Table t = catalog.loadTable(TableIdentifier.parse(name));
      TableMetadata md = ((HasTableOperations) t).operations().current();
      // Iceberg Java re-parses the metadata file Polaris holds for LakeSpace's commits.
      TableMetadata reparsed = TableMetadataParser.read(t.io(), md.metadataFileLocation());
      TableMetadataParser.toJson(reparsed);
      Path dir = out.resolve(name);
      Files.createDirectories(dir);
      List<String> violations = new ArrayList<>();
      StringBuilder snaps = new StringBuilder();
      Long prevEnd = null;
      java.util.Set<String> partitionChecked = new java.util.HashSet<>();
      List<Snapshot> history = new ArrayList<>();
      t.snapshots().forEach(history::add);
      history.sort((a, b) -> Long.compare(a.sequenceNumber(), b.sequenceNumber()));
      for (Snapshot s : history) {
        long dataFiles = 0, records = 0, deleteFiles = 0, posDeletes = 0, dvs = 0;
        java.util.Set<String> seenDeletes = new java.util.HashSet<>();
        try (CloseableIterable<FileScanTask> tasks = t.newScan().useSnapshot(s.snapshotId()).planFiles()) {
          for (FileScanTask task : tasks) {
            DataFile f = task.file();
            dataFiles++;
            PartitionSpec spec = t.specs().get(f.specId());
            if (!spec.isUnpartitioned() && partitionChecked.add(f.location()))
              checkPartition(t, spec, t.schemas().get(s.schemaId()), f, s, violations);
            records += f.recordCount();
            for (DeleteFile d : task.deletes()) {
              String key = d.location() + "#" + d.contentOffset();
              if (!seenDeletes.add(key)) continue;
              deleteFiles++;
              if (d.content() == FileContent.POSITION_DELETES) posDeletes += d.recordCount();
              if (d.format() == FileFormat.PUFFIN) {
                dvs++;
                if (d.referencedDataFile() == null || d.contentOffset() == null || d.contentSizeInBytes() == null)
                  violations.add(s.snapshotId() + ": DV without reference/offset/size: " + d.location());
                else if (!d.referencedDataFile().equals(f.location()))
                  violations.add(s.snapshotId() + ": DV for another file attached to " + f.location());
              }
            }
          }
        }
        Map<String, String> sum = s.summary();
        check(violations, s, sum, "total-data-files", dataFiles);
        check(violations, s, sum, "total-records", records);
        // Delete files reachable from live data files; dangling deletes are not counted by
        // planning, so totals may exceed them only if dangling deletes exist.
        check(violations, s, sum, "total-delete-files", deleteFiles);
        check(violations, s, sum, "total-position-deletes", posDeletes);
        if (md.formatVersion() >= 3) {
          if (s.firstRowId() == null) violations.add(s.snapshotId() + ": v3 snapshot without first-row-id");
          else if (prevEnd != null && s.firstRowId() < prevEnd)
            violations.add(s.snapshotId() + ": first-row-id " + s.firstRowId() + " overlaps " + prevEnd);
          if (s.firstRowId() != null) prevEnd = s.firstRowId() + (s.addedRows() == null ? 0 : s.addedRows());
        }
        Schema schema = t.schemas().get(s.schemaId());
        List<String> rows = read(t, s.snapshotId(), schema);
        write(dir.resolve(s.snapshotId() + ".rows.jsonl"), rows);
        String lineageRef = "null";
        if (md.formatVersion() >= 3) {
          Schema withLineage = TypeUtil.join(schema,
              new Schema(MetadataColumns.ROW_ID, MetadataColumns.LAST_UPDATED_SEQUENCE_NUMBER));
          write(dir.resolve(s.snapshotId() + ".lineage.jsonl"), read(t, s.snapshotId(), withLineage));
          lineageRef = "\"" + s.snapshotId() + ".lineage.jsonl\"";
        }
        if (snaps.length() > 0) snaps.append(',');
        snaps.append(String.format(
            "{\"snapshot_id\":%d,\"sequence_number\":%d,\"operation\":\"%s\",\"rows\":%d,\"data_files\":%d,"
                + "\"delete_files\":%d,\"dvs\":%d,\"first_row_id\":%s,\"added_rows\":%s,"
                + "\"lakespace_txn\":%s,\"rows_file\":\"%d.rows.jsonl\",\"lineage_file\":%s}",
            s.snapshotId(), s.sequenceNumber(), s.operation(), rows.size(), dataFiles, deleteFiles, dvs,
            s.firstRowId(), s.addedRows(),
            sum.containsKey("lakespace.txn-id") ? "\"" + sum.get("lakespace.txn-id") + "\"" : "null",
            s.snapshotId(), lineageRef));
      }
      int statisticsBlobs = checkStatistics(t, violations);
      if (md.formatVersion() >= 3 && prevEnd != null && md.nextRowId() < prevEnd)
        violations.add("table next-row-id " + md.nextRowId() + " below assigned " + prevEnd);
      if (!firstTable) report.append(',');
      firstTable = false;
      report.append(String.format(
          "{\"table\":\"%s\",\"format_version\":%d,\"metadata_reparsed\":true,\"next_row_id\":%d,"
              + "\"partition_checked_files\":%d,\"statistics_blobs_checked\":%d,\"violations\":%s,"
              + "\"snapshots\":[%s]}",
          name, md.formatVersion(), md.nextRowId(), partitionChecked.size(), statisticsBlobs,
          jsonList(violations), snaps));
    }
    report.append("]}");
    Files.writeString(out.resolve("report.json"), report.toString());
    catalog.close();
  }

  /**
   * Checks every theta-sketch blob of the table's statistics files: Iceberg Java's Puffin reader
   * reads it, DataSketches Java wraps it, and its retained hashes must be exactly the hashes below
   * its theta of the snapshot's live values, each hashed as Iceberg updates a sketch (the non-null
   * value's single-value binary form); its {@code ndv} property must be the sketch's estimate.
   */
  private static int checkStatistics(Table t, List<String> violations) throws Exception {
    int checked = 0;
    for (org.apache.iceberg.StatisticsFile sf : t.statisticsFiles()) {
      org.apache.iceberg.io.InputFile in = t.io().newInputFile(sf.path());
      try (org.apache.iceberg.puffin.PuffinReader r = org.apache.iceberg.puffin.Puffin.read(in)
          .withFileSize(sf.fileSizeInBytes())
          .withFooterSize(sf.fileFooterSizeInBytes())
          .build()) {
        List<org.apache.iceberg.puffin.BlobMetadata> blobs = r.fileMetadata().blobs();
        if (blobs.size() != sf.blobMetadata().size())
          violations.add(sf.path() + ": footer has " + blobs.size() + " blobs, metadata "
              + sf.blobMetadata().size());
        for (org.apache.iceberg.util.Pair<org.apache.iceberg.puffin.BlobMetadata, java.nio.ByteBuffer> p
            : r.readAll(blobs)) {
          org.apache.iceberg.puffin.BlobMetadata b = p.first();
          if (!b.type().equals("apache-datasketches-theta-v1")) continue;
          checked++;
          Snapshot snap = t.snapshot(b.snapshotId());
          Schema schema = t.schemas().get(snap.schemaId());
          org.apache.iceberg.types.Types.NestedField f = schema.findField(b.inputFields().get(0));
          java.nio.ByteBuffer buf = p.second();
          byte[] bytes = new byte[buf.remaining()];
          buf.duplicate().get(bytes);
          org.apache.datasketches.theta.Sketch written =
              org.apache.datasketches.theta.Sketches.wrapSketch(
                  org.apache.datasketches.memory.Memory.wrap(bytes));
          // Every live value's hash, as UpdateSketch.update hashes the bytes
          // Iceberg updates with (the value's single-value form).
          java.util.Set<Long> exact = new java.util.HashSet<>();
          Schema projected = schema.select(f.name());
          InternalRecordWrapper internal = new InternalRecordWrapper(projected.asStruct());
          try (CloseableIterable<Record> rows =
              IcebergGenerics.read(t).useSnapshot(b.snapshotId()).select(f.name()).build()) {
            for (Record rec : rows) {
              Object v = internal.wrap(rec).get(0, Object.class);
              if (v == null) continue;
              java.nio.ByteBuffer vb =
                  org.apache.iceberg.types.Conversions.toByteBuffer(f.type(), v);
              byte[] raw = new byte[vb.remaining()];
              vb.duplicate().get(raw);
              if (raw.length == 0) continue; // UpdateSketch ignores empty input
              exact.add(
                  org.apache.datasketches.hash.MurmurHash3.hash(
                          raw, org.apache.datasketches.thetacommon.ThetaUtil.DEFAULT_UPDATE_SEED)[0]
                      >>> 1);
            }
          }
          // A theta sketch keeps exactly the hashes below its theta. Which
          // theta it ends at depends on the update order, so the check is
          // against the true hash set, not against a sketch Java builds.
          long theta = written.getThetaLong();
          java.util.Set<Long> want = new java.util.HashSet<>();
          for (long h : exact) if (h < theta) want.add(h);
          String where = sf.path() + " field " + f.name();
          if (exact.size() < 4096 && written.isEstimationMode())
            violations.add(where + ": estimating with " + exact.size() + " distinct values");
          if (!hashes(written).equals(want))
            violations.add(where + ": retained hashes are not the live values' hashes below theta ("
                + written.getRetainedEntries(true) + " vs " + want.size() + ")");
          String ndv = b.properties().get("ndv");
          if (ndv == null || Long.parseLong(ndv) != (long) written.getEstimate())
            violations.add(where + ": ndv " + ndv + " != the sketch's estimate "
                + (long) written.getEstimate());
        }
      }
    }
    return checked;
  }

  private static java.util.Set<Long> hashes(org.apache.datasketches.theta.Sketch s) {
    java.util.Set<Long> out = new java.util.HashSet<>();
    org.apache.datasketches.theta.HashIterator it = s.iterator();
    while (it.next()) out.add(it.get());
    return out;
  }

  /** Reports {@code f} when one of its rows belongs to another partition than the file's. */
  private static void checkPartition(
      Table t, PartitionSpec spec, Schema schema, DataFile f, Snapshot s, List<String> v)
      throws Exception {
    PartitionKey key = new PartitionKey(spec, schema);
    InternalRecordWrapper wrap = new InternalRecordWrapper(schema.asStruct());
    java.util.Comparator<StructLike> cmp = Comparators.forType(spec.partitionType());
    try (CloseableIterable<Record> rows = Parquet.read(t.io().newInputFile(f.location()))
        .project(schema)
        .createReaderFunc(fs -> GenericParquetReaders.buildReader(schema, fs))
        .build()) {
      for (Record r : rows) {
        key.partition(wrap.wrap(r));
        if (cmp.compare(key, f.partition()) != 0) {
          v.add(s.snapshotId() + ": a row of " + f.location() + " belongs to " + key.toPath()
              + ", the file is recorded in " + spec.partitionToPath(f.partition()));
          return;
        }
      }
    }
  }

  private static void check(List<String> v, Snapshot s, Map<String, String> sum, String key, long actual) {
    String claimed = sum.get(key);
    if (claimed == null) v.add(s.snapshotId() + ": summary lacks " + key);
    else if (Long.parseLong(claimed) != actual)
      v.add(s.snapshotId() + ": " + key + "=" + claimed + " but planning found " + actual);
  }

  private static List<String> read(Table t, long snapshotId, Schema projection) throws Exception {
    List<String> lines = new ArrayList<>();
    try (CloseableIterable<Record> rows =
        IcebergGenerics.read(t).useSnapshot(snapshotId).project(projection).build()) {
      for (Record r : rows) lines.add(FixtureGen.canonical(projection, r));
    }
    Collections.sort(lines);
    return lines;
  }

  private static void write(Path p, List<String> lines) throws Exception {
    Files.write(p, lines);
  }

  /** Appends three rows with Iceberg Java's own writer and commit on top of LakeSpace's snapshot. */
  private static void interopAppend(RESTCatalog catalog, String name) throws Exception {
    Table t = catalog.loadTable(TableIdentifier.parse(name));
    String path = t.locationProvider().newDataLocation("java-interop-" + java.util.UUID.randomUUID() + ".parquet");
    DataWriter<Record> w = Parquet.writeData(t.io().newOutputFile(path))
        .schema(t.schema())
        .createWriterFunc(GenericParquetWriter::create)
        .withSpec(t.spec())
        .overwrite()
        .build();
    for (long id = 900_000; id < 900_003; id++) {
      GenericRecord r = GenericRecord.create(t.schema());
      r.setField("id", id);
      r.setField("region", "java");
      r.setField("qty", 1);
      w.write(r);
    }
    w.close();
    AppendFiles append = t.newAppend();
    append.appendFile(w.toDataFile());
    append.commit();
  }

  private static String jsonList(List<String> items) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < items.size(); i++) {
      if (i > 0) sb.append(',');
      sb.append('"').append(items.get(i).replace("\\", "\\\\").replace("\"", "\\\"")).append('"');
    }
    return sb.append(']').toString();
  }
}
