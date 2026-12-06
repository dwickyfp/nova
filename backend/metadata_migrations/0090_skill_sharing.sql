-- A skill can be shared with roles (LakeSpace frames 12 and 12b, "Share with").
--
-- A skill is instructions plus its reference files (0085). Sharing it never
-- adds access: whoever uses a shared skill, a person or an agent run, reads
-- data and calls tools under the active role of the person asking, exactly as
-- without the skill. Sharing only lets that role read the skill.
--
-- config_skill_roles lists the roles a skill is shared with. A person whose
-- ACTIVE role is listed reads the skill, its body parts and its reference
-- files, and can attach it to an agent; assigned-but-inactive roles never
-- widen what they read. Only the skill's owner, or a security admin, adds or
-- removes a role; the row guard checks that the skill exists for the named
-- owner and stamps who shared it and when. The web process records each
-- change in the audit log. The statement guard from 0021 (the 0089 version)
-- refuses writes outside an active epoch, as for every other skill row.
CREATE TABLE nova_meta.config_skill_roles (
    skill_id varchar(64) NOT NULL CHECK (octet_length(skill_id)<=64),
    owner_name varchar(128) NOT NULL CHECK (octet_length(owner_name)<=128),
    role_name varchar(128) NOT NULL CHECK (role_name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
    granted_by varchar(128) CHECK (octet_length(granted_by)<=128),
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provenance varchar(16) NOT NULL DEFAULT 'imported' CHECK (provenance IN ('runtime','imported')),
    PRIMARY KEY (skill_id,role_name)
);
CREATE INDEX config_skill_roles_role ON nova_meta.config_skill_roles (role_name,skill_id);

ALTER TABLE nova_meta.config_skill_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_skill_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY config_skill_roles_owner ON nova_meta.config_skill_roles FOR ALL TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));
CREATE POLICY config_skill_roles_read ON nova_meta.config_skill_roles FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(owner_name)
        OR (nova_meta.agent_actor_bound() AND role_name=current_setting('nova.active_role',true))
        OR nova_meta.apb_security_admin());
CREATE POLICY config_skill_roles_insert ON nova_meta.config_skill_roles FOR INSERT
    TO nova_meta_web
    WITH CHECK (nova_meta.agent_is_principal(owner_name) OR nova_meta.apb_security_admin());
CREATE POLICY config_skill_roles_delete ON nova_meta.config_skill_roles FOR DELETE
    TO nova_meta_web
    USING (nova_meta.agent_is_principal(owner_name) OR nova_meta.apb_security_admin());

GRANT SELECT ON nova_meta.config_skill_roles TO nova_meta_web,nova_meta_agent,nova_meta_automation;
GRANT INSERT (skill_id,owner_name,role_name) ON nova_meta.config_skill_roles TO nova_meta_web;
GRANT DELETE ON nova_meta.config_skill_roles TO nova_meta_web;

-- The row guard looks the skill up past the owner-only skill policy through
-- this policy, only while the guard itself has named the skill.
CREATE POLICY config_agent_skills_share_check ON nova_meta.config_agent_skills FOR SELECT
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.skill_share',true)=skill_id);

CREATE FUNCTION nova_meta.skill_role_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE found boolean;
BEGIN
    IF session_user='nova_meta_migrator' THEN
        NEW.provenance:='imported';
        RETURN NEW;
    END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Skill sharing unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.skill_share',NEW.skill_id,true);
    SELECT EXISTS (SELECT 1 FROM nova_meta.config_agent_skills s
        WHERE s.skill_id=NEW.skill_id AND s.owner_name=NEW.owner_name) INTO found;
    PERFORM set_config('nova.skill_share','',true);
    IF NOT found THEN
        RAISE EXCEPTION 'Only the skill owner or a security admin shares it' USING ERRCODE='42501';
    END IF;
    NEW.granted_by:=current_setting('nova.principal',true);
    NEW.granted_at:=clock_timestamp();
    NEW.provenance:='runtime';
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.skill_role_guard() FROM PUBLIC;

CREATE TRIGGER config_skill_roles_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.config_skill_roles
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.agent_write_guard();
CREATE TRIGGER config_skill_roles_row_guard
    BEFORE INSERT ON nova_meta.config_skill_roles
    FOR EACH ROW EXECUTE FUNCTION nova_meta.skill_role_guard();

-- A role a skill is shared with reads the skill row. The policy keeps its 0021
-- clauses and adds the active-role share. The body parts (0021) and reference
-- files (0085) are read wherever the caller reads the skill row, so they follow
-- the share without a change of their own.
DROP POLICY config_agent_skills_read ON nova_meta.config_agent_skills;
CREATE POLICY config_agent_skills_read ON nova_meta.config_agent_skills FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(owner_name) OR (nova_meta.agent_actor_bound() AND (EXISTS (
        SELECT 1 FROM nova_meta.config_agents a WHERE a.owner_name=config_agent_skills.owner_name
            AND (coalesce(a.default_skills,'[]'::jsonb) ? config_agent_skills.name
                OR coalesce(a.discoverable_skills,'[]'::jsonb) ? config_agent_skills.name))
        OR EXISTS (SELECT 1 FROM nova_meta.config_skill_roles r
            WHERE r.skill_id=config_agent_skills.skill_id
                AND r.owner_name=config_agent_skills.owner_name
                AND r.role_name=current_setting('nova.active_role',true)))));

