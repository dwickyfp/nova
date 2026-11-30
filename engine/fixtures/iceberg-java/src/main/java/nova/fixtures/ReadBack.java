package nova.fixtures;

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
 * Write gate, Iceberg Java side: loads tables Nova wrote into Polaris, re-parses their
 * metadata, plans every snapshot, checks snapshot summaries and deletion vectors, and writes
 * canonical rows (with row lineage on v3) per snapshot for the Rust test to compare with Nova's
 * reader. For a partitioned table it recomputes the partition of every row of every live data
 * file with Iceberg Java's transforms and reports a file whose rows do not all belong to its
 * recorded partition. With {@code --interop-append <table>} it also commits a Java append on top
 * of Nova's last snapshot.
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
      // Iceberg Java re-parses the metadata file Polaris holds for Nova's commits.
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
                + "\"nova_txn\":%s,\"rows_file\":\"%d.rows.jsonl\",\"lineage_file\":%s}",
            s.snapshotId(), s.sequenceNumber(), s.operation(), rows.size(), dataFiles, deleteFiles, dvs,
            s.firstRowId(), s.addedRows(),
            sum.containsKey("nova.txn-id") ? "\"" + sum.get("nova.txn-id") + "\"" : "null",
            s.snapshotId(), lineageRef));
      }
      if (md.formatVersion() >= 3 && prevEnd != null && md.nextRowId() < prevEnd)
        violations.add("table next-row-id " + md.nextRowId() + " below assigned " + prevEnd);
      if (!firstTable) report.append(',');
      firstTable = false;
      report.append(String.format(
          "{\"table\":\"%s\",\"format_version\":%d,\"metadata_reparsed\":true,\"next_row_id\":%d,"
              + "\"partition_checked_files\":%d,\"violations\":%s,\"snapshots\":[%s]}",
          name, md.formatVersion(), md.nextRowId(), partitionChecked.size(), jsonList(violations),
          snaps));
    }
    report.append("]}");
    Files.writeString(out.resolve("report.json"), report.toString());
    catalog.close();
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

  /** Appends three rows with Iceberg Java's own writer and commit on top of Nova's snapshot. */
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
