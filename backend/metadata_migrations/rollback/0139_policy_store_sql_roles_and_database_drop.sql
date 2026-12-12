-- Reverses 0139_policy_store_sql_roles_and_database_drop.sql. Run only by the
-- metadata migrator (--revert 139), in maintenance, as the schema owner.
-- Roles created or dropped and grants removed through the functions stay as
-- they are: they are ordinary store changes. After the reversal the gateway
-- refuses CREATE ROLE, DROP ROLE and DROP DATABASE of an internal database
-- again.
DROP FUNCTION lakespace_meta.change_role_definition(boolean,text,text);
DROP FUNCTION lakespace_meta.drop_database_grants(text);

