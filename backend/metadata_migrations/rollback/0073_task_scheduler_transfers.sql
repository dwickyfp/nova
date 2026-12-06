-- Reverses 0073_task_scheduler_transfers.sql. Run only by the metadata
-- migrator (--revert 73), in maintenance, as the schema owner. It refuses
-- while a transfer exists: without the row the app scheduler would run a
-- task the gateway owns, or replay occurrences the gateway already ran.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_meta.config_task_transfers) THEN
        RAISE EXCEPTION 'task transfers exist; roll them back on the gateway first'
            USING ERRCODE='55000';
    END IF;
END $$;
DROP POLICY scheduled_occurrences_transfer_read ON nova_meta.scheduled_occurrences;
DROP TABLE nova_meta.config_task_transfers;
DROP FUNCTION nova_meta.task_transfer_guard();
