-- An administrator sends an Autopilot suggestion to the person it runs as
-- (Queries > Autopilot, "Send to <owner>", frame 51c). The send is a
-- governed record; the recipient's bell derives its item from it, under row
-- security, like every other notification source.
--
-- * query_autopilot_handoffs holds one row per sent suggestion: the operation
--   id (an idempotency key bound to the sender's login), the suggestion and the
--   version that was sent, the recipient, the suggestion's kind and tables,
--   and the sender's stamp (principal, active role, security-context version).
--   A suggestion is sent once (unique opportunity_id); a retried operation
--   returns the recorded send.
-- * The insert names only the operation id, the suggestion and its version.
--   A trigger reads the suggestion as the caller and fills the rest: the
--   recipient is the principal the suggestion runs as (payload scope), never a
--   value the client chose; the stamp is the bound actor's. The suggestion
--   must be open (not dismissed or applied), at the version sent, and run as
--   someone other than the sender.
-- * Row security (forced): the web login inserts only as an active
--   ACCOUNTADMIN user, as the stamped sender. A row is read by its recipient
--   (any active role: the send is to the person) and by an active
--   ACCOUNTADMIN; nobody else sees it. No login updates or deletes a send.
-- * A send is audited in its own transaction (SEND_TO_OWNER, with the
--   suggestion id, recipient and version; no query text). Refusals are
--   audited by the service. Writes need an active epoch.
--
-- Reversal: rollback/0138_autopilot_suggestion_handoffs.sql (metadata migrator --revert 138).

CREATE TABLE lakespace_meta.query_autopilot_handoffs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id varchar(64) NOT NULL UNIQUE CHECK (octet_length(operation_id) BETWEEN 8 AND 64),
    opportunity_id varchar(128) NOT NULL UNIQUE
        REFERENCES lakespace_meta.query_autopilot_opportunities (id),
    candidate_version bigint NOT NULL CHECK (candidate_version > 0),
    recipient varchar(128) NOT NULL CHECK (octet_length(recipient) BETWEEN 1 AND 128),
    kind varchar(32) NOT NULL CHECK (octet_length(kind) BETWEEN 1 AND 32),
    targets text[] NOT NULL DEFAULT '{}' CHECK (cardinality(targets) <= 32),
    sender varchar(128) NOT NULL CHECK (octet_length(sender) BETWEEN 1 AND 128),
    sender_role varchar(128) NOT NULL CHECK (octet_length(sender_role) BETWEEN 1 AND 128),
    sender_context_version bigint NOT NULL CHECK (sender_context_version > 0),
    sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (recipient <> sender)
);
CREATE INDEX query_autopilot_handoffs_recipient
    ON lakespace_meta.query_autopilot_handoffs (recipient, sent_at DESC);

-- An active ACCOUNTADMIN user, bound as autopilot actors are (0023).
CREATE FUNCTION lakespace_meta.autopilot_handoff_sender() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT lakespace_meta.autopilot_actor_bound()
        AND current_setting('lakespace.principal_type',true)='USER'
        AND lower(current_setting('lakespace.active_role',true))='accountadmin'
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.autopilot_handoff_sender() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.autopilot_handoff_sender() TO lakespace_meta_web;

CREATE FUNCTION lakespace_meta.autopilot_handoff_validate() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE v_version bigint; v_state text; v_payload jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock_shared(5642823696587772993);
    IF coalesce((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton),true) THEN
        RAISE EXCEPTION 'Metadata writes require an active epoch' USING ERRCODE='25006';
    END IF;
    IF TG_OP<>'INSERT' THEN
        RAISE EXCEPTION 'A sent suggestion is immutable' USING ERRCODE='23514';
    END IF;
    -- Read as the caller: a suggestion row security hides is not found.
    SELECT version, state, payload INTO v_version, v_state, v_payload
      FROM lakespace_meta.query_autopilot_opportunities WHERE id=NEW.opportunity_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Suggestion not found' USING ERRCODE='23503';
    END IF;
    IF v_version<>NEW.candidate_version THEN
        RAISE EXCEPTION 'The suggestion changed' USING ERRCODE='40001';
    END IF;
    IF v_state NOT IN ('PROPOSED','VALIDATING','INCONCLUSIVE','BLOCKED','READY_AUTO',
                       'READY_APPROVAL','APPROVED') THEN
        RAISE EXCEPTION 'Only an open suggestion can be sent' USING ERRCODE='23514';
    END IF;
    IF jsonb_typeof(v_payload->'targets') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'The suggestion names no tables' USING ERRCODE='23514';
    END IF;
    NEW.recipient:=v_payload->'scope'->>'principal';
    NEW.kind:=v_payload->>'kind';
    NEW.targets:=ARRAY(SELECT jsonb_array_elements_text(v_payload->'targets'));
    NEW.sender:=current_setting('lakespace.principal',true);
    NEW.sender_role:=current_setting('lakespace.active_role',true);
    NEW.sender_context_version:=current_setting('lakespace.security_context_version',true)::bigint;
    NEW.sent_at:=clock_timestamp();
    IF NEW.recipient IS NULL OR NEW.recipient=NEW.sender THEN
        RAISE EXCEPTION 'A suggestion is sent to the person it runs as' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.autopilot_handoff_validate() FROM PUBLIC;
CREATE TRIGGER query_autopilot_handoffs_validate
    BEFORE INSERT OR UPDATE ON lakespace_meta.query_autopilot_handoffs
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.autopilot_handoff_validate();

ALTER TABLE lakespace_meta.query_autopilot_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE lakespace_meta.query_autopilot_handoffs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON lakespace_meta.query_autopilot_handoffs FROM PUBLIC;
CREATE POLICY query_autopilot_handoffs_send ON lakespace_meta.query_autopilot_handoffs
    FOR INSERT TO lakespace_meta_web
    WITH CHECK (lakespace_meta.autopilot_handoff_sender()
                AND sender=current_setting('lakespace.principal',true));
CREATE POLICY query_autopilot_handoffs_read ON lakespace_meta.query_autopilot_handoffs
    FOR SELECT TO lakespace_meta_web
    USING (lakespace_meta.autopilot_actor_bound()
           AND ((current_setting('lakespace.principal_type',true)='USER'
                 AND recipient=current_setting('lakespace.principal',true))
                OR lakespace_meta.autopilot_handoff_sender()));
GRANT SELECT, INSERT (operation_id, opportunity_id, candidate_version)
    ON lakespace_meta.query_autopilot_handoffs TO lakespace_meta_web;

CREATE FUNCTION lakespace_meta.autopilot_handoff_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
    INSERT INTO lakespace_meta.audit_log(event_type,action,object_type,object_name,status,decision,
        metadata_table,metadata_key,metadata_revision,session_id)
    VALUES ('metadata','SEND_TO_OWNER','QUERY_AUTOPILOT',NEW.opportunity_id,'SUCCESS','ALLOW',
        'query_autopilot_handoffs',
        jsonb_build_object('id',NEW.id,'opportunity_id',NEW.opportunity_id,
            'recipient',NEW.recipient,'candidate_version',NEW.candidate_version),
        NEW.candidate_version,nullif(current_setting('lakespace.session_id',true),''));
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.autopilot_handoff_audit() FROM PUBLIC;
CREATE TRIGGER query_autopilot_handoffs_audit
    AFTER INSERT ON lakespace_meta.query_autopilot_handoffs
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.autopilot_handoff_audit();
