# Stages, storage, loading, export, and migration

Keywords: stage, storage connection, files, upload, download, load, loading, load data into a table from storage, import, export, pipe, migration, backup, restore, sharing, data sharing.

A Stage is LakeSpace's named, schema-bound file location. Users browse, upload, download, and remove files through Database Explorer, then refer to files in SQL as `@stage_name.path.file.csv`. LakeSpace rewrites stage references to StarRocks FILES() with credentials injected server-side. The user-facing abstraction is the stage name; do not expose provider URLs or credentials. Storage Connections are administrator-defined in `lakespace.yaml` and viewed read-only in Admin Settings; they supply the underlying storage configuration for stages.

Data Loading moves files or streams into StarRocks tables. LakeSpace supports stage-backed FILES() reads and loading workflows, plus Stream Load and Broker Load where configured; Routine Load is retired. Data Export writes query results to a stage using LakeSpace's stage syntax. A Pipe is a managed loading workflow; Tasks schedule or orchestrate SQL work. These are distinct: stages locate files, loading imports data, export writes data, and Tasks/Pipes automate execution.

Migration (Operations → Migration) assesses and plans moving objects/data between compatible clusters. The current implementation describes assessment, dry-run, planning, and gated execution; do not promise lossless migration of every StarRocks object. Backup and Recovery use repository snapshots and restore; a dropped table or database can be recovered by its exact name, but LakeSpace cannot list dropped objects because the engine shows that list only to its own administrator account. Data Sharing can use views, shared stages, or external catalogs depending on the source and privileges. A storage volume is a StarRocks object used for table storage configuration; it is not the same as a LakeSpace Stage.

