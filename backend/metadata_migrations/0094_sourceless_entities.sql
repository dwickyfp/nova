-- Frame 18a (Entities · New entity): an entity is a name, a description, its
-- key columns with a type each, and an owner role. It needs no source table:
-- feature views bind sources later.
--
-- relation_name becomes optional. A sourceless entity has empty catalog,
-- database and schema names, so its name is unique among sourceless entities.
-- key_types holds one type per key column; owner_role is the role that
-- manages the entity. Both are set once, on insert, and never change.
--
-- Who may see a sourceless entity is decided by the service: its owner role
-- (or a role that inherits it, as the engine reports for the caller), an
-- admin, or, once a feature view binds a source, the caller's read access to
-- that source. An entity with a source keeps today's source check.

ALTER TABLE nova_meta.config_entities
    ALTER COLUMN relation_name DROP NOT NULL,
    ADD COLUMN key_types jsonb,
    ADD COLUMN owner_role varchar(128) CHECK (octet_length(owner_role)<=128);

GRANT INSERT (key_types,owner_role) ON nova_meta.config_entities TO nova_meta_web;

CREATE FUNCTION nova_meta.entity_source_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
        IF ROW(NEW.key_types,NEW.owner_role) IS DISTINCT FROM ROW(OLD.key_types,OLD.owner_role) THEN
            RAISE EXCEPTION 'Invalid entity change' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.relation_name IS NULL
       AND (NEW.catalog_name<>'' OR NEW.database_name<>'' OR NEW.schema_name<>'') THEN
        RAISE EXCEPTION 'A sourceless entity has no catalog, database or schema' USING ERRCODE='23514';
    END IF;
    IF NEW.relation_name IS NULL AND (NEW.owner_role IS NULL OR btrim(NEW.owner_role)='') THEN
        RAISE EXCEPTION 'A sourceless entity needs an owner role' USING ERRCODE='23514';
    END IF;
    IF NEW.key_types IS NOT NULL AND (jsonb_typeof(NEW.key_types)<>'array'
       OR jsonb_typeof(NEW.key_columns)<>'array'
       OR jsonb_array_length(NEW.key_types)<>jsonb_array_length(NEW.key_columns)
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.key_types) t
                  WHERE jsonb_typeof(t)<>'string'
                     OR t#>>'{}' NOT IN ('VARCHAR','BIGINT','INT','DATE','DATETIME'))) THEN
        RAISE EXCEPTION 'Each key column needs one known type' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.entity_source_guard() FROM PUBLIC;
CREATE TRIGGER config_entities_source_guard BEFORE INSERT OR UPDATE ON nova_meta.config_entities
    FOR EACH ROW EXECUTE FUNCTION nova_meta.entity_source_guard();
