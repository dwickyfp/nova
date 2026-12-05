//! Stage definitions through the session (grammar/pipelines.md §1): each
//! catalog database keeps its stages in its engine object catalog. An
//! internal stage's files live under `<lake_root>/_stages/<object id>/`,
//! derived from the stage's ID, read and written through the database's
//! storage profile once a stage's credentials are vended for its prefix.
use super::*;
use lakespace_sql::plan::stages::{NewStage, StageCatalog, StageChange, StageInfo, StageLocation};

/// The folder below a database's storage root that holds internal stages.
const STAGES_FOLDER: &str = "_stages";

/// Where the internal stage `id` of a database rooted at `lake_root` keeps
/// its files.
pub(crate) fn internal_prefix(lake_root: &str, id: &str) -> String {
    format!("{}/{STAGES_FOLDER}/{id}/", lake_root.trim_end_matches('/'))
}

fn stage_info(
    database: &str,
    lake_root: &str,
    row: lakespace_objects::stages::StageRow,
) -> StageInfo {
    let o = row.object;
    let location = match row.connection {
        Some(connection) => StageLocation::External {
            connection,
            path: row.path.clone().unwrap_or_default(),
        },
        None => StageLocation::Internal {
            prefix: internal_prefix(lake_root, &o.id),
            profile: profile_name(database),
        },
    };
    StageInfo {
        name: TableReference::full(database, o.name.schema.as_str(), o.name.name.as_str()),
        id: o.id,
        revision: o.revision,
        location,
        path: row.path,
        format: row.format,
        owner_role: o.owner_role,
        comment: o.comment,
        created_at: Some(o.created_at),
    }
}

impl IcebergDdl {
    /// The live stage object `stage` was read as, if it still is.
    async fn stage_object(&self, stage: &StageInfo) -> LakeSpaceResult<lakespace_objects::Object> {
        let (writer, _) = self.writer(&stage.name)?;
        writer
            .objects
            .get(&object_name(&stage.name))
            .await?
            .filter(|o| o.kind == Kind::Stage && o.id == stage.id && o.revision == stage.revision)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    format!("stage {} was changed concurrently", stage.name),
                )
                .with_hint("run the statement again")
            })
    }
}

#[async_trait]
impl StageCatalog for IcebergDdl {
    async fn create_stage(
        &self,
        name: &TableReference,
        new: &NewStage,
        replace: Option<&StageInfo>,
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
            .map_err(|_| unavailable("check the stage name"))?
        {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{name} already exists"),
            ));
        }
        let object = NewObject {
            name: object_name(name),
            kind: NewKind::Stage(Box::new(new.clone())),
            owner_role: new.owner_role.clone(),
            comment: new.comment.clone(),
            retention_days: None,
            created_at: None,
        };
        let recorded = match replace {
            Some(old) => {
                let old = self.stage_object(old).await?;
                writer.objects.replace_stage(&old, &object).await?
            }
            None => writer.objects.create(&object).await?,
        };
        writer
            .grant_on_create(&recorded.id, recorded.owner_role.as_deref())
            .await;
        Ok(())
    }

    async fn alter_stage(&self, stage: &StageInfo, change: &StageChange) -> LakeSpaceResult<()> {
        let old = self.stage_object(stage).await?;
        let (writer, _) = self.writer(&stage.name)?;
        writer.objects.alter_stage(&old, change).await
    }

    async fn drop_stage(&self, stage: &StageInfo) -> LakeSpaceResult<()> {
        let old = self.stage_object(stage).await?;
        let (writer, _) = self.writer(&stage.name)?;
        writer.objects.drop_stage(&old).await
    }

    async fn stages(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> LakeSpaceResult<Vec<StageInfo>> {
        let Some(writer) = self.sources.get(database).and_then(|s| s.writer.as_ref()) else {
            return Ok(vec![]);
        };
        Ok(writer
            .objects
            .stages_of(database, name.map(object_name).as_ref())
            .await?
            .into_iter()
            .map(|row| stage_info(database, &writer.lake_root, row))
            .collect())
    }
}
