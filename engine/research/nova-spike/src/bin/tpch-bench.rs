//! TPC-H on the research stack (R2). Research only.
//!
//! ```text
//! tpch-bench load   --sf 10           # generate + append both namespaces (v2, v3)
//! tpch-bench delete --sf 10           # delete-heavy rounds (MoR) on both
//! tpch-bench sizes  --sf 10           # bytes per namespace, data vs delete files
//! tpch-bench run    --sf 10 --reps 5 [--modes ..] [--variants ..] [--queries 1,3]
//! tpch-bench profile --sf 10          # operator profile + Ballista stage count
//! ```
//!
//! `run` checks every result against a plain-Parquet DataFusion reference over
//! the same data files (the delete-heavy reference applies the delete rounds'
//! predicate), then times each query: one warm-up pass and `--reps` timed
//! passes, query and configuration order shuffled per pass with a fixed seed.
//! Output: `target/r1-evidence/tpch/sf<N>-{raw.jsonl,summary.json}`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use datafusion::arrow::array::{Array, ArrayRef, Float32Array, Float64Array};
use datafusion::arrow::datatypes::DataType;
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::datasource::file_format::parquet::ParquetFormat;
use datafusion::datasource::listing::{
    ListingOptions, ListingTable, ListingTableConfig, ListingTableUrl,
};
use datafusion::prelude::{SessionConfig, SessionContext};
use futures::TryStreamExt;
use iceberg::Catalog;
use iceberg::spec::FormatVersion;
use iceberg::{NamespaceIdent, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use nova_iceberg::catalog;
use nova_iceberg::{BindOptions, NovaIcebergTableProvider};
use nova_iceberg_write::producer::live_files;
use nova_iceberg_write::rest::CommitPort;
use nova_spike::cluster;
use nova_spike::research_stack::{LAKE_BUCKET, LAKE_PROFILE, ResearchStack};
use nova_spike::tpch::{self, Manifest};
use nova_spike::write_support::{coordinator, rest_port};
use object_store::ObjectStore;
use serde_json::{Value, json};

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const QUERY_TIMEOUT: Duration = Duration::from_secs(900);

struct Args {
    cmd: String,
    sf: f64,
    reps: usize,
    modes: Vec<String>,
    variants: Vec<String>,
    queries: Vec<u32>,
    executors: usize,
    vcores: usize,
    partitions: usize,
    seed: u64,
    /// Suffix for output files, so reruns do not overwrite a run.
    tag: String,
}

fn args() -> Args {
    let mut a = std::env::args().skip(1);
    let cmd = a.next().unwrap_or_else(|| "help".into());
    let mut out = Args {
        cmd,
        sf: 1.0,
        reps: 5,
        modes: vec!["ballista".into(), "df-iceberg".into(), "df-parquet".into()],
        variants: vec!["v2".into(), "v3".into(), "v2-del".into(), "v3-del".into()],
        queries: (1..=22).collect(),
        executors: 4,
        vcores: 2,
        partitions: 8,
        seed: 20261130,
        tag: String::new(),
    };
    let list = |s: String| s.split(',').map(String::from).collect::<Vec<_>>();
    while let Some(k) = a.next() {
        let v = a.next().unwrap_or_else(|| panic!("{k} needs a value"));
        match k.as_str() {
            "--sf" => out.sf = v.parse().unwrap(),
            "--reps" => out.reps = v.parse().unwrap(),
            "--modes" => out.modes = list(v),
            "--variants" => out.variants = list(v),
            "--queries" => out.queries = list(v).iter().map(|q| q.parse().unwrap()).collect(),
            "--executors" => out.executors = v.parse().unwrap(),
            "--vcores" => out.vcores = v.parse().unwrap(),
            "--partitions" => out.partitions = v.parse().unwrap(),
            "--seed" => out.seed = v.parse().unwrap(),
            "--tag" => out.tag = format!("-{v}"),
            other => panic!("unknown option {other}"),
        }
    }
    out
}

fn versions() -> [FormatVersion; 2] {
    [FormatVersion::V2, FormatVersion::V3]
}

#[tokio::main(flavor = "multi_thread", worker_threads = 12)]
async fn main() -> Res<()> {
    let a = args();
    let stack = ResearchStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await?;
    match a.cmd.as_str() {
        "load" => load(&a, &stack, &polaris).await,
        "delete" => delete(&a, &stack, &polaris).await,
        "sizes" => sizes(&a, &stack, &polaris).await,
        "run" => run(&a, &stack, &polaris).await,
        "profile" => profile(&a, &stack, &polaris).await,
        _ => {
            eprintln!("usage: tpch-bench load|delete|sizes|run|profile --sf N [options]");
            Ok(())
        }
    }
}

async fn load(a: &Args, stack: &ResearchStack, polaris: &RestCatalog) -> Res<()> {
    let c = coordinator(
        stack,
        Arc::new(rest_port(stack).await),
        cluster::evidence_dir().join("tpch").join("intents"),
    );
    let mut m = Manifest::load(a.sf);
    for fv in versions() {
        let ns = tpch::namespace(a.sf, fv);
        for table in tpch::TABLES {
            if tpch::ensure_table(polaris, &ns, table, fv).await? {
                println!("{ns}.{table}: already loaded");
            } else {
                let t0 = Instant::now();
                let r = tpch::load_table(&c, &ns, table, a.sf).await?;
                println!(
                    "{ns}.{table}: {:?} snapshot {:?} in {:.1}s",
                    r.state,
                    r.snapshot_id,
                    t0.elapsed().as_secs_f64()
                );
            }
            let t = polaris
                .load_table(&TableIdent::new(
                    NamespaceIdent::new(ns.clone()),
                    table.into(),
                ))
                .await?;
            let base = t.metadata().current_snapshot().unwrap().snapshot_id();
            m.namespaces
                .entry(ns.clone())
                .or_default()
                .base
                .entry(table.into())
                .or_insert(base);
        }
    }
    m.save()?;
    Ok(())
}

async fn delete(a: &Args, stack: &ResearchStack, polaris: &RestCatalog) -> Res<()> {
    let c = coordinator(
        stack,
        Arc::new(rest_port(stack).await),
        cluster::evidence_dir().join("tpch").join("intents"),
    );
    let mut m = Manifest::load(a.sf);
    for fv in versions() {
        let ns = tpch::namespace(a.sf, fv);
        let snaps = m.namespaces.get(&ns).cloned().unwrap_or_default();
        if !snaps.deletes.is_empty() {
            println!("{ns}: delete rounds already applied");
            continue;
        }
        for k in tpch::DELETE_ROUNDS {
            let t0 = Instant::now();
            let reports = tpch::delete_round(&c, &ns, k).await?;
            println!(
                "{ns}: round k={k}: {:?} in {:.1}s",
                reports.iter().map(|r| r.snapshot_id).collect::<Vec<_>>(),
                t0.elapsed().as_secs_f64()
            );
        }
        let entry = m.namespaces.entry(ns.clone()).or_default();
        for table in tpch::TABLES {
            let t = polaris
                .load_table(&TableIdent::new(
                    NamespaceIdent::new(ns.clone()),
                    table.into(),
                ))
                .await?;
            entry.deletes.insert(
                table.into(),
                t.metadata().current_snapshot().unwrap().snapshot_id(),
            );
        }
        m.save()?;
    }
    Ok(())
}

async fn sizes(a: &Args, stack: &ResearchStack, polaris: &RestCatalog) -> Res<()> {
    let store = stack.reader_object_store()?;
    let mut out = BTreeMap::new();
    for fv in versions() {
        let ns = tpch::namespace(a.sf, fv);
        let mut per = BTreeMap::new();
        for table in tpch::TABLES {
            let t = polaris
                .load_table(&TableIdent::new(
                    NamespaceIdent::new(ns.clone()),
                    table.into(),
                ))
                .await?;
            let loc = t.metadata().location().to_string();
            let prefix = loc
                .strip_prefix(&format!("s3://{LAKE_BUCKET}/"))
                .ok_or("table outside the research bucket")?;
            let (mut data, mut deletes, mut meta, mut files) = (0u64, 0u64, 0u64, 0u64);
            let mut list = store.list(Some(&object_store::path::Path::from(prefix)));
            while let Some(o) = list.try_next().await? {
                let p = o.location.as_ref();
                files += 1;
                if p.contains("/metadata/") {
                    meta += o.size;
                } else if p.ends_with(".puffin") || p.contains("/pos-") {
                    deletes += o.size;
                } else {
                    data += o.size;
                }
            }
            per.insert(
                table,
                json!({"data_bytes": data, "delete_bytes": deletes, "metadata_bytes": meta, "objects": files}),
            );
        }
        let total: u64 = per
            .values()
            .map(|v| {
                v["data_bytes"].as_u64().unwrap()
                    + v["delete_bytes"].as_u64().unwrap()
                    + v["metadata_bytes"].as_u64().unwrap()
            })
            .sum();
        println!("{ns}: {:.2} GiB", total as f64 / (1u64 << 30) as f64);
        out.insert(ns, json!({"tables": per, "total_bytes": total}));
    }
    let p = cluster::evidence_dir()
        .join("tpch")
        .join(format!("sf{}-sizes.json", tpch::sf_label(a.sf)));
    std::fs::write(p, serde_json::to_vec_pretty(&out)?)?;
    Ok(())
}

/// Result rows as sorted strings; floats rounded to 9 significant digits so
/// summation order does not count as a difference.
fn result_rows(batches: &[RecordBatch]) -> Res<Vec<String>> {
    let opts = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for b in batches {
        let cols: Vec<ArrayRef> = b
            .columns()
            .iter()
            .map(|c| match c.data_type() {
                DataType::Float64 | DataType::Float32 => round(c),
                _ => c.clone(),
            })
            .collect();
        let fmts: Vec<ArrayFormatter> = cols
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &opts))
            .collect::<Result<_, _>>()?;
        for r in 0..b.num_rows() {
            let cells: Vec<String> = fmts.iter().map(|f| f.value(r).to_string()).collect();
            rows.push(cells.join("|"));
        }
    }
    rows.sort();
    Ok(rows)
}

fn round(c: &ArrayRef) -> ArrayRef {
    let f = |v: f64| {
        if v == 0.0 || !v.is_finite() {
            return v;
        }
        let mag = 10f64.powi(8 - v.abs().log10().floor() as i32);
        (v * mag).round() / mag
    };
    if let Some(a) = c.as_any().downcast_ref::<Float64Array>() {
        Arc::new(a.iter().map(|v| v.map(f)).collect::<Float64Array>())
    } else {
        let a = c.as_any().downcast_ref::<Float32Array>().unwrap();
        Arc::new(
            a.iter()
                .map(|v| v.map(|x| f(x as f64)))
                .collect::<Float64Array>(),
        )
    }
}

fn digest(rows: &[String]) -> String {
    // FNV-1a over the canonical rows: a stable fingerprint for the raw log.
    let mut h: u64 = 0xcbf29ce484222325;
    for r in rows {
        for b in r.bytes().chain(std::iter::once(b'\n')) {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    format!("{h:016x}")
}

/// The data a variant reads: base or delete-heavy.
fn data_kind(variant: &str) -> &'static str {
    if variant.ends_with("-del") {
        "del"
    } else {
        "base"
    }
}

fn variant_ns(sf: f64, variant: &str) -> String {
    let fv = if variant.starts_with("v2") {
        FormatVersion::V2
    } else {
        FormatVersion::V3
    };
    tpch::namespace(sf, fv)
}

/// Plain-Parquet reference: DataFusion over the v3 namespace's data files,
/// with the delete rounds' predicate as views for the delete-heavy data.
async fn reference_ctx(a: &Args, stack: &ResearchStack, kind: &str) -> Res<SessionContext> {
    let ctx =
        SessionContext::new_with_config(SessionConfig::new().with_target_partitions(a.partitions));
    let url = url::Url::parse(&format!("s3://{LAKE_BUCKET}"))?;
    ctx.register_object_store(&url, Arc::new(stack.reader_object_store()?));
    let ns = tpch::namespace(a.sf, FormatVersion::V3);
    // Table metadata read with the read-only keys (Polaris vends none here).
    let port = rest_port(stack).await;
    let io = stack.reader_profiles().profile_file_io(LAKE_PROFILE)?;
    for table in tpch::TABLES {
        let t = port
            .load(
                &TableIdent::new(NamespaceIdent::new(ns.clone()), table.into()),
                &io,
            )
            .await?;
        // Merge-on-read deletes never remove data files: the live data files
        // are exactly the loaded ones.
        let urls: Vec<ListingTableUrl> = live_files(&t)
            .await?
            .data
            .iter()
            .map(|e| ListingTableUrl::parse(e.file.file_path()))
            .collect::<Result<_, _>>()?;
        let opts =
            ListingOptions::new(Arc::new(ParquetFormat::default())).with_file_extension(".parquet");
        let config = ListingTableConfig::new_with_multi_paths(urls)
            .with_listing_options(opts)
            .infer_schema(&ctx.state())
            .await?;
        let raw = Arc::new(ListingTable::try_new(config)?);
        let filtered = match (kind, table) {
            ("del", "orders") => Some(tpch::kept_predicate("o_orderkey")),
            ("del", "lineitem") => Some(tpch::kept_predicate("l_orderkey")),
            _ => None,
        };
        match filtered {
            None => {
                ctx.register_table(table, raw)?;
            }
            Some(pred) => {
                ctx.register_table(format!("{table}_all"), raw)?;
                ctx.sql(&format!(
                    "CREATE VIEW {table} AS SELECT * FROM {table}_all WHERE {pred}"
                ))
                .await?
                .collect()
                .await?;
            }
        }
    }
    Ok(ctx)
}

/// Nova providers for one variant, pinned to the manifest's snapshots.
async fn providers(
    a: &Args,
    stack: &ResearchStack,
    polaris: &RestCatalog,
    m: &Manifest,
    variant: &str,
) -> Res<Vec<(String, Arc<NovaIcebergTableProvider>)>> {
    let ns = variant_ns(a.sf, variant);
    let snaps = m
        .namespaces
        .get(&ns)
        .ok_or_else(|| format!("{ns} not loaded"))?;
    let ids = if data_kind(variant) == "del" {
        &snaps.deletes
    } else {
        &snaps.base
    };
    let readers = stack.reader_profiles();
    let mut out = Vec::new();
    for table in tpch::TABLES {
        let id = *ids
            .get(table)
            .ok_or_else(|| format!("{ns}.{table}: no snapshot for {variant}"))?;
        let p = NovaIcebergTableProvider::bind_from_catalog(
            polaris,
            &readers,
            LAKE_PROFILE,
            &format!("{ns}.{table}"),
            &BindOptions {
                snapshot_id: Some(id),
                target_partitions: a.partitions as u32,
                target_split_bytes: 64 << 20,
                row_lineage: false,
                ..BindOptions::default()
            },
        )
        .await?;
        out.push((table.to_string(), Arc::new(p)));
    }
    Ok(out)
}

fn register(ctx: &SessionContext, ps: &[(String, Arc<NovaIcebergTableProvider>)]) -> Res<()> {
    for (name, p) in ps {
        let _ = ctx.deregister_table(name.as_str());
        ctx.register_table(name.as_str(), p.clone())?;
    }
    Ok(())
}

/// Runs a query's statements; returns the rows of the last statement that
/// returned rows and the wall time of the whole query.
async fn execute(ctx: &SessionContext, stmts: &[String]) -> Res<(Vec<String>, f64)> {
    let t0 = Instant::now();
    let mut rows = Vec::new();
    for s in stmts {
        let batches = ctx.sql(s).await?.collect().await?;
        let lower = s.trim_start().to_ascii_lowercase();
        if !(lower.starts_with("create") || lower.starts_with("drop")) {
            rows = result_rows(&batches)?;
        }
    }
    Ok((rows, t0.elapsed().as_secs_f64() * 1000.0))
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            let j = (self.next() % (i as u64 + 1)) as usize;
            v.swap(i, j);
        }
    }
}

async fn run(a: &Args, stack: &ResearchStack, polaris: &RestCatalog) -> Res<()> {
    let m = Manifest::load(a.sf);
    let queries: Vec<(u32, Vec<String>)> = tpch::queries(&tpch::queries_dir())
        .into_iter()
        .filter(|(q, _)| a.queries.contains(q))
        .collect();
    let dir = cluster::evidence_dir().join("tpch");
    std::fs::create_dir_all(&dir)?;
    let label = format!("{}{}", tpch::sf_label(a.sf), a.tag);

    // Reference results, per data kind.
    let kinds: Vec<&str> = {
        let mut k: Vec<&str> = a.variants.iter().map(|v| data_kind(v)).collect();
        k.sort();
        k.dedup();
        k
    };
    let mut refs: HashMap<String, SessionContext> = HashMap::new();
    let mut expected: HashMap<(String, u32), Vec<String>> = HashMap::new();
    for kind in &kinds {
        let ctx = reference_ctx(a, stack, kind).await?;
        for (q, stmts) in &queries {
            let (rows, ms) = execute(&ctx, stmts).await?;
            println!("reference {kind} q{q}: {} rows, {ms:.0} ms", rows.len());
            expected.insert((kind.to_string(), *q), rows);
        }
        refs.insert(kind.to_string(), ctx);
    }

    // Engine configurations.
    let evidence = dir.join(format!("sf{label}-executors.jsonl"));
    let _ = std::fs::remove_file(&evidence);
    let ballista = if a.modes.iter().any(|m| m == "ballista") {
        Some(
            cluster::start_in_process_with(
                stack.reader_profiles(),
                a.executors,
                a.vcores,
                &evidence,
                None,
            )
            .await?,
        )
    } else {
        None
    };
    if let Some(b) = &ballista {
        b.sql(&format!(
            "SET datafusion.execution.target_partitions = '{}'",
            a.partitions
        ))
        .await?
        .collect()
        .await?;
    }
    let local = SessionContext::new_with_config(
        SessionConfig::new()
            .with_target_partitions(a.partitions)
            .with_extension(Arc::new(stack.reader_profiles())),
    );
    let mut bound = HashMap::new();
    for v in &a.variants {
        bound.insert(v.clone(), providers(a, stack, polaris, &m, v).await?);
    }
    let mut configs: Vec<(String, String)> = Vec::new();
    for mode in &a.modes {
        for v in &a.variants {
            // The Parquet reference reads base or delete-heavy data, not a format version.
            if mode == "df-parquet" && v.starts_with("v2") {
                continue;
            }
            configs.push((mode.clone(), v.clone()));
        }
    }

    let raw_path = dir.join(format!("sf{label}-raw.jsonl"));
    let mut raw = std::fs::File::create(&raw_path)?;
    let mut rng = Rng(a.seed);
    let mut samples: BTreeMap<(String, String, u32), Vec<f64>> = BTreeMap::new();
    let mut failures: BTreeMap<(String, String, u32), String> = BTreeMap::new();
    for rep in 0..=a.reps {
        let mut order: Vec<usize> = (0..queries.len()).collect();
        rng.shuffle(&mut order);
        for qi in order {
            let (q, stmts) = &queries[qi];
            let mut cfgs = configs.clone();
            rng.shuffle(&mut cfgs);
            for (mode, variant) in cfgs {
                let key = (mode.clone(), variant.clone(), *q);
                if failures.contains_key(&key) {
                    continue;
                }
                let ctx = match mode.as_str() {
                    "ballista" => ballista.as_ref().unwrap(),
                    "df-iceberg" => &local,
                    _ => &refs[data_kind(&variant)],
                };
                if mode != "df-parquet" {
                    register(ctx, &bound[&variant])?;
                }
                let load_before = host_load();
                let started_unix = unix_seconds();
                let r = tokio::time::timeout(QUERY_TIMEOUT, execute(ctx, stmts)).await;
                let load_after = host_load();
                let (status, ms, rows, hash) = match r {
                    Err(_) => ("TIMEOUT".to_string(), None, 0, String::new()),
                    Ok(Err(e)) => (format!("ERROR: {e}"), None, 0, String::new()),
                    Ok(Ok((rows, ms))) => {
                        let exp = &expected[&(data_kind(&variant).to_string(), *q)];
                        let s = if &rows == exp { "MATCH" } else { "MISMATCH" };
                        (s.to_string(), Some(ms), rows.len(), digest(&rows))
                    }
                };
                let rec = json!({
                    "rep": rep, "warmup": rep == 0, "mode": mode, "variant": variant,
                    "query": q, "status": status, "ms": ms, "rows": rows, "digest": hash,
                    "started_unix": started_unix,
                    "load_before": load_before, "load_after": load_after,
                });
                use std::io::Write;
                writeln!(raw, "{rec}")?;
                println!("{rec}");
                if status != "MATCH" {
                    failures.insert(key, status);
                } else if rep > 0 {
                    samples.entry(key).or_default().push(ms.unwrap());
                }
            }
        }
    }

    let summary = summarize(a, &configs, &queries, &samples, &failures, &mut rng);
    std::fs::write(
        dir.join(format!("sf{label}-summary.json")),
        serde_json::to_vec_pretty(&summary)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&summary["configs"])?);
    Ok(())
}

/// Two-sided 95% Student t quantile for `df` degrees of freedom.
fn t975(df: usize) -> f64 {
    const T: [f64; 30] = [
        12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160,
        2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056,
        2.052, 2.048, 2.045, 2.042,
    ];
    if df == 0 {
        f64::NAN
    } else if df <= 30 {
        T[df - 1]
    } else {
        1.96
    }
}

fn stats(xs: &[f64]) -> Value {
    let n = xs.len();
    let mean = xs.iter().sum::<f64>() / n as f64;
    let var = if n > 1 {
        xs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1) as f64
    } else {
        f64::NAN
    };
    let half = t975(n - 1) * (var / n as f64).sqrt();
    let mut s = xs.to_vec();
    s.sort_by(f64::total_cmp);
    let median = if n % 2 == 1 {
        s[n / 2]
    } else {
        (s[n / 2 - 1] + s[n / 2]) / 2.0
    };
    json!({
        "n": n, "mean_ms": mean, "ci95_low_ms": mean - half, "ci95_high_ms": mean + half,
        "median_ms": median, "min_ms": s[0], "max_ms": s[n - 1],
    })
}

fn geomean(xs: impl Iterator<Item = f64>) -> f64 {
    let (sum, n) = xs.fold((0.0, 0usize), |(s, n), x| (s + x.ln(), n + 1));
    (sum / n as f64).exp()
}

fn summarize(
    a: &Args,
    configs: &[(String, String)],
    queries: &[(u32, Vec<String>)],
    samples: &BTreeMap<(String, String, u32), Vec<f64>>,
    failures: &BTreeMap<(String, String, u32), String>,
    rng: &mut Rng,
) -> Value {
    let mut out = Vec::new();
    for (mode, variant) in configs {
        let mut per_query = BTreeMap::new();
        let mut ok: Vec<&Vec<f64>> = Vec::new();
        for (q, _) in queries {
            let key = (mode.clone(), variant.clone(), *q);
            if let Some(f) = failures.get(&key) {
                per_query.insert(format!("q{q:02}"), json!({"status": f}));
            } else if let Some(xs) = samples.get(&key) {
                let mut s = stats(xs);
                s["status"] = json!("MATCH");
                per_query.insert(format!("q{q:02}"), s);
                ok.push(xs);
            }
        }
        let complete = ok.len() == queries.len();
        // Geometric mean of per-query means, with a bootstrap 95% interval
        // (each query's samples resampled with replacement, 2000 rounds).
        let (gm, lo, hi) = if complete {
            let gm = geomean(ok.iter().map(|xs| xs.iter().sum::<f64>() / xs.len() as f64));
            let mut boots: Vec<f64> = (0..2000)
                .map(|_| {
                    geomean(ok.iter().map(|xs| {
                        let n = xs.len();
                        (0..n)
                            .map(|_| xs[(rng.next() % n as u64) as usize])
                            .sum::<f64>()
                            / n as f64
                    }))
                })
                .collect();
            boots.sort_by(f64::total_cmp);
            (Some(gm), Some(boots[50]), Some(boots[1949]))
        } else {
            (None, None, None)
        };
        let total: f64 = ok
            .iter()
            .map(|xs| xs.iter().sum::<f64>() / xs.len() as f64)
            .sum();
        out.push(json!({
            "mode": mode, "variant": variant,
            "queries_matched": ok.len(), "queries": queries.len(),
            "geomean_ms": gm, "geomean_ci95_ms": [lo, hi],
            "sum_of_means_ms": total,
            "per_query": per_query,
        }));
    }
    json!({
        "scale_factor": a.sf, "timed_reps": a.reps, "warmup_reps": 1, "seed": a.seed,
        "ballista": {"executors": a.executors, "vcores_per_executor": a.vcores},
        "target_partitions": a.partitions,
        "configs": out,
    })
}

/// Operator category of a physical plan node.
fn category(name: &str) -> &'static str {
    match name {
        "NovaDistributedIcebergScanExec" | "DataSourceExec" => "scan",
        "RepartitionExec" | "CoalescePartitionsExec" | "CoalesceBatchesExec" => "exchange",
        "FilterExec" | "ProjectionExec" => "filter_project",
        n if n.contains("Join") => "join",
        n if n.contains("Aggregate") => "aggregate",
        n if n.contains("Sort") => "sort",
        _ => "other",
    }
}

#[derive(Default)]
struct Profile {
    cpu_ns: BTreeMap<&'static str, u64>,
    scan_wall_ns: u64,
    bytes_scanned: u64,
    rows_scanned: u64,
    rows_repartitioned: u64,
}

fn walk(plan: &Arc<dyn datafusion::physical_plan::ExecutionPlan>, p: &mut Profile) {
    let name = plan.name();
    let cat = category(name);
    if let Some(m) = plan.metrics() {
        let m = m.aggregate_by_name();
        let sum = |k: &str| m.sum_by_name(k).map(|v| v.as_usize() as u64).unwrap_or(0);
        // Operators that do not report elapsed_compute report their own times.
        let cpu = match m.elapsed_compute() {
            Some(ns) if ns > 0 => ns as u64,
            _ => sum("repartition_time") + sum("send_time") + sum("build_time") + sum("join_time"),
        };
        *p.cpu_ns.entry(cat).or_default() += cpu;
        if cat == "scan" {
            p.scan_wall_ns += sum("scan_wall_time");
            p.bytes_scanned += sum("bytes_scanned");
            p.rows_scanned += m.output_rows().unwrap_or(0) as u64;
        }
        if name == "RepartitionExec" {
            p.rows_repartitioned += m.output_rows().unwrap_or(0) as u64;
        }
    }
    for c in plan.children() {
        walk(c, p);
    }
}

/// Where time goes, per query and variant, on the single-process engine over
/// the same Nova scan (operator CPU time summed over partitions), plus the
/// number of Ballista stages and shuffles the distributed planner makes.
async fn profile(a: &Args, stack: &ResearchStack, polaris: &RestCatalog) -> Res<()> {
    use ballista_scheduler::planner::{DefaultDistributedPlanner, DistributedPlanner};
    let m = Manifest::load(a.sf);
    let queries: Vec<(u32, Vec<String>)> = tpch::queries(&tpch::queries_dir())
        .into_iter()
        .filter(|(q, _)| a.queries.contains(q))
        .collect();
    let ctx = SessionContext::new_with_config(
        SessionConfig::new()
            .with_target_partitions(a.partitions)
            .with_extension(Arc::new(stack.reader_profiles())),
    );
    let mut out = Vec::new();
    for v in &a.variants {
        register(&ctx, &providers(a, stack, polaris, &m, v).await?)?;
        for (q, stmts) in &queries {
            execute(&ctx, stmts).await?; // warm-up
            let mut prof = Profile::default();
            let (mut wall, mut stages) = (0.0, 0usize);
            for s in stmts {
                let lower = s.trim_start().to_ascii_lowercase();
                if lower.starts_with("create") || lower.starts_with("drop") {
                    ctx.sql(s).await?.collect().await?;
                    continue;
                }
                let planned = ctx.sql(s).await?.create_physical_plan().await?;
                stages = DefaultDistributedPlanner::new()
                    .plan_query_stages(
                        &ballista_core::JobId::new("profile"),
                        planned,
                        ctx.state().config_options(),
                    )?
                    .len();
                let plan = ctx.sql(s).await?.create_physical_plan().await?;
                let t0 = Instant::now();
                datafusion::physical_plan::collect(plan.clone(), ctx.task_ctx()).await?;
                wall = t0.elapsed().as_secs_f64() * 1000.0;
                walk(&plan, &mut prof);
            }
            let cpu_total: u64 = prof.cpu_ns.values().sum();
            let rec = json!({
                "variant": v, "query": q, "wall_ms": wall,
                "cpu_ms": prof.cpu_ns.iter().map(|(k, ns)| (k.to_string(), *ns as f64 / 1e6)).collect::<BTreeMap<_, _>>(),
                "cpu_share": prof.cpu_ns.iter().map(|(k, ns)| (k.to_string(), *ns as f64 / cpu_total.max(1) as f64)).collect::<BTreeMap<_, _>>(),
                "scan_wall_ms_summed": prof.scan_wall_ns as f64 / 1e6,
                "bytes_scanned": prof.bytes_scanned, "rows_scanned": prof.rows_scanned,
                "rows_repartitioned": prof.rows_repartitioned,
                "ballista_stages": stages,
            });
            println!("{rec}");
            out.push(rec);
        }
    }
    std::fs::write(
        cluster::evidence_dir()
            .join("tpch")
            .join(format!("sf{}-profile.json", tpch::sf_label(a.sf))),
        serde_json::to_vec_pretty(&json!({
            "scale_factor": a.sf, "target_partitions": a.partitions,
            "engine": "DataFusion 56 single process over the Nova Iceberg scan",
            "profiles": out,
        }))?,
    )?;
    Ok(())
}

fn unix_seconds() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Host load around a query: the 1-minute load average and the CPU percent
/// of every other process (100 = one core), so contended passes can be
/// flagged and rerun.
/// Host load around a query. `other_cpu_pct` excludes this process and the
/// container VM; `vm_cpu_pct` is the VM alone. The VM runs the research
/// stack, whose MinIO serves the benchmark's own reads, so it is workload,
/// not contention (the Nova `docker` project shares it but idles).
fn host_load() -> Value {
    let loadavg = std::process::Command::new("sysctl")
        .args(["-n", "vm.loadavg"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|t| {
            t.trim_matches(|c: char| c == '{' || c == '}' || c.is_whitespace())
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<f64>().ok())
        });
    let me = std::process::id().to_string();
    let cpu = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=,%cpu=,comm="])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|t| {
            let (mut other, mut vm) = (0.0, 0.0);
            for l in t.lines() {
                let mut it = l.split_whitespace();
                let (Some(pid), Some(c)) = (it.next(), it.next()) else {
                    continue;
                };
                let Ok(c) = c.parse::<f64>() else { continue };
                let comm: String = it.collect::<Vec<_>>().join(" ");
                if pid == me {
                    continue;
                }
                if comm.contains("Virtualization.VirtualMachine") {
                    vm += c;
                } else {
                    other += c;
                }
            }
            (other, vm)
        });
    json!({
        "loadavg_1m": loadavg,
        "other_cpu_pct": cpu.map(|c| c.0),
        "vm_cpu_pct": cpu.map(|c| c.1),
    })
}
