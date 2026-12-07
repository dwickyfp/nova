"""Gateway unit tests that open a caller session (single-engine follow-up).

The unit gateway (``tests/unit/gateway_syntax.py``) serves syntax analysis as
``svc_syntax`` only, so a test that also opens a caller session there is
refused the caller's identity (``EngineIdentityRefused``) or reports its
effect (a refused sign-in, an unchecked statement, an unavailable source).
Each is an expected failure, not strict because it fails only with
``LAKESPACE_GATEWAY_BIN``, until it gets a caller-session fake. Node IDs come
from CI run 47784954471 (the gateway job's requires_gateway unit step);
parameters are left out, so every case of a listed test is marked.
"""

import pytest

caller_session_on_syntax_gateway = pytest.mark.xfail(
    reason="Opens a caller session on the syntax-only unit gateway; give it a "
    "caller-session fake (single-engine follow-up)",
    strict=False,
)

#: ``<file>::<test>`` or ``<file>::<Class>.<test>``, without parameters.
CALLER_SESSION_TESTS = frozenset({
    "test_agent_table_query.py::test_select_star_expands_only_to_bound_columns",
    "test_assistant_stage_c.py::test_camel_case_password_columns_are_redacted_before_the_model",
    "test_assistant_stage_c.py::test_credential_value_is_redacted_before_entering_the_model_summary",
    "test_assistant_stage_c.py::test_privilege_error_classification_reads_the_unredacted_message",
    "test_assistant_stage_c.py::test_read_only_statement_runs_through_query_service",
    "test_assistant_stage_c.py::test_result_error_is_redacted_for_both_sinks",
    "test_assistant_stage_c.py::test_result_warning_is_redacted_in_the_model_summary",
    "test_assistant_stage_c.py::test_result_without_a_warning_is_unchanged",
    "test_assistant_stage_c.py::test_show_views_returns_scoped_repair_without_engine_call",
    "test_assistant_stage_c.py::test_unredactable_warning_is_withheld_not_leaked",
    "test_audit_credential_redaction.py::TestAuditRowIsRedacted.test_audit_row_still_documents_what_ran",
    "test_audit_credential_redaction.py::TestAuditRowIsRedacted.test_error_path_audit_has_no_credentials",
    "test_audit_credential_redaction.py::TestAuditRowIsRedacted.test_success_path_audit_has_no_credentials",
    "test_audit_credential_redaction.py::TestAuditRowIsRedacted.test_success_path_audit_keeps_redaction_marker",
    "test_audit_credential_redaction.py::TestResponseIsRedacted.test_executed_sql_exposes_no_credentials",
    "test_audit_credential_redaction.py::TestResponseIsRedacted.test_executed_sql_keeps_credential_param_names",
    "test_audit_credential_redaction.py::TestResponseIsRedacted.test_original_sql_redacts_explicit_credentials",
    "test_audit_credential_redaction.py::TestStagePipelineEndToEnd.test_error_path_on_stage_query_also_redacted",
    "test_audit_credential_redaction.py::TestStagePipelineEndToEnd.test_original_sql_is_the_user_stage_reference",
    "test_auth_force_password_change.py::test_change_password_clears_the_flag",
    "test_auth_force_password_change.py::test_login_is_normal_when_not_flagged",
    "test_auth_force_password_change.py::test_login_requires_a_change_when_flagged",
    "test_catalog_connections.py::test_a_connection_in_use_cannot_be_dropped",
    "test_catalog_connections.py::test_a_connection_of_a_retired_type_cannot_back_a_new_catalog",
    "test_catalog_connections.py::test_a_write_credential_is_kept_apart_and_never_shown",
    "test_catalog_connections.py::test_duplicate_connection_is_an_error_unless_if_not_exists",
    "test_catalog_connections.py::test_engine_refusal_is_audited_and_nothing_is_recorded",
    "test_catalog_connections.py::test_foreign_catalog_needs_entered_credentials",
    "test_catalog_connections.py::test_managed_connection_never_shows_endpoint_reference_or_credentials",
    "test_catalog_connections.py::test_non_admin_is_refused_and_audited_before_any_credential_is_read",
    "test_catalog_connections.py::test_only_an_admin_sets_a_write_credential_and_only_where_writes_exist",
    "test_catalog_connections.py::test_rest_create_takes_write_only_credentials_and_returns_no_secret",
    "test_egress_guard_call_sites.py::test_query_execute_still_runs_an_ordinary_select",
    "test_engine_port.py::test_admin_delegates_to_the_existing_owners_and_counts_each_use",
    "test_ml_model_ddl.py::test_query_service_execute_statements_continues_until_error",
    "test_ml_model_ddl.py::test_query_service_records_password_change_requirement",
    "test_ml_model_ddl.py::test_query_service_regular_sql_still_uses_repository",
    "test_native_viz_semantic.py::test_authoritative_projection_must_match_compiled_names",
    "test_native_viz_semantic.py::test_create_keeps_semantic_io_outside_pg_and_persists_declared_grain",
    "test_native_viz_semantic.py::test_model_revoked_during_inspection_discards_schema",
    "test_native_viz_semantic.py::test_rebound_physical_source_requires_new_field_identity",
    "test_native_viz_semantic.py::test_semantic_inspection_uses_existing_compiler_and_analyzer",
    "test_native_viz_semantic.py::test_semantic_preview_revalidates_model_and_preserves_decimal",
    "test_pipes.py::test_engine_failure_is_redacted_before_exposure",
    "test_pipes.py::test_every_pipe_operation_preserves_caller",
    "test_pipes.py::test_http_routes_propagate_authenticated_session",
    "test_pipes.py::test_invisible_pipe_does_not_query_file_metadata",
    "test_pipes_gateway.py::test_starrocks_pipes_have_no_schema",
    "test_query_active_role.py::test_use_role_inside_a_script_is_refused_before_anything_runs",
    "test_query_create_task_interception.py::TestQualifiedTaskScopeThroughPipeline.test_qualified_name_sets_the_scope",
    "test_query_create_task_interception.py::TestRawCreateTaskNeverReachesEngine.test_body_is_stored_verbatim",
    "test_query_create_task_interception.py::TestRawCreateTaskNeverReachesEngine.test_schedule_and_when_are_persisted",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_invalid_cron_is_reported",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_missing_engine_timezone_is_reported",
    "test_query_create_task_interception.py::TestValidationFailureIsReported.test_out_of_order_clause_is_reported",
    "test_query_explain_success_contract.py::TestFieldSemantics.test_response_keeps_the_fields_the_frontend_reads",
    "test_query_guard_placement.py::TestExecuteStatementsPath.test_clean_script_executes_every_statement",
    "test_query_guard_placement.py::TestSingleStatementBehaviourUnchanged.test_plain_select_executes",
    "test_query_pre_engine_audit.py::TestPreEngineRowShape.test_no_credential_reaches_the_row",
    "test_query_pre_engine_audit.py::TestTranslationFailureIsAudited.test_the_result_contract_is_unchanged",
    "test_query_pre_engine_audit.py::TestTranslationFailureIsAudited.test_unknown_stage_writes_one_error_row",
    "test_secret_references.py::TestStageQueryEndToEnd.test_engine_receives_resolved_secret",
    "test_secret_references.py::TestStageQueryEndToEnd.test_provider_failure_is_reported_not_fallback",
    "test_stage_broker_load.py::test_a_load_reads_and_needs_no_stage_write_access",
    "test_stage_broker_load.py::test_create_repository_checks_stage_write_before_secrets",
    "test_stage_broker_load.py::test_create_repository_output_and_audit_hide_location_and_credentials",
    "test_stage_broker_load.py::test_load_errors_name_the_stage",
    "test_stage_broker_load.py::test_load_runs_after_read_authorization_and_returns_only_stage_paths",
    "test_stage_broker_load.py::test_load_without_read_access_is_refused_before_any_secret",
    "test_stage_broker_load.py::test_repository_needs_a_context_that_may_write_to_stages",
    "test_stage_broker_load.py::test_show_load_rows_name_stages_the_caller_may_read",
    "test_stage_catalog_visibility.py::test_stage_list_checks_each_schema_once",
    "test_stage_registration_boundary.py::test_scope_refusal_is_audited_before_any_registration",
    "test_stage_unload.py::test_read_access_alone_does_not_allow_an_unload",
    "test_studio_accuracy_l0.py::test_every_expected_plan_is_valid_and_compiles",
    "test_worker_roles.py::test_partial_startup_releases_opened_dependencies",
    "test_worksheet_session_statements.py::test_default_clears_a_remembered_setting",
    "test_worksheet_session_statements.py::test_failure_inside_a_transaction_rolls_back",
    "test_worksheet_session_statements.py::test_null_clears_a_user_variable",
    "test_worksheet_session_statements.py::test_open_transaction_at_end_of_run_is_rolled_back_and_reported",
    "test_worksheet_session_statements.py::test_refusals_still_run_nothing",
    "test_worksheet_session_statements.py::test_role_switch_clears_the_remembered_state",
    "test_worksheet_session_statements.py::test_script_with_session_statement_runs_on_one_held_connection",
    "test_worksheet_session_statements.py::test_script_without_session_statements_keeps_the_per_statement_path",
    "test_worksheet_session_statements.py::test_settings_persist_to_the_next_run_of_the_same_worksheet_in_order",
    "test_worksheet_session_statements.py::test_state_never_reaches_another_worksheet_user_session_or_role",
    "test_worksheet_session_statements.py::test_statements_inside_a_transaction_reuse_the_prepared_session",
    "test_worksheet_session_statements.py::test_stored_state_is_encrypted_and_holds_no_plain_values",
    "test_worksheet_session_statements.py::test_tampered_state_is_dropped_not_applied",
    "test_worksheet_session_statements.py::test_transaction_rollback_and_commit_run_in_one_session",
    "test_worksheet_session_statements.py::test_undecryptable_state_is_discarded",
    "test_worksheet_session_statements.py::test_user_variables_are_read_back_and_applied_next_run",
    "test_worksheet_session_statements.py::test_variable_values_never_reach_audit",
    "test_worksheet_session_statements.py::test_vertical_terminator_is_removed_and_marked",
})


def caller_session_key(item: pytest.Item) -> str:
    name = getattr(item, "originalname", None) or item.name
    cls = item.cls.__name__ + "." if getattr(item, "cls", None) else ""
    return f"{item.path.name}::{cls}{name}"
