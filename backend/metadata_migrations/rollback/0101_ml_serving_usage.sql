-- Reverses 0101_ml_serving_usage.sql. Run only by the metadata migrator
-- (--revert 101), in maintenance, as the schema owner. Prediction usage and
-- training progress are dropped; models, versions and jobs stay.
REVOKE UPDATE (progress) ON nova_meta.config_ml_jobs FROM nova_meta_ml;
REVOKE SELECT (progress) ON nova_meta.config_ml_jobs FROM nova_meta_web,nova_meta_query;
ALTER TABLE nova_meta.config_ml_jobs DROP COLUMN progress;
DROP TABLE nova_meta.ml_prediction_usage;
DROP FUNCTION nova_meta.ml_usage_guard();
DROP FUNCTION nova_meta.ml_usage_write_guard();
