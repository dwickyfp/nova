//! Stage definitions in the engine catalog (`engine_stages`, migration
//! `0027_stages.sql`; grammar/pipelines.md §1). A stage is an object of
//! kind `stage`: its name, owner, comment and revision are its object's,
//! and its row holds the default folder and file format. Every change is a
//! compare-and-swap on the object's revision.
use super::*;
use lakespace_sql::plan::stages::{FileFormat, FormatType, NewStage, StageChange};

/// A live stage as the catalog holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct StageRow {
    pub object: Object,
    /// The account connection of an external stage; `None` for an
    /// internal one.
    pub connection: Option<String>,
    pub path: Option<String>,
    pub format: Option<FileFormat>,
}

/// The `engine_stages` values of a format.
struct FormatFields<'a> {
    format_type: Option<&'static str>,
    header: Option<bool>,
    delimiter: Option<&'a str>,
    quote: Option<&'a str>,
    null_if: Option<&'a [String]>,
    skip_rows: Option<i64>,
    encoding: Option<&'a str>,
    strip_outer_array: Option<bool>,
}

impl<'a> From<Option<&'a FileFormat>> for FormatFields<'a> {
    fn from(f: Option<&'a FileFormat>) -> Self {
        Self {
            format_type: f.map(|f| f.format_type.as_str()),
            header: f.and_then(|f| f.header),
            delimiter: f.and_then(|f| f.delimiter.as_deref()),
            quote: f.and_then(|f| f.quote.as_deref()),
            null_if: f.and_then(|f| f.null_if.as_deref()),
            skip_rows: f.and_then(|f| f.skip_rows),
            encoding: f.and_then(|f| f.encoding.as_deref()),
            strip_outer_array: f.and_then(|f| f.strip_outer_array),
        }
    }
}

fn format(row: &Row) -> Result<Option<FileFormat>> {
    let Some(kind) = row.get::<_, Option<&str>>("format_type") else {
        return Ok(None);
    };
    let mut f = FileFormat::new(FormatType::parse(kind).ok_or_else(unreadable)?);
    f.header = row.get("header");
    f.delimiter = row.get("delimiter");
    f.quote = row.get("quote");
    f.null_if = row.get("null_if");
    f.skip_rows = row.get("skip_rows");
    f.encoding = row.get("encoding");
    f.strip_outer_array = row.get("strip_outer_array");
    Ok(Some(f))
}

async fn write_definition(
    tx: &Transaction<'_>,
    stages: &str,
    id: &str,
    path: Option<&str>,
    format: Option<&FileFormat>,
) -> Result<()> {
    let f = FormatFields::from(format);
    tx.execute(
        &format!(
            "INSERT INTO {stages} AS existing (stage_id, path, format_type, header, delimiter, \
               quote, null_if, skip_rows, encoding, strip_outer_array) \
             VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
             ON CONFLICT (stage_id) DO UPDATE SET path = EXCLUDED.path, \
               format_type = EXCLUDED.format_type, header = EXCLUDED.header, \
               delimiter = EXCLUDED.delimiter, quote = EXCLUDED.quote, \
               null_if = EXCLUDED.null_if, skip_rows = EXCLUDED.skip_rows, \
               encoding = EXCLUDED.encoding, strip_outer_array = EXCLUDED.strip_outer_array"
        ),
        &[
            &id,
            &path,
            &f.format_type,
            &f.header,
            &f.delimiter,
            &f.quote,
            &f.null_if,
            &f.skip_rows,
            &f.encoding,
            &f.strip_outer_array,
        ],
    )
    .await
    .map_err(pg)?;
    Ok(())
}

pub(super) async fn insert_definition(
    tx: &Transaction<'_>,
    stages: &str,
    id: &str,
    new: &NewStage,
) -> Result<()> {
    write_definition(tx, stages, id, new.path.as_deref(), new.format.as_ref()).await?;
    // The connection of an external stage is fixed at creation: written
    // once, never by an ALTER.
    if let Some(connection) = &new.connection {
        tx.execute(
            &format!("UPDATE {stages} SET connection_name = $2 WHERE stage_id = $1::text::uuid"),
            &[&id, connection],
        )
        .await
        .map_err(pg)?;
    }
    Ok(())
}

/// The live stage `old` at its revision, locked.
async fn check_stage(tx: &Transaction<'_>, objects: &str, old: &Object) -> Result<()> {
    let current = locked_live(tx, objects, &old.id).await?;
    if current.kind != Kind::Stage || current.revision != old.revision {
        return Err(conflict());
    }
    Ok(())
}

impl ObjectCatalog {
    pub(super) fn stages(&self) -> String {
        format!("{}.engine_stages", self.schema)
    }

    /// The live stages of `database`, or the one named `name`, by name.
    pub async fn stages_of(
        &self,
        database: &str,
        name: Option<&ObjectName>,
    ) -> Result<Vec<StageRow>> {
        let columns = COLUMNS
            .split(", ")
            .map(|c| format!("o.{c}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT {columns}, s.connection_name, s.path, s.format_type, s.header, s.delimiter, \
               s.quote, s.null_if, s.skip_rows, s.encoding, s.strip_outer_array \
             FROM {objects} o JOIN {stages} s ON s.stage_id = o.object_id \
             WHERE o.kind = 'stage' AND o.dropped_at IS NULL AND o.database_name = $1 \
               AND ($2::text IS NULL OR (o.schema_name = $2 AND o.object_name = $3)) \
             ORDER BY o.schema_name, o.object_name",
            objects = self.objects(),
            stages = self.stages(),
        );
        let rows = self
            .client
            .lock()
            .await
            .query(
                &sql,
                &[&database, &name.map(|n| &n.schema), &name.map(|n| &n.name)],
            )
            .await
            .map_err(pg)?;
        rows.iter()
            .map(|row| {
                Ok(StageRow {
                    object: read(row)?,
                    connection: row.get("connection_name"),
                    path: row.get("path"),
                    format: format(row)?,
                })
            })
            .collect()
    }

    /// Retires the live stage `old` at its revision and records `new` (a
    /// stage of the same name, with an object ID of its own) in one
    /// transaction: `CREATE OR REPLACE STAGE`.
    pub async fn replace_stage(&self, old: &Object, new: &NewObject) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        let schema = self.schema.clone();
        self.serializable(|tx| {
            let (names, schema, old, new) =
                (names.clone(), schema.clone(), old.clone(), new.clone());
            Box::pin(async move {
                check_stage(tx, &names.0, &old).await?;
                retire(tx, &names.0, &old.id).await?;
                insert(tx, &names, &schema, &new).await
            })
        })
        .await
    }

    /// Changes the live stage `old` at its revision: its folder, format
    /// and comment, each when given.
    pub async fn alter_stage(&self, old: &Object, change: &StageChange) -> Result<()> {
        let (objects, stages) = (self.objects(), self.stages());
        self.serializable(|tx| {
            let (objects, stages, old, change) =
                (objects.clone(), stages.clone(), old.clone(), change.clone());
            Box::pin(async move {
                check_stage(tx, &objects, &old).await?;
                let row = tx
                    .query_one(
                        &format!(
                            "SELECT path, format_type, header, delimiter, quote, null_if, \
                               skip_rows, encoding, strip_outer_array \
                             FROM {stages} WHERE stage_id = $1::text::uuid FOR UPDATE"
                        ),
                        &[&old.id],
                    )
                    .await
                    .map_err(pg)?;
                let path = match change.path {
                    Some(p) => p,
                    None => row.get("path"),
                };
                let format = match change.format {
                    Some(f) => f,
                    None => format(&row)?,
                };
                write_definition(tx, &stages, &old.id, path.as_deref(), format.as_ref()).await?;
                let comment = change.comment.unwrap_or(old.comment.clone());
                tx.execute(
                    &format!(
                        "UPDATE {objects} SET comment = $2, altered_at = now(), \
                           revision = revision + 1 WHERE object_id = $1::text::uuid"
                    ),
                    &[&old.id, &comment],
                )
                .await
                .map_err(pg)?;
                Ok(())
            })
        })
        .await
    }

    /// Drops the live stage `old` at its revision.
    pub async fn drop_stage(&self, old: &Object) -> Result<()> {
        let objects = self.objects();
        self.serializable(|tx| {
            let (objects, old) = (objects.clone(), old.clone());
            Box::pin(async move {
                check_stage(tx, &objects, &old).await?;
                retire(tx, &objects, &old.id).await
            })
        })
        .await
    }
}

async fn retire(tx: &Transaction<'_>, objects: &str, id: &str) -> Result<()> {
    tx.execute(
        &format!(
            "UPDATE {objects} SET dropped_at = now(), revision = revision + 1 \
             WHERE object_id = $1::text::uuid"
        ),
        &[&id],
    )
    .await
    .map_err(pg)?;
    Ok(())
}
