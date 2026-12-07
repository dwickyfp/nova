-- A fresh install publishes its first metadata epoch without an import
-- (owner decision 2026-12-07: LakeSpace starts fresh, no metadata moves from
-- StarRocks). The cutover journal gains the operation `initialize_epoch`,
-- which `python -m app.core.metadata_cutover initialize-epoch` records as
-- the migrator. It commits only on a store that has never been frozen,
-- published or imported into (the command checks this under the deployment
-- lock), and it sets the deployment's configured epoch and opens writes in
-- one step: there is nothing to verify before the application starts.
--
-- Reversal: rollback/0119_fresh_install_epoch.sql (metadata migrator --revert 119).
ALTER TABLE nova_meta.cutover_operations
    DROP CONSTRAINT cutover_operations_operation_check;
ALTER TABLE nova_meta.cutover_operations
    ADD CONSTRAINT cutover_operations_operation_check
    CHECK (operation IN ('freeze', 'publish_epoch', 'unfreeze', 'initialize_epoch'));
ALTER TABLE nova_meta.cutover_operations
    ADD CONSTRAINT cutover_operations_initialize_epoch
    CHECK (operation <> 'initialize_epoch' OR outcome = 'refused' OR (
        epoch_before IS NULL AND epoch_after IS NOT NULL AND NOT maintenance_after
        AND freeze_operation_id IS NULL AND manifest_sha256 IS NULL
    ));
