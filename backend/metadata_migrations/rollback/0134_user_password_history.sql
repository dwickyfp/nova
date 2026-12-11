-- Reverses 0134_user_password_history.sql. Run only by the metadata migrator
-- (--revert 134), in maintenance, as the schema owner. The stored verifiers
-- are dropped with the table; a password then may repeat an earlier one until
-- 0134 is applied again, which carries in each user's current verifier only.
DROP TRIGGER lakespace_user_password_history ON lakespace_meta.lakespace_users;
DROP FUNCTION lakespace_meta.user_password_history(text);
DROP FUNCTION lakespace_meta.lakespace_user_password_recorded();
DROP TABLE lakespace_meta.lakespace_user_password_history;
