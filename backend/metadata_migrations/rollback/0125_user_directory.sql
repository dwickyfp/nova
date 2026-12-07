-- Reverses 0125_user_directory.sql. Run only by the metadata migrator
-- (--revert 125), in maintenance, as the schema owner.
DROP FUNCTION nova_meta.directory_user_roles(text);
DROP FUNCTION nova_meta.directory_roles();
DROP FUNCTION nova_meta.directory_users();
