-- Reverses 0077_skill_sharing.sql. Run only by the metadata migrator
-- (--revert 77), in maintenance, as the schema owner. Shared skills become
-- private to their owners again; the skills themselves are kept.
DROP POLICY config_agent_skills_read ON nova_meta.config_agent_skills;
CREATE POLICY config_agent_skills_read ON nova_meta.config_agent_skills FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(owner_name) OR (nova_meta.agent_actor_bound() AND EXISTS (
        SELECT 1 FROM nova_meta.config_agents a WHERE a.owner_name=config_agent_skills.owner_name
            AND (coalesce(a.default_skills,'[]'::jsonb) ? config_agent_skills.name
                OR coalesce(a.discoverable_skills,'[]'::jsonb) ? config_agent_skills.name))));
DROP POLICY config_agent_skills_share_check ON nova_meta.config_agent_skills;
DROP TABLE nova_meta.config_skill_roles;
DROP FUNCTION nova_meta.skill_role_guard();
