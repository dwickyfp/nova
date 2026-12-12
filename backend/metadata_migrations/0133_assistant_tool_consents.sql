-- Durable tool-call consent (assistant): each approval request a paused turn
-- asks for is recorded here before the card is shown, so a decision taken in
-- another web process, or replayed, is decided once and applied at most once.
--
-- * One row per request. It carries the stamp of the login that asked
--   (principal, active role, security-context version, session), the thread,
--   run and tool call it belongs to, the tool name, class and a short summary
--   without arguments, the names (never values) of any secure fields, whether
--   a file is required, the process that holds the open conversation and its
--   lease, the request's expiry and its state.
-- * States: pending -> approved | denied | expired; approved -> consumed |
--   expired. Denied, expired and consumed are final. A decision is a
--   compare-and-swap from pending while the request is unexpired and its
--   holder's lease is live; the holder claims an approval (approved, or its
--   own pending request, -> consumed) in the same statement that lets the tool
--   run, so a call executes at most once. Every state change bumps revision.
-- * Row security: only the same login (principal, active role, security
--   version and session) on the web or agent login sees or changes its rows;
--   another login, role or version sees nothing. Secure input and uploaded
--   files are never stored: refusal_reason records why a decision carrying them
--   reached a process that does not hold the conversation.
-- * State changes and refusals are audited (without arguments or values);
--   lease renewals are not. Writes need an active epoch.
--
-- Reversal: rollback/0133_assistant_tool_consents.sql (metadata migrator --revert 133).

CREATE TABLE lakespace_meta.assistant_tool_consents (
    consent_id uuid PRIMARY KEY,
    tool_call_id text NOT NULL CHECK (length(tool_call_id) BETWEEN 1 AND 256),
    thread_id text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 128),
    run_id text CHECK (run_id IS NULL OR length(run_id) BETWEEN 1 AND 128),
    principal text NOT NULL DEFAULT current_setting('lakespace.principal')
        CHECK (length(principal) BETWEEN 1 AND 128),
    active_role text NOT NULL DEFAULT current_setting('lakespace.active_role')
        CHECK (length(active_role) BETWEEN 1 AND 128),
    security_context_version bigint NOT NULL
        DEFAULT current_setting('lakespace.security_context_version')::bigint
        CHECK (security_context_version > 0),
    session_id text NOT NULL DEFAULT current_setting('lakespace.session_id')
        CHECK (length(session_id) BETWEEN 1 AND 64),
    tool_name text NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 128),
    classification text NOT NULL CHECK (length(classification) BETWEEN 1 AND 32),
    summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
    secure_fields text[] NOT NULL DEFAULT '{}' CHECK (cardinality(secure_fields) <= 8),
    upload_required boolean NOT NULL DEFAULT false,
    chat_scope_offered boolean NOT NULL DEFAULT false,
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending','approved','denied','expired','consumed')),
    decision_scope text CHECK (decision_scope IN ('once','chat')),
    always_allow_read_only boolean NOT NULL DEFAULT false,
    refusal_reason text CHECK (refusal_reason IN ('secure_input_elsewhere','upload_elsewhere')),
    holder text NOT NULL CHECK (length(holder) BETWEEN 1 AND 64),
    holder_until timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_at timestamptz,
    settled_at timestamptz,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    CHECK ((state IN ('approved','consumed')) OR decision_scope IS NULL),
    CHECK (state IN ('approved','consumed') OR NOT always_allow_read_only)
);
-- One pending request per tool call id and login: a reused id is refused
-- while the earlier request waits, as the in-process broker refuses it. The
-- key is the whole stamp, so a conflicting row is always one the same login
-- can see and close once its lease has lapsed.
CREATE UNIQUE INDEX assistant_tool_consents_one_pending
    ON lakespace_meta.assistant_tool_consents
    (principal, active_role, security_context_version, session_id, tool_call_id)
    WHERE state='pending';
CREATE INDEX assistant_tool_consents_call
    ON lakespace_meta.assistant_tool_consents (principal, tool_call_id, created_at DESC);

CREATE FUNCTION lakespace_meta.tool_consent_owned(
    p_principal text, p_role text, p_version bigint, p_session text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT lakespace_meta.actor_context_valid() IS TRUE
        AND current_setting('lakespace.service_identity',true) IS NOT DISTINCT FROM session_user
        AND current_setting('lakespace.principal_type',true)='USER'
        AND p_principal=current_setting('lakespace.principal',true)
        AND p_role=current_setting('lakespace.active_role',true)
        AND p_version::text=current_setting('lakespace.security_context_version',true)
        AND p_session=nullif(current_setting('lakespace.session_id',true),'')
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.tool_consent_owned(text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.tool_consent_owned(text,text,bigint,text)
    TO lakespace_meta_web, lakespace_meta_agent;

ALTER TABLE lakespace_meta.assistant_tool_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE lakespace_meta.assistant_tool_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY assistant_tool_consents_own ON lakespace_meta.assistant_tool_consents FOR ALL
    TO lakespace_meta_web, lakespace_meta_agent
    USING (lakespace_meta.tool_consent_owned(principal,active_role,security_context_version,session_id))
    WITH CHECK (lakespace_meta.tool_consent_owned(principal,active_role,security_context_version,session_id));
GRANT SELECT,
    INSERT (consent_id,tool_call_id,thread_id,run_id,tool_name,classification,summary,
            secure_fields,upload_required,chat_scope_offered,holder,holder_until,expires_at),
    UPDATE (state,decision_scope,always_allow_read_only,refusal_reason,holder_until)
    ON lakespace_meta.assistant_tool_consents TO lakespace_meta_web, lakespace_meta_agent;

CREATE FUNCTION lakespace_meta.tool_consent_validate() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    PERFORM pg_advisory_xact_lock_shared(5642823696587772993);
    IF coalesce((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton),true) THEN
        RAISE EXCEPTION 'Metadata writes require an active epoch' USING ERRCODE='25006';
    END IF;
    IF TG_OP='INSERT' THEN
        IF NEW.state<>'pending' OR NEW.decided_at IS NOT NULL OR NEW.settled_at IS NOT NULL
           OR NEW.refusal_reason IS NOT NULL OR NEW.revision<>1 THEN
            RAISE EXCEPTION 'A consent request starts pending' USING ERRCODE='23514';
        END IF;
        NEW.created_at:=clock_timestamp();
        IF NEW.expires_at<=NEW.created_at OR NEW.expires_at>NEW.created_at+interval '1 hour'
           OR NEW.holder_until<=NEW.created_at OR NEW.holder_until>NEW.created_at+interval '5 minutes' THEN
            RAISE EXCEPTION 'Consent expiry or holder lease is out of range' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF ROW(NEW.consent_id,NEW.tool_call_id,NEW.thread_id,NEW.run_id,NEW.principal,NEW.active_role,
           NEW.security_context_version,NEW.session_id,NEW.tool_name,NEW.classification,NEW.summary,
           NEW.secure_fields,NEW.upload_required,NEW.chat_scope_offered,NEW.holder,NEW.expires_at,
           NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.consent_id,OLD.tool_call_id,OLD.thread_id,OLD.run_id,OLD.principal,OLD.active_role,
           OLD.security_context_version,OLD.session_id,OLD.tool_name,OLD.classification,OLD.summary,
           OLD.secure_fields,OLD.upload_required,OLD.chat_scope_offered,OLD.holder,OLD.expires_at,
           OLD.created_at) THEN
        RAISE EXCEPTION 'A consent request is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.state=OLD.state THEN
        -- A lease renewal or a recorded refusal, only while pending.
        IF OLD.state<>'pending'
           OR ROW(NEW.decision_scope,NEW.always_allow_read_only)
              IS DISTINCT FROM ROW(OLD.decision_scope,OLD.always_allow_read_only)
           OR (NEW.refusal_reason IS DISTINCT FROM OLD.refusal_reason AND NEW.refusal_reason IS NULL)
           OR NEW.holder_until>clock_timestamp()+interval '5 minutes' THEN
            RAISE EXCEPTION 'The consent request has already been decided' USING ERRCODE='40001';
        END IF;
        IF NEW.refusal_reason IS DISTINCT FROM OLD.refusal_reason THEN
            NEW.revision:=OLD.revision+1;
        ELSE
            NEW.revision:=OLD.revision;
        END IF;
        RETURN NEW;
    END IF;
    IF NOT ((OLD.state='pending' AND NEW.state IN ('approved','denied','expired','consumed'))
            OR (OLD.state='approved' AND NEW.state IN ('consumed','expired'))) THEN
        RAISE EXCEPTION 'The consent request has already been decided' USING ERRCODE='40001';
    END IF;
    IF NEW.state IN ('approved','denied','consumed') AND OLD.state='pending'
       AND (clock_timestamp()>=OLD.expires_at OR clock_timestamp()>=OLD.holder_until) THEN
        RAISE EXCEPTION 'The consent request has expired' USING ERRCODE='40001';
    END IF;
    IF NEW.state='consumed' AND clock_timestamp()>=OLD.expires_at THEN
        RAISE EXCEPTION 'The consent request has expired' USING ERRCODE='40001';
    END IF;
    IF OLD.state='approved' AND ROW(NEW.decision_scope,NEW.always_allow_read_only)
        IS DISTINCT FROM ROW(OLD.decision_scope,OLD.always_allow_read_only) THEN
        RAISE EXCEPTION 'A recorded decision is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.state IN ('denied','expired') THEN
        NEW.decision_scope:=NULL;
        NEW.always_allow_read_only:=false;
    END IF;
    IF NEW.state IN ('approved','consumed') AND NEW.decision_scope IS NULL THEN
        NEW.decision_scope:='once';
    END IF;
    IF NEW.decision_scope='chat' AND NOT OLD.chat_scope_offered THEN
        RAISE EXCEPTION 'This request cannot be allowed for the chat' USING ERRCODE='23514';
    END IF;
    IF OLD.state='pending' THEN NEW.decided_at:=clock_timestamp(); END IF;
    IF NEW.state IN ('denied','expired','consumed') THEN NEW.settled_at:=clock_timestamp(); END IF;
    NEW.revision:=OLD.revision+1;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.tool_consent_validate() FROM PUBLIC;
CREATE TRIGGER assistant_tool_consents_validate
    BEFORE INSERT OR UPDATE ON lakespace_meta.assistant_tool_consents
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.tool_consent_validate();

CREATE FUNCTION lakespace_meta.tool_consent_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE v_action text;
BEGIN
    IF TG_OP='INSERT' THEN
        v_action:='TOOL_CONSENT_REQUESTED';
    ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
        v_action:='TOOL_CONSENT_'||upper(NEW.state);
    ELSIF NEW.refusal_reason IS DISTINCT FROM OLD.refusal_reason THEN
        v_action:='TOOL_CONSENT_REFUSED';
    ELSE
        RETURN NEW;  -- a lease renewal is not a governed action
    END IF;
    INSERT INTO lakespace_meta.audit_log(event_type,action,object_type,object_name,status,decision,
        metadata_table,metadata_key,metadata_revision,session_id)
    VALUES ('metadata',v_action,'ASSISTANT_TOOL_CALL',NEW.tool_call_id,
        CASE WHEN v_action='TOOL_CONSENT_REFUSED' THEN 'FAILED' ELSE 'SUCCESS' END,
        CASE WHEN NEW.state IN ('approved','consumed') THEN 'ALLOW'
             WHEN NEW.state='denied' THEN 'DENY' ELSE NULL END,
        'assistant_tool_consents',
        jsonb_build_object('consent_id',NEW.consent_id,'thread_id',NEW.thread_id,
            'tool',NEW.tool_name,'classification',NEW.classification,
            'scope',NEW.decision_scope,'refusal',NEW.refusal_reason),
        NEW.revision,NEW.session_id);
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION lakespace_meta.tool_consent_audit() FROM PUBLIC;
CREATE TRIGGER assistant_tool_consents_audit
    AFTER INSERT OR UPDATE ON lakespace_meta.assistant_tool_consents
    FOR EACH ROW EXECUTE FUNCTION lakespace_meta.tool_consent_audit();
