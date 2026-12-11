# 05 — AI Functions (`AI_*`)

> Seven scalar functions of the LakeSpace dialect. The gateway serves them itself and asks the app's AI service for each batch of rows, under the caller's identity; the app keeps the provider, model, prompt, key and usage records.

Sources: `docs/architecture/native-engine/grammar/ai_functions.md` (normative),
`engine/crates/lakespace-gateway/src/ai_functions.rs`, `engine/crates/lakespace-sql/src/plan/ai_functions.rs`,
`backend/app/modules/llm_functions/` (`engine_api.py`, `service.py`, `router.py`), `backend/app/modules/ai_ml/`.

---

## Concept

The functions are `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`, `AI_SUMMARIZE`,
`AI_EXTRACT`, `AI_TRANSLATE` and `AI_FILTER`. They keep the names and arguments
they had as StarRocks UDFs, but nothing is installed in an engine any more: the
StarRocks UDF registration, the placeholder UDFs and `ai_query()` were removed
with StarRocks in W5.

How a call runs:

1. A query calls `AI_CLASSIFY(body, 'billing,delivery,other')`. The gateway plans
   it as an async scalar function and evaluates it in batches of at most 16 rows.
2. Each batch is one request to the app:
   `POST /api/v1/internal/llm/functions/{type}` with `user`, `role`, `query_id` and
   `rows`, authenticated with `X-LakeSpace-Internal-Token`.
3. The app (`llm_functions/engine_api.py`) reads the function's selected alias, its
   model and provider for every batch, renders each row into the function's prompt
   (the alias's own system prompt when it has one), calls the provider, and answers
   `{"results": [...], "usage": {"total_tokens": n}}`, one value per row in order.

The provider key stays in the app's metadata store. The gateway holds only the
internal API's address and the internal service token.

---

## Function reference

| Function | Arguments | Returns | Value |
|---|---|---|---|
| `AI_COMPLETE(prompt)` | text | `STRING` | The model's answer to `prompt` |
| `AI_SENTIMENT(text)` | text | `STRING` | JSON: `{"sentiment": "positive\|negative\|neutral\|mixed", "confidence": 0.0–1.0}` |
| `AI_CLASSIFY(text, categories)` | text, comma-separated categories | `STRING` | One of the categories |
| `AI_SUMMARIZE(text)` | text | `STRING` | A summary in two or three sentences |
| `AI_EXTRACT(text, json_schema)` | text, JSON schema | `STRING` | JSON matching the schema |
| `AI_TRANSLATE(text, language)` | text, language name | `STRING` | The text in the language |
| `AI_FILTER(text, criteria)` | text, criteria | `BOOLEAN` | Whether the text matches the criteria |

- Arguments are text; another type is cast to `STRING`. A row with a `NULL`
  argument is not sent to the model and its value is `NULL`.
- The model's answer is returned as written; check it before relying on its
  structure. `AI_CLASSIFY` is not checked against the category list.
- `AI_FILTER` reads the answer `true` or `false` (ignoring case, spaces, quotes and
  a final full stop); any other answer is `NULL`, which a `WHERE` treats as not
  matching. It is a `BOOLEAN`, so write `WHERE AI_FILTER(...)`, not `= 'true'`.

```sql
SELECT id, AI_CLASSIFY(body, 'billing,delivery,other') AS topic
FROM support.public.tickets
WHERE AI_FILTER(body, 'the customer is unhappy');

SELECT AI_SENTIMENT('The delivery was fast and the box was intact');

SELECT AI_EXTRACT(
  'Invoice INV-2026-07 for PT Teknologi Nusantara, amount 125000000 IDR, due 2026-08-31',
  '{"customer": "string", "amount": "number", "due": "string"}'
);

SELECT AI_TRANSLATE('Selamat pagi', 'English');
```

The prompts per function type are `UDF_TEMPLATES[...]["system_prompt"]` in
`backend/app/modules/llm_functions/service.py` (the `body` entries there are the old
StarRocks bodies and are not used).

---

## Where they can be called

- In a query's select list, `WHERE`, `GROUP BY` and aggregate arguments.
- Not in a SQL function's body: `CREATE FUNCTION` refuses it with
  `LAKESPACE_FEATURE_UNSUPPORTED`, because the body runs outside the statement's
  batches and limits.
- Only in a session with a signed-in user and an active role
  (`LAKESPACE_PERMISSION_DENIED` otherwise).

---

## Limits per statement

Each statement starts with a fresh budget (gateway `ai_functions` setting):

| Setting | Default | Meaning |
|---|---|---|
| `batch_rows` | 16 | Rows per request to the app |
| `concurrency` | 4 | Requests in flight |
| `max_rows` | 10,000 | Rows sent |
| `max_tokens` | 1,000,000 | Tokens spent (the cost cap) |
| `timeout_secs` | 60 | Time per request |

Past a limit the statement fails with `LAKESPACE_RESOURCE_EXHAUSTED`. A request
already sent is paid. The app adds its own provider concurrency and timeout.

The functions are volatile: a query that calls one is never served from the result
cache. `DESCRIBE QUERY`'s `function_calls` counts each under `lakespace.ai_<name>`.

---

## Errors

| Condition | Error |
|---|---|
| The gateway has no `ai_functions` setting | Unknown function (`LAKESPACE_OBJECT_NOT_FOUND`) |
| No model is selected for the function (no alias) | `LAKESPACE_FEATURE_UNSUPPORTED`, with a hint to select one |
| The alias, its model or its provider is turned off | `LAKESPACE_PERMISSION_DENIED`, naming which one |
| The provider's "SQL AI functions can use this provider" switch (`sql_functions_enabled`) is off | Refused with that reason, audited under the caller |
| Row cap, token cap or timeout reached; the app or provider is busy | `LAKESPACE_RESOURCE_EXHAUSTED` |
| The app or the provider failed | `LAKESPACE_INTERNAL_ERROR` with the HTTP status only |

An error never quotes the app's or provider's answer. Turning an alias, model or
provider off takes effect on the next batch.

---

## Configuration

### Provider

`POST /api/v1/ai/providers`

```json
{
  "name": "openai",
  "type": "openai",
  "endpoint": "https://api.openai.com/v1",
  "api_key": "<secret>",
  "default_params": {},
  "agents_enabled": true,
  "sql_functions_enabled": true
}
```

- The key is encrypted at rest in `lakespace_meta.config_ai_provider_credentials`
  and never returned in plaintext; responses carry `has_api_key` and a masked preview.
- `POST /api/v1/ai/test-connection` calls `{endpoint}/models`; it supports the
  `openai`, `openai_compatible` and `anthropic` types.

### Model

`POST /api/v1/ai/providers/{provider_id}/models`

```json
{ "provider_id": "<id>", "name": "gpt-4o-mini", "display_name": "GPT-4o mini", "type": "llm", "max_tokens": 4096 }
```

`type` is `llm` or `embedding`.

### Alias (function binding)

`POST /api/v1/ai/aliases` binds a `function_type` (`complete`, `sentiment`,
`classify`, `summarize`, `extract`, `translate`, `filter`) to a `provider_id` and
`model_id`, optionally with a `system_prompt` and `default_params`. Aliases are stored
in `lakespace_meta.config_model_aliases`; the default alias per type is the one the
gateway's calls use. Other routes: `GET /ai/aliases`, `PUT|DELETE /ai/aliases/{id}`,
`GET /ai/aliases/usage` (calls per function), `GET /ai/aliases/udf-status` (which
functions the gateway would answer now, and why not).

`POST /ai/aliases/register-udfs` is kept for the UI; it installs nothing and reports
the same status.

---

## Audit

Every batch is an `AI_FUNCTION` audit event under the caller's user and active role:
the function, the row count, the time, whether it was answered, refused (`DENIED`)
or failed (`FAILED`), and the statement's query ID. No argument, answer or provider
reply is written.

---

## Drop protection

The functions are not engine objects, so there is nothing to drop. The app's regex
guard on the `QueryService` path (the MySQL proxy and other app callers) still
refuses `DROP GLOBAL FUNCTION` for the seven names and `ML_PREDICT`
(`common/sql_guard.py`, `BUILTIN_UDFS`). See `09-guardrails-invariants.md`.

---

## Verification

| Claim | Test / source |
|-------|---------------|
| Function semantics, limits and errors | `docs/architecture/native-engine/grammar/ai_functions.md`; `engine/crates/lakespace-sql/tests/it/ai_functions.rs` |
| Gateway client of the internal API | `engine/crates/lakespace-gateway/src/ai_functions.rs` |
| Batch rendering, refusals and audit in the app | `backend/app/modules/llm_functions/engine_api.py` |
| Provider key encrypted and masked | `backend/app/modules/ai_ml/service.py`, `ai_ml/repository.py` |
