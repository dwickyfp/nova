-- Reverses 0135_policy_store_model_access.sql. Run only by the metadata
-- migrator (--revert 135), in maintenance, as the schema owner. Model grants
-- stay in the store; without this function the ML API cannot read them: a
-- model's owner keeps scoring with it; the model list and anything that
-- needs a grant are refused.
DROP FUNCTION lakespace_meta.policy_store_session_model_grants();
