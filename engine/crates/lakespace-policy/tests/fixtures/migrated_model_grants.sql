-- LakeSpace grants and policies migrated from Ranger (ADR-003 D1.6).
-- Statements: 11. Reported, not migrated: 0 objects. See the report before applying.

-- Roles
CREATE ROLE IF NOT EXISTS analyst;
CREATE ROLE IF NOT EXISTS engineer;

-- Role membership
GRANT ROLE analyst TO USER alice;
GRANT ROLE engineer TO USER eve;

-- Database and schema usage
GRANT USAGE ON DATABASE sales TO ROLE analyst;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE analyst;
GRANT USAGE ON DATABASE sales TO ROLE engineer;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE engineer;

-- Object grants
GRANT CREATE TABLE, CREATE MODEL ON SCHEMA sales.PUBLIC TO ROLE engineer;
GRANT SELECT ON TABLE sales.PUBLIC.orders TO ROLE analyst;
GRANT SELECT ON TABLE sales.PUBLIC.orders TO ROLE engineer;
