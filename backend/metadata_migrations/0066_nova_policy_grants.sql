-- The Nova policy store's object ownership (ADR-003 D1.1): which role owns
-- each engine object. It is prepared for the Nova engine; Ranger and
-- StarRocks keep governing the product until the W5 cutover. Roles, the role
-- hierarchy and the other object privileges come in a later migration.
--
-- * An object is the engine object catalog's object ID
--   (nova_engine.engine_objects.object_id), not its name, so a later object
--   with a dropped object's name never inherits its owner, and UNDROP or
--   RENAME keeps it.
-- * The engine object catalog lives in another database, so ownership is not
--   written in the catalog's transaction. The engine records the creating
--   role in the catalog first, then grants ownership here. If that fails,
--   the object has no owner (only administrators may change it) until the
--   ownership reconciler grants it from the catalog record.
-- * grant_ownership_if_unowned grants only to an object without an owner, so
--   neither a retry nor the reconciler ever overrides a later transfer.
--   transfer_ownership (GRANT OWNERSHIP) is a compare-and-swap on the row's
--   revision. retire_ownership removes the owners of objects the catalog no
--   longer has.
-- * Every change bumps the store's revision in the same transaction, so a
--   cached decision is never older than the change.
-- * Grants, transfers and retirements are audited in the same transaction.
-- * Callers: the engine's ownership service and reconciler act as the
--   SERVICE actor 'nova-object-ownership' through the nova_meta_maintenance
--   login. transfer_ownership is granted to no login until the engine gets
--   its own login at W5.
--
-- Reversal: rollback/0066_nova_policy_grants.sql (metadata migrator --revert 66).
CREATE TABLE nova_meta.nova_policy_revision (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO nova_meta.nova_policy_revision DEFAULT VALUES;

CREATE TABLE nova_meta.nova_object_ownership (
    object_id uuid PRIMARY KEY,
    owner_role varchar(128) NOT NULL
        CHECK (owner_role=btrim(owner_role) AND owner_role<>'' AND owner_role !~ '[[:cntrl:]]'),
    source varchar(16) NOT NULL CHECK (source IN ('create','reconcile','transfer')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    granted_by varchar(128) NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE nova_meta.nova_policy_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_policy_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_object_ownership ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.nova_object_ownership FORCE ROW LEVEL SECURITY;

-- Who is acting.
CREATE FUNCTION nova_meta.policy_store_ownership_actor() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT session_user='nova_meta_maintenance'
       AND nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='SERVICE'
       AND current_setting('nova.principal',true)='nova-object-ownership'
$body$;
-- GRANT OWNERSHIP: an administrator, or the object's current owner.
CREATE FUNCTION nova_meta.policy_store_may_transfer(p_owner text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.actor_context_valid()
       AND current_setting('nova.principal_type',true)='USER'
       AND (lower(current_setting('nova.active_role',true)) IN
                ('accountadmin','securityadmin','user_admin','security_admin')
            OR current_setting('nova.active_role',true)=p_owner)
$body$;

-- The reconciler reads owners and the revision; nothing writes the tables
-- except the functions below, as the owner.
CREATE POLICY nova_object_ownership_read ON nova_meta.nova_object_ownership
    FOR SELECT TO nova_meta_maintenance USING (nova_meta.policy_store_ownership_actor());
CREATE POLICY nova_object_ownership_owner ON nova_meta.nova_object_ownership
    TO nova_meta_owner USING (true) WITH CHECK (true);
CREATE POLICY nova_policy_revision_read ON nova_meta.nova_policy_revision
    FOR SELECT TO nova_meta_maintenance USING (nova_meta.policy_store_ownership_actor());
CREATE POLICY nova_policy_revision_owner ON nova_meta.nova_policy_revision
    TO nova_meta_owner USING (true) WITH CHECK (true);
GRANT SELECT ON nova_meta.nova_object_ownership, nova_meta.nova_policy_revision
    TO nova_meta_maintenance;

CREATE FUNCTION nova_meta.policy_store_bump() RETURNS bigint
LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $body$
    UPDATE nova_meta.nova_policy_revision
       SET revision=revision+1, updated_at=clock_timestamp()
     RETURNING revision
$body$;

CREATE FUNCTION nova_meta.audit_nova_object_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE target nova_meta.nova_object_ownership%ROWTYPE; action text;
BEGIN
    IF TG_OP='INSERT' THEN
        target:=NEW; action:='OWNERSHIP_GRANTED';
    ELSIF TG_OP='UPDATE' THEN
        target:=NEW; action:='OWNERSHIP_TRANSFERRED';
    ELSE
        target:=OLD; action:='OWNERSHIP_RETIRED';
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata','engine_object',target.object_id::text,action,
        'SUCCESS','ALLOW','nova_object_ownership',
        jsonb_build_object('object_id',target.object_id,'owner_role',target.owner_role,
                           'source',target.source,
                           'previous_owner',CASE WHEN TG_OP='UPDATE' THEN OLD.owner_role END),
        target.revision);
    RETURN NULL;
END
$body$;
CREATE TRIGGER nova_object_ownership_audit AFTER INSERT OR UPDATE OR DELETE
    ON nova_meta.nova_object_ownership
    FOR EACH ROW EXECUTE FUNCTION nova_meta.audit_nova_object_ownership();

-- Grants ownership of an object that has none: 'granted', or 'already_owned'
-- (an earlier grant or a transfer won; nothing changes). p_source is
-- 'create' (the engine's CREATE path) or 'reconcile' (a repair).
CREATE FUNCTION nova_meta.grant_ownership_if_unowned(p_object uuid, p_role text, p_source text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF NOT nova_meta.policy_store_ownership_actor() THEN
        RAISE EXCEPTION 'Ownership change is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_source IS NULL OR p_source NOT IN ('create','reconcile') THEN
        RAISE EXCEPTION 'Unknown ownership source' USING ERRCODE='22023';
    END IF;
    INSERT INTO nova_meta.nova_object_ownership (object_id,owner_role,source,granted_by)
    VALUES (p_object,p_role,p_source,current_setting('nova.principal',true))
    ON CONFLICT (object_id) DO NOTHING;
    IF NOT FOUND THEN
        RETURN 'already_owned';
    END IF;
    PERFORM nova_meta.policy_store_bump();
    RETURN 'granted';
END
$body$;

-- GRANT OWNERSHIP of an owned object, against the row revision the caller
-- read: the new revision, or SQLSTATE 40001 when the row changed.
CREATE FUNCTION nova_meta.transfer_ownership(p_object uuid, p_role text, p_revision bigint)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE existing nova_meta.nova_object_ownership%ROWTYPE;
BEGIN
    SELECT * INTO existing FROM nova_meta.nova_object_ownership
     WHERE object_id=p_object FOR UPDATE;
    IF NOT FOUND OR NOT nova_meta.policy_store_may_transfer(existing.owner_role) THEN
        -- The same refusal whether or not the object exists.
        RAISE EXCEPTION 'Ownership change is not authorized' USING ERRCODE='42501';
    END IF;
    IF existing.revision<>p_revision THEN
        RAISE EXCEPTION 'Ownership changed since it was read' USING ERRCODE='40001';
    END IF;
    UPDATE nova_meta.nova_object_ownership
       SET owner_role=p_role, source='transfer', revision=revision+1,
           granted_by=current_setting('nova.principal',true), granted_at=clock_timestamp()
     WHERE object_id=p_object;
    PERFORM nova_meta.policy_store_bump();
    RETURN existing.revision+1;
END
$body$;

-- Removes the owners of objects the engine catalog no longer has; returns
-- the objects whose owner was removed.
CREATE FUNCTION nova_meta.retire_ownership(p_objects uuid[]) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE retired uuid[];
BEGIN
    IF NOT nova_meta.policy_store_ownership_actor() THEN
        RAISE EXCEPTION 'Ownership change is not authorized' USING ERRCODE='42501';
    END IF;
    WITH gone AS (
        DELETE FROM nova_meta.nova_object_ownership
         WHERE object_id=ANY(coalesce(p_objects,'{}'::uuid[]))
        RETURNING object_id)
    SELECT coalesce(array_agg(object_id ORDER BY object_id),'{}'::uuid[]) INTO retired FROM gone;
    IF cardinality(retired)>0 THEN
        PERFORM nova_meta.policy_store_bump();
    END IF;
    RETURN retired;
END
$body$;

REVOKE ALL ON FUNCTION nova_meta.policy_store_ownership_actor(),
    nova_meta.policy_store_may_transfer(text), nova_meta.policy_store_bump(),
    nova_meta.audit_nova_object_ownership(),
    nova_meta.grant_ownership_if_unowned(uuid,text,text),
    nova_meta.transfer_ownership(uuid,text,bigint),
    nova_meta.retire_ownership(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.policy_store_ownership_actor(),
    nova_meta.grant_ownership_if_unowned(uuid,text,text),
    nova_meta.retire_ownership(uuid[]) TO nova_meta_maintenance;
