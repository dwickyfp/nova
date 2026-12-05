//! SQL function definitions in the engine catalog (`engine_functions`,
//! migration `0029_functions.sql`; grammar/ddl.md §10). A function is an
//! object of kind `function`: its name, owner, comment and revision are its
//! object's, and its row holds the arguments, return type and body as
//! written. Every change is a compare-and-swap on the object's revision.
use super::*;
use lakespace_sql::plan::sql_functions::NewFunction;

/// A live function as the catalog holds it. Types are LakeSpace type
/// names; the session parses them again.
#[derive(Debug, Clone, PartialEq)]
pub struct FunctionRow {
    pub object: Object,
    pub parameter_names: Vec<String>,
    pub parameter_types: Vec<String>,
    pub return_type: String,
    pub body: String,
}

pub(super) async fn insert_definition(
    tx: &Transaction<'_>,
    functions: &str,
    id: &str,
    new: &NewFunction,
) -> Result<()> {
    let names: Vec<String> = new.params.iter().map(|p| p.name.clone()).collect();
    let types: Vec<String> = new.params.iter().map(|p| p.data_type.to_string()).collect();
    let returns = new.returns.to_string();
    tx.execute(
        &format!(
            "INSERT INTO {functions} (function_id, parameter_names, parameter_types, \
               return_type, body) VALUES ($1::text::uuid, $2, $3, $4, $5)"
        ),
        &[&id, &names, &types, &returns, &new.body],
    )
    .await
    .map_err(pg)?;
    Ok(())
}

/// The live function `old` at its revision, locked.
async fn check_function(tx: &Transaction<'_>, objects: &str, old: &Object) -> Result<()> {
    let current = locked_live(tx, objects, &old.id).await?;
    if current.kind != Kind::Function || current.revision != old.revision {
        return Err(conflict());
    }
    Ok(())
}

impl ObjectCatalog {
    pub(super) fn functions(&self) -> String {
        format!("{}.engine_functions", self.schema)
    }

    /// The live functions of `database`, or the one named `name`, by name.
    pub async fn functions_of(
        &self,
        database: &str,
        name: Option<&ObjectName>,
    ) -> Result<Vec<FunctionRow>> {
        let columns = COLUMNS
            .split(", ")
            .map(|c| format!("o.{c}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT {columns}, f.parameter_names, f.parameter_types, f.return_type, f.body \
             FROM {objects} o JOIN {functions} f ON f.function_id = o.object_id \
             WHERE o.kind = 'function' AND o.dropped_at IS NULL AND o.database_name = $1 \
               AND ($2::text IS NULL OR (o.schema_name = $2 AND o.object_name = $3)) \
             ORDER BY o.schema_name, o.object_name",
            objects = self.objects(),
            functions = self.functions(),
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
                Ok(FunctionRow {
                    object: read(row)?,
                    parameter_names: row.get("parameter_names"),
                    parameter_types: row.get("parameter_types"),
                    return_type: row.get("return_type"),
                    body: row.get("body"),
                })
            })
            .collect()
    }

    /// Retires the live function `old` at its revision and records `new`
    /// (a function of the same name, with an object ID of its own) in one
    /// transaction: `CREATE OR REPLACE FUNCTION`.
    pub async fn replace_function(&self, old: &Object, new: &NewObject) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        let schema = self.schema.clone();
        self.serializable(|tx| {
            let (names, schema, old, new) =
                (names.clone(), schema.clone(), old.clone(), new.clone());
            Box::pin(async move {
                check_function(tx, &names.0, &old).await?;
                retire(tx, &names.0, &old.id).await?;
                insert(tx, &names, &schema, &new).await
            })
        })
        .await
    }

    /// Drops the live function `old` at its revision.
    pub async fn drop_function(&self, old: &Object) -> Result<()> {
        let objects = self.objects();
        self.serializable(|tx| {
            let (objects, old) = (objects.clone(), old.clone());
            Box::pin(async move {
                check_function(tx, &objects, &old).await?;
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
