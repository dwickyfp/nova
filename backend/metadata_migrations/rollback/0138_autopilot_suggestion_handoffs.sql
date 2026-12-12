-- Reverses 0138_autopilot_suggestion_handoffs.sql. Run only by the metadata
-- migrator (--revert 138), in maintenance, as the schema owner. Recorded sends
-- are dropped with the table: their notifications leave the recipients'
-- bells, and the Autopilot tab offers "Send to" again only after the app is
-- back at a release that has it. Their SEND_TO_OWNER audit events stay.
DROP TABLE lakespace_meta.query_autopilot_handoffs;
DROP FUNCTION lakespace_meta.autopilot_handoff_audit();
DROP FUNCTION lakespace_meta.autopilot_handoff_validate();
DROP FUNCTION lakespace_meta.autopilot_handoff_sender();
