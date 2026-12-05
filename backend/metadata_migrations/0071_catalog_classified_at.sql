-- When a column's classification last changed (LakeSpace frame 04, Insights,
-- "Last classified"): the table's figure is the latest time over its columns.
--
-- catalog_annotations gains classified_at, set only by this trigger, never by
-- a caller: an insert with a classification takes the row's updated_at (an
-- import keeps the source time) or the clock, and an update that changes the
-- classification (including clearing it) takes the clock. A caller cannot
-- write the column, because the 0019 column grants do not name it; the table
-- SELECT grants already cover it. Existing rows keep NULL, read as "not known".
ALTER TABLE nova_meta.catalog_annotations ADD COLUMN classified_at timestamptz;

CREATE FUNCTION nova_meta.catalog_annotations_classified_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $body$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.classified_at := CASE WHEN NEW.classification IS NULL THEN NULL
                                  ELSE coalesce(NEW.updated_at, clock_timestamp()) END;
    ELSIF NEW.classification IS DISTINCT FROM OLD.classification THEN
        NEW.classified_at := clock_timestamp();
    ELSE
        NEW.classified_at := OLD.classified_at;
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.catalog_annotations_classified_at() FROM PUBLIC;

CREATE TRIGGER catalog_annotations_classified_at
    BEFORE INSERT OR UPDATE ON nova_meta.catalog_annotations
    FOR EACH ROW EXECUTE FUNCTION nova_meta.catalog_annotations_classified_at();
