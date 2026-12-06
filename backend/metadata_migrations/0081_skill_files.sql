-- Reference files kept beside a personal skill's SKILL.md (LakeSpace frame C2,
-- "A Markdown file, plus any files it refers to, up to 5 MB").
--
-- A reference file is UTF-8 text the skill names, such as a small CSV lookup
-- table. It belongs to the skill's owner and is read exactly where the skill
-- body is read: by its owner, and by an actor-bound agent run of that owner.
-- The service replaces a skill's whole file set in the same transaction as the
-- skill row, so a reader never sees half of a save. Only the web workload
-- writes; agent and automation workloads read. The row guard stamps provenance
-- and the creation time, checks that the skill exists for the same owner and
-- bounds the name, type and size. The statement guard from 0021 refuses writes
-- outside an active epoch, as for the skill body parts.
CREATE TABLE nova_meta.config_skill_files (
    skill_id varchar(64) NOT NULL CHECK (octet_length(skill_id)<=64),
    owner_name varchar(128) NOT NULL CHECK (octet_length(owner_name)<=128),
    name varchar(128) NOT NULL CHECK (octet_length(name)<=128),
    media_type varchar(64) NOT NULL CHECK (octet_length(media_type)<=64),
    content text NOT NULL CHECK (octet_length(content)<=5242880),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provenance varchar(16) NOT NULL DEFAULT 'imported' CHECK (provenance IN ('runtime','imported')),
    PRIMARY KEY (skill_id,name)
);

ALTER TABLE nova_meta.config_skill_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_skill_files FORCE ROW LEVEL SECURITY;
CREATE POLICY config_skill_files_owner ON nova_meta.config_skill_files FOR ALL TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));
CREATE POLICY config_skill_files_read ON nova_meta.config_skill_files FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(owner_name) OR (nova_meta.agent_actor_bound() AND EXISTS (
        SELECT 1 FROM nova_meta.config_agent_skills s WHERE s.skill_id=config_skill_files.skill_id
            AND s.owner_name=config_skill_files.owner_name)));
CREATE POLICY config_skill_files_insert ON nova_meta.config_skill_files FOR INSERT
    TO nova_meta_web WITH CHECK (nova_meta.agent_is_principal(owner_name));
CREATE POLICY config_skill_files_delete ON nova_meta.config_skill_files FOR DELETE
    TO nova_meta_web USING (nova_meta.agent_is_principal(owner_name));

GRANT SELECT ON nova_meta.config_skill_files TO nova_meta_web,nova_meta_agent,nova_meta_automation;
GRANT INSERT (skill_id,owner_name,name,media_type,content) ON nova_meta.config_skill_files
    TO nova_meta_web;
GRANT DELETE ON nova_meta.config_skill_files TO nova_meta_web;

CREATE FUNCTION nova_meta.skill_file_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        NEW.provenance:='imported';
        RETURN NEW;
    END IF;
    IF NEW.name !~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,126}$' OR NEW.name ~ '\.\.'
       OR lower(NEW.name)='skill.md'
       OR NEW.media_type NOT IN ('text/csv','text/markdown','text/plain','application/json',
                                 'application/yaml','text/tab-separated-values') THEN
        RAISE EXCEPTION 'Invalid skill file' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM nova_meta.config_agent_skills s
            WHERE s.skill_id=NEW.skill_id AND s.owner_name=NEW.owner_name) THEN
        RAISE EXCEPTION 'Only the skill owner adds its files' USING ERRCODE='42501';
    END IF;
    NEW.provenance:='runtime';
    NEW.created_at:=clock_timestamp();
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.skill_file_guard() FROM PUBLIC;

CREATE TRIGGER config_skill_files_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.config_skill_files
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.agent_write_guard();
CREATE TRIGGER config_skill_files_row_guard
    BEFORE INSERT ON nova_meta.config_skill_files
    FOR EACH ROW EXECUTE FUNCTION nova_meta.skill_file_guard();
