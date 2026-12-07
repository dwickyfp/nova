-- Reverses 0119_fresh_install_epoch.sql. Run only by the metadata migrator
-- (--revert 119), in maintenance, as the schema owner. The journal is
-- append-only, so a store with a recorded `initialize_epoch` row cannot be
-- reverted: the restored check refuses it and the reversal fails unchanged.
ALTER TABLE nova_meta.cutover_operations
    DROP CONSTRAINT cutover_operations_initialize_epoch;
ALTER TABLE nova_meta.cutover_operations
    DROP CONSTRAINT cutover_operations_operation_check;
ALTER TABLE nova_meta.cutover_operations
    ADD CONSTRAINT cutover_operations_operation_check
    CHECK (operation IN ('freeze', 'publish_epoch', 'unfreeze'));
