# Admin implementation

Group 13 uses the normal Admin Settings, Profile, AI Providers and Migration routes. The capture harness supplies frame data through the API.

**62b accepted difference.** The confirmation lists only other Console sessions. The current sign-in stays active. Direct SQL clients such as DBeaver have a separate row explaining that they cannot be signed out here until the gateway cutover. The Console reads device names recorded at sign-in. Older sessions appear as “Console session”. The public session reference cannot authenticate a request. The focused backend run covering session revocation and migration jobs passed 26 tests.

**55a and 55b.** The source remains writable and the review retains the omission acknowledgement and typed confirmation. Cancelling a running job finishes its current database and skips the rest. Completed target changes are preserved. The migration 0102 PG17 integration gate awaits CI.

**60d provider usage scopes (owner decision, Round 11).** Migration 0103 adds `agents_enabled` and `sql_functions_enabled` to each provider, both on by default. **Turn off** is absolute: no caller reaches an inactive provider, Astro included. **Agents can use this provider** covers only user-built agents, so Astro keeps the default provider while it is active. **SQL AI functions can use this provider** is enforced on the backend in the SQL AI function gateway, which refuses with *This AI provider is turned off for SQL AI functions*. The provider serving the default assistant model cannot be turned off. Each refusal returns a clear error and writes a redacted audit event. The drawer text and the AI providers page in `/docs` describe exactly these rules. Focused backend tests (`test_ai_provider_usage_scopes.py`) and the drawer browser tests pass. The 0103 PG17 migration gate needs CI.

**Merge follow-up (#542).** `main` adds an internal SQL AI endpoint (`answer_rows`) that this branch does not have yet. The owner asked not to merge `main` now. When `main` is merged, that endpoint must call the same `sql_functions_enabled` check and refusal audit as the gateway before resolving a provider.

**60a Add provider (Round 12).** Adding a provider is a three-step dialog: **Provider** (Anthropic, OpenAI, OpenAI compatible), **Connection** (name, key, the provider's default endpoint or a custom one, **Test connection**) and **Models**. The test result reads *Connected in N ms · N models available*, with the time measured in the browser. The models the test found are listed ticked and are registered as LLMs after the provider is created. A model that fails is named without undoing the provider. Editing a provider keeps the single form.

**60b SQL AI functions (Round 12).** The tab now lists one row per SQL function with what it does, its default alias's model and provider, **Calls · 7 d** and an **Enabled** switch that turns the default alias on or off. A function without an alias reads **Not set** and its switch is disabled. Calls come from a new admin-only endpoint, `GET /api/v1/ai/aliases/usage?days=7`, which sums `request_count` from `nova_meta.usage_llm_functions` (rows the SQL AI gateway already meters) in a read-only metadata transaction. The reader is added to `METADATA_OWNERSHIP.csv`. The page header keeps **Add provider** on both tabs and shows both tab counts. Every alias is still listed under **Function aliases**, and **Register all** remains there and in the note when a function fails to register. Unit tests cover the endpoint's admin gate and window. Browser tests cover the wizard and the functions table.

**Passwords (Round 11).** Creation, update, admin reset and self-service change all call `auth.passwords.validate_new_password`: 12 characters or more, including a number. Password history moves to the PG user store at W5.

Full-viewport desktop comparisons count pixels with a maximum RGB channel difference above 24/255. Phone comparisons use the app viewport inside the reference device. These measurements are interim.

| Frame | Light capture | Dark capture |
| --- | --- | --- |
| 55a | [3.53%](../../../../.lakespace-audit/shots/13-admin/55a-light.png) | [5.92%](../../../../.lakespace-audit/shots/13-admin/55a-dark.png) |
| 55b | [2.51%](../../../../.lakespace-audit/shots/13-admin/55b-light.png) | [2.77%](../../../../.lakespace-audit/shots/13-admin/55b-dark.png) |
| 60 | [2.39%](../../../../.lakespace-audit/shots/13-admin/60-light.png) | [2.55%](../../../../.lakespace-audit/shots/13-admin/60-dark.png) |
| 60a | [4.24%](../../../../.lakespace-audit/shots/13-admin/60a-light.png) | [3.08%](../../../../.lakespace-audit/shots/13-admin/60a-dark.png) |
| 60b | [3.68%](../../../../.lakespace-audit/shots/13-admin/60b-light.png) | [3.99%](../../../../.lakespace-audit/shots/13-admin/60b-dark.png) |
| 60c | [3.10%](../../../../.lakespace-audit/shots/13-admin/60c-light.png) | [3.46%](../../../../.lakespace-audit/shots/13-admin/60c-dark.png) |
| 60d | [2.46%](../../../../.lakespace-audit/shots/13-admin/60d-light.png) | [2.55%](../../../../.lakespace-audit/shots/13-admin/60d-dark.png) |
| 61 | [1.33%](../../../../.lakespace-audit/shots/13-admin/61-light.png) | [1.38%](../../../../.lakespace-audit/shots/13-admin/61-dark.png) |
| 61a | [1.66%](../../../../.lakespace-audit/shots/13-admin/61a-light.png) | [1.97%](../../../../.lakespace-audit/shots/13-admin/61a-dark.png) |
| 61b | [3.12%](../../../../.lakespace-audit/shots/13-admin/61b-light.png) | [3.94%](../../../../.lakespace-audit/shots/13-admin/61b-dark.png) |
| 62 | [1.86%](../../../../.lakespace-audit/shots/13-admin/62-light.png) | [1.98%](../../../../.lakespace-audit/shots/13-admin/62-dark.png) |
| 62a | [3.28%](../../../../.lakespace-audit/shots/13-admin/62a-light.png) | [2.78%](../../../../.lakespace-audit/shots/13-admin/62a-dark.png) |
| 62b | [2.19%](../../../../.lakespace-audit/shots/13-admin/62b-light.png) | [2.11%](../../../../.lakespace-audit/shots/13-admin/62b-dark.png) |
