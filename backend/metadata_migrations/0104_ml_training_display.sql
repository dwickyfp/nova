ALTER TABLE nova_meta.config_ml_jobs ADD COLUMN progress_reservation uuid;
CREATE UNIQUE INDEX ml_job_progress_reservation ON nova_meta.config_ml_jobs (progress_reservation)
    WHERE progress_reservation IS NOT NULL;
GRANT SELECT (progress_reservation) ON nova_meta.config_ml_jobs TO nova_meta_web;
GRANT UPDATE (progress_reservation) ON nova_meta.config_ml_jobs TO nova_meta_ml;

ALTER TABLE nova_meta.ml_models ADD COLUMN description varchar(512);
GRANT UPDATE (description) ON nova_meta.ml_models TO nova_meta_web;
