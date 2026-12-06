-- Frame 15d (Semantic View · Versions): who saved each version, the note they
-- gave, and which earlier version a restore copied.
--
-- created_by is set by the database from the bound principal, never from the
-- request; imported and earlier versions keep NULL (shown as "—"). change_note
-- is the saver's own short line. restored_from names the earlier version whose
-- definition a restore copied, and must match that definition exactly.
-- All three are immutable once the version exists.

ALTER TABLE nova_meta.config_semantic_view_versions
    ADD COLUMN created_by varchar(128) CHECK (octet_length(created_by)<=128),
    ADD COLUMN change_note varchar(200)
        CHECK (change_note IS NULL OR (btrim(change_note)<>'' AND octet_length(change_note)<=800)),
    ADD COLUMN restored_from integer CHECK (restored_from>0);

GRANT INSERT (change_note,restored_from)
    ON nova_meta.config_semantic_view_versions TO nova_meta_web,nova_meta_agent;

CREATE FUNCTION nova_meta.semantic_version_author() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF ROW(NEW.created_by,NEW.change_note,NEW.restored_from)
           IS DISTINCT FROM ROW(OLD.created_by,OLD.change_note,OLD.restored_from) THEN
            RAISE EXCEPTION 'Semantic View versions are immutable' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF session_user IN ('nova_meta_web','nova_meta_agent') THEN
        NEW.created_by:=nullif(current_setting('nova.principal',true),'');
        IF NEW.created_by IS NULL THEN
            RAISE EXCEPTION 'Semantic View version author is required' USING ERRCODE='42501';
        END IF;
    END IF;
    IF NEW.restored_from IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM nova_meta.config_semantic_view_versions v
        WHERE v.view_id=NEW.view_id AND v.version=NEW.restored_from
          AND v.version<NEW.version AND v.definition=NEW.definition) THEN
        RAISE EXCEPTION 'A restore copies an earlier version unchanged' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.semantic_version_author() FROM PUBLIC;

-- Fires before config_semantic_view_versions_row_guard (triggers run by name).
CREATE TRIGGER config_semantic_view_versions_author BEFORE INSERT OR UPDATE
    ON nova_meta.config_semantic_view_versions FOR EACH ROW
    EXECUTE FUNCTION nova_meta.semantic_version_author();
