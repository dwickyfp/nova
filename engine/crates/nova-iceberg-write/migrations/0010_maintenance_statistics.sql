-- Statistics refreshes (M4-008) are audited with the other maintenance runs.
ALTER TABLE nova_engine.maintenance_runs DROP CONSTRAINT maintenance_runs_kind_check;
ALTER TABLE nova_engine.maintenance_runs ADD CONSTRAINT maintenance_runs_kind_check
    CHECK (kind IN ('EXPIRE_SNAPSHOTS', 'REMOVE_ORPHANS', 'REWRITE_DATA_FILES',
                    'REWRITE_MANIFESTS', 'REWRITE_DELETE_FILES', 'ROW_TTL',
                    'REFRESH_STATISTICS'));
