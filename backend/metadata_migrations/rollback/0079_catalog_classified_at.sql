-- Reverses 0079_catalog_classified_at.sql. Run only by the metadata migrator
-- (--revert 79), in maintenance, as the schema owner. The trigger, its function
-- and the column go; classifications themselves are untouched, only the time
-- they last changed is lost.
DROP TRIGGER catalog_annotations_classified_at ON nova_meta.catalog_annotations;
DROP FUNCTION nova_meta.catalog_annotations_classified_at();
ALTER TABLE nova_meta.catalog_annotations DROP COLUMN classified_at;
