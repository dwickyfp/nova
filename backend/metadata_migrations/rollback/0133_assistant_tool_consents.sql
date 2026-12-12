-- Reverses 0133_assistant_tool_consents.sql. Run only by the metadata migrator
-- (--revert 133), in maintenance, as the schema owner. Recorded consent
-- requests are dropped with the table: a paused turn waiting on one is then
-- refused as unavailable, never approved. Their audit events stay.
DROP TABLE lakespace_meta.assistant_tool_consents;
DROP FUNCTION lakespace_meta.tool_consent_audit();
DROP FUNCTION lakespace_meta.tool_consent_validate();
DROP FUNCTION lakespace_meta.tool_consent_owned(text,text,bigint,text);
