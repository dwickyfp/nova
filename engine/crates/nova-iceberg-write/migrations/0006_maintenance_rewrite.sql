-- Compaction runs (M4-004) are audited with the other maintenance runs.
ALTER TABLE nova_engine.maintenance_runs DROP CONSTRAINT maintenance_runs_kind_check;
ALTER TABLE nova_engine.maintenance_runs ADD CONSTRAINT maintenance_runs_kind_check
    CHECK (kind IN ('EXPIRE_SNAPSHOTS', 'REMOVE_ORPHANS', 'REWRITE_DATA_FILES'));
