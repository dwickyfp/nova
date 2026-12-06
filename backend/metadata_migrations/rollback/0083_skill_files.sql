-- Reverses 0083_skill_files.sql. Run only by the metadata migrator
-- (--revert 83), in maintenance, as the schema owner. Stored reference files
-- are dropped with the table; each skill's SKILL.md is unchanged.
DROP TABLE nova_meta.config_skill_files;
DROP FUNCTION nova_meta.skill_file_guard();
