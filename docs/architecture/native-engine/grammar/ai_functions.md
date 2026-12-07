# AI functions

The registered AI functions of the LakeSpace dialect: `AI_COMPLETE`,
`AI_SENTIMENT`, `AI_CLASSIFY`, `AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE`
and `AI_FILTER` (W5 R9, M6-001). They keep the names and arguments they had
as StarRocks UDFs. Python UDFs are not part of this (deferred, K1–K5).

## What they do

| Function | Arguments | Returns | Value |
|---|---|---|---|
| `AI_COMPLETE(prompt)` | text | `STRING` | The model's answer to `prompt` |
| `AI_SENTIMENT(text)` | text | `STRING` | JSON: `{"sentiment": "positive\|negative\|neutral\|mixed", "confidence": 0.0–1.0}` |
| `AI_CLASSIFY(text, categories)` | text, comma-separated categories | `STRING` | One of the categories |
| `AI_SUMMARIZE(text)` | text | `STRING` | A summary in two or three sentences |
| `AI_EXTRACT(text, json_schema)` | text, JSON schema | `STRING` | JSON matching the schema |
| `AI_TRANSLATE(text, language)` | text, language name | `STRING` | The text in the language |
| `AI_FILTER(text, criteria)` | text, criteria | `BOOLEAN` | Whether the text matches the criteria |

Arguments are text; another type is cast to `STRING`. A row with a `NULL`
argument is not sent to the model and its value is `NULL`. The model's answer
is returned as written, so check it before relying on its structure.
`AI_FILTER` reads the answer `true` or `false` (ignoring case, spaces,
quotes and a final full stop); any other answer is `NULL`, which a `WHERE`
treats as not matching. On StarRocks it returned the text `true`; here it is
a `BOOLEAN`, so `WHERE AI_FILTER(body, 'mentions damage')` works as written.

```sql
SELECT id, AI_CLASSIFY(body, 'billing,delivery,other') AS topic
FROM support.public.tickets
WHERE AI_FILTER(body, 'the customer is unhappy');
```

## Why they work this way

On StarRocks the functions were global UDFs whose body called the provider
from the engine with a token naming an alias. The engine never said who ran
the SQL, and nothing bounded what one statement could spend.

On the LakeSpace engine the gateway asks the app's AI service instead, with
the caller's identity: the user, the active role and the statement's query
ID. The app keeps everything about the provider: the model an administrator
selected for the function in LakeStudio (AI providers, Functions), its
prompt and parameters, the provider key, and the usage records. The engine
holds only the internal API's address and its service token, and it bounds
each statement.

## How they run

- **One request per batch.** A function is an async scalar function: the
  planner gives it its own operator, which evaluates it on batches of at most
  `batch_rows` rows (default 16). Each batch is one request to the app:
  `POST /api/v1/internal/llm/functions/{type}` with `user`, `role`,
  `query_id` and `rows`, and the token in `X-LakeSpace-Internal-Token`. The
  app renders each row into the function's prompt (the StarRocks function
  bodies' prompts, or the alias's own system prompt) and answers
  `{"results": [...], "usage": {"total_tokens": n}}`, one value per row in
  order.
- **Limits per statement.** Each statement starts with a fresh budget: at
  most `concurrency` requests in flight (default 4), `max_rows` rows sent
  (default 10,000) and `max_tokens` tokens spent (default 1,000,000, the
  cost cap). A request may take `timeout_secs` (default 60). Past a limit
  the statement fails with `LAKESPACE_RESOURCE_EXHAUSTED`. A request already
  sent is paid: the batch that takes the statement past the token cap is the
  last one sent. The app has its own provider concurrency and timeout on top.
- **Never cached.** The functions are volatile: a query that calls one is
  never served from the result cache, and each evaluation is a request.
- **Counted.** `DESCRIBE QUERY`'s `function_calls` counts each AI function
  under `lakespace.ai_<name>` (for example `lakespace.ai_classify`) by the
  rows it evaluated, `NULL` arguments included.
- **Where they can be called.** In a query's select list, `WHERE`, `GROUP
  BY` and aggregate arguments. A SQL function's body may not call one:
  `CREATE FUNCTION` refuses it with `LAKESPACE_FEATURE_UNSUPPORTED`, because
  the body runs row by row outside the statement's AI batches and limits.
- **Identity.** A session without a signed-in user and an active role cannot
  call them (`LAKESPACE_PERMISSION_DENIED`).

| Condition | Error |
|---|---|
| The gateway has no `ai_functions` setting | The call is an unknown function (`LAKESPACE_OBJECT_NOT_FOUND`) |
| No model is selected for the function in LakeStudio | `LAKESPACE_FEATURE_UNSUPPORTED`, with a hint to select one |
| The function's model alias, its model or its provider is turned off in LakeStudio | `LAKESPACE_PERMISSION_DENIED`, naming which one, with a hint to turn it on |
| Row cap, token cap or timeout reached; the app or the provider is busy | `LAKESPACE_RESOURCE_EXHAUSTED` |
| The app or the provider failed | `LAKESPACE_INTERNAL_ERROR` with the HTTP status only |

An error never quotes the app's or the provider's answer, which can echo a
row. The only text it repeats is the app's reason for a refusal: one of the
app's fixed sentences, in the app's own refusal form, at most 160 characters
on one line.

Turning a model alias, model or provider off takes effect on the next batch:
the app reads all three for every batch rather than from a cache. The same
read applies the provider's **SQL AI functions can use this provider** switch
(`sql_functions_enabled`, metadata 0116): when it is off, the batch is refused
with "This AI provider is turned off for SQL AI functions. An administrator can
allow it under AI Providers.", the sentence the StarRocks function gateway
gives, and the refusal is audited under the caller.

## Audit

Every batch is an audit event (`AI_FUNCTION`) under the caller's user and
active role: the function, the rows in the batch, the time it took, whether
it was answered, refused (`DENIED`) or failed (`FAILED`), the reason for a
refusal, and the statement's query ID as its engine query. No argument,
answer or provider reply is written.

## Gateway setting

```json
"ai_functions": {
  "endpoint": "http://app:8000",
  "token": {"file": "/run/secrets/lakespace_internal_token"},
  "batch_rows": 16,
  "concurrency": 4,
  "timeout_secs": 60,
  "max_rows": 10000,
  "max_tokens": 1000000
}
```

`endpoint` is the app's base URL on the private network. `token` is read at
start from a file (absolute path) or an environment variable and is never
written in the configuration. The app accepts the gateway when its address is
loopback or listed as a trusted internal peer, and the token matches the
app's internal token.
