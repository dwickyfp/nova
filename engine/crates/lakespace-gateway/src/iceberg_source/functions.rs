//! SQL function definitions through the session (grammar/ddl.md §10): each
//! catalog database keeps its functions in its engine object catalog. Only
//! the definition is kept here; the session plans a function's body at
//! every call, under the caller's role.
use super::*;
use lakespace_sql::plan::sql_functions::{
    FunctionCatalog, FunctionInfo, FunctionParam, NewFunction, parse_type_text,
};

fn function_info(
    database: &str,
    row: lakespace_objects::functions::FunctionRow,
) -> LakeSpaceResult<FunctionInfo> {
    let o = row.object;
    let params = row
        .parameter_names
        .into_iter()
        .zip(row.parameter_types)
        .map(|(name, t)| {
            Ok(FunctionParam {
                name,
                data_type: parse_type_text(&t)?,
            })
        })
        .collect::<LakeSpaceResult<Vec<_>>>()?;
    Ok(FunctionInfo {
        name: TableReference::full(database, o.name.schema.as_str(), o.name.name.as_str()),
        id: o.id,
        revision: o.revision,
        params,
        returns: parse_type_text(&row.return_type)?,
        body: row.body,
        owner_role: o.owner_role,
        comment: o.comment,
        created_at: Some(o.created_at),
    })
}

impl IcebergDdl {
    /// The live function object `function` was read as, if it still is.
    async fn function_object(
        &self,
        function: &FunctionInfo,
    ) -> LakeSpaceResult<lakespace_objects::Object> {
        let (writer, _) = self.writer(&function.name)?;
        writer
            .objects
            .get(&object_name(&function.name))
            .await?
            .filter(|o| {
                o.kind == Kind::Function && o.id == function.id && o.revision == function.revision
            })
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    format!("function {} was changed concurrently", function.name),
                )
                .with_hint("run the statement again")
            })
    }
}

#[async_trait]
impl FunctionCatalog for IcebergDdl {
    async fn create_function(
        &self,
        name: &TableReference,
        new: &NewFunction,
        replace: Option<&FunctionInfo>,
    ) -> LakeSpaceResult<()> {
        let (writer, ident) = self.writer(name)?;
        if !writer
            .catalog
            .namespace_exists(ident.namespace())
            .await
            .map_err(|_| unavailable("read the schema"))?
        {
            return Err(not_found(name));
        }
        // A table the catalog holds without an engine record still takes
        // the name.
        if writer
            .catalog
            .table_exists(&ident)
            .await
            .map_err(|_| unavailable("check the function name"))?
        {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{name} already exists"),
            ));
        }
        let object = NewObject {
            name: object_name(name),
            kind: NewKind::Function(Box::new(new.clone())),
            owner_role: new.owner_role.clone(),
            comment: new.comment.clone(),
            retention_days: None,
            created_at: None,
        };
        let recorded = match replace {
            Some(old) => {
                let old = self.function_object(old).await?;
                writer.objects.replace_function(&old, &object).await?
            }
            None => writer.objects.create(&object).await?,
        };
        writer
            .grant_on_create(&recorded.id, recorded.owner_role.as_deref())
            .await;
        Ok(())
    }

    async fn drop_function(&self, function: &FunctionInfo) -> LakeSpaceResult<()> {
        let old = self.function_object(function).await?;
        let (writer, _) = self.writer(&function.name)?;
        writer.objects.drop_function(&old).await
    }

    async fn functions(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> LakeSpaceResult<Vec<FunctionInfo>> {
        let Some(writer) = self.sources.get(database).and_then(|s| s.writer.as_ref()) else {
            return Ok(vec![]);
        };
        writer
            .objects
            .functions_of(database, name.map(object_name).as_ref())
            .await?
            .into_iter()
            .map(|row| function_info(database, row))
            .collect()
    }
}
