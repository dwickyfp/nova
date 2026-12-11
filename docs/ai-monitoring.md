# AI Monitoring

> Usage accounting for persisted assistant turns and audited AI SQL.

## Concept

Open **Monitoring > AI Monitoring** at `/monitoring/ai`. The page defaults to
seven days and refreshes every 60 seconds while open. Auto-refresh can be paused;
Refresh requests a new snapshot immediately. Select Today, 7, 14, or 30 days,
then narrow the whole dashboard by source, saved model name, or user. Selecting
a name in Top models or Top users applies the corresponding filter. Clear
filters preserves the selected period. Activity history shows 25 rows per page.

`GET /api/v1/monitoring/ai/usage` reads the existing history from the PostgreSQL
metadata store (assistant turns, the audit log and AI function usage records). It is
restricted to the same active administrator roles as the other monitoring
endpoints. It returns metadata only: no prompts, answers, SQL, credentials,
provider endpoints, or worker payloads.

The default window is seven UTC calendar dates including today. The comparison
uses the same dates shifted back seven days, ending at the same UTC time of day.
The endpoint accepts `days` from 1 through 30, `source`, `model`, `user_name`,
`offset`, and `limit`. Filters apply to every summary and to the activity table.

## Summaries

| Summary | Definition |
| --- | --- |
| Reported tokens | Sum of available persisted total-token values |
| Input / output tokens | Sum of each available component |
| Usage coverage | Activities with a total-token value divided by all observed activities |
| Average tokens | Reported tokens divided by activities with a reported total |
| Daily trend | One row per UTC date, including dates with no activity |
| Period change | Percentage change from the matching previous window; unavailable when the prior total is zero or a source is incomplete |
| Actions | Counts and tokens grouped by workspace assistant, Studio/assistant, or SQL function combination |
| Top models | Groups ordered by reported tokens, with missing model names in an explicit unattributed group |
| Top users | Groups ordered by reported tokens |
| Failed activities | Errored SQL statements; persisted assistant messages have unknown outcome |
| Duration | Available SQL execution durations only; assistant latency is not inferred |

## Accounting boundaries

- A conversation activity is a persisted assistant turn, potentially containing
  several provider calls. It is not a single provider request.
- Usage has two sources: `assistant` (persisted assistant turns) and `functions`
  (audited AI SQL). Final answers saved by the retired Smart mode (`__smart__`,
  legacy `__auto__`) are excluded; Smart run counters are no longer read.
- Existing assistant model names are the names saved with the turn; current
  provider configuration is never used to rewrite history.
- SQL activities count statements that called an `AI_*` function, not input
  rows or provider calls. The LakeSpace gateway sends each batch of rows to the
  app, and each batch is audited under the caller with the statement's query
  ID, so calls are measured rather than read back from SQL text. The batches of
  one statement make one activity: its first batch's time, the functions it
  called (a combined action label), the sum of their durations, and a failed
  status if any batch was refused or failed.
- Timestamps are read and compared in UTC, so SQL activity dates align with
  assistant timestamps.
- AI SQL wrappers currently return their result without token metadata to LakeSpace.
  SQL activity therefore has unavailable tokens and model, never an estimated
  count or a false zero. Failed statements may have failed before any AI call.
- AI Search embeddings and connection tests do not have
  independently queryable usage accounting here. Nested calls already included
  in a saved turn are part of that turn's total. This is an activity dashboard,
  not a provider billing ledger. Dollar cost is not calculated without historical
  pricing and complete metering.
- Deleting conversations or pruning audit/run history removes those records
  from this view. Historical usage is not reconstructed from current settings.

## Availability and bounds

Each source and period has a 15-second timeout and a 10,000-row cap. The API
reports `limited` or `unavailable` for the affected source and period. Summary
values then describe available records only; period comparison is disabled.
For SQL, the cap applies to candidate audit statements before lexical filtering.
An outage of every current source returns 503 rather than an empty dashboard.
Activity pagination does not change aggregate values.

## Design direction

Use LakeSpace's existing console typography, spacing, semantic surfaces, and chart
tokens from `DESIGN.md`. ENERGY 1 / RHYTHM 2 / MOTION 1: a quiet operational view,
with the token trend as the focal point and compact comparison tables for detail.
Separate the total-token summary from coverage so unknown usage is always visible.
Keep the application header outside the monitoring content scroller; contain
wide tables in their own horizontal scroll regions.

The total and coverage sit together because a usage number without its missing
data count is misleading. The chart uses LakeSpace's first chart token only; it
answers which dates consumed the most reported tokens. Input/output totals stay
numeric because not every provider supplies both components. Ranking panels use
text links so the model or user becomes a filter without another drill-down page.
Refresh uses the existing refresh glyph because it describes an actual reload;
the sidebar uses the existing trend glyph to identify usage monitoring. No new
logos, avatars, decorative illustrations, or motion were introduced.

## Verification

Validation completed: 95 backend tests and 19 Chromium browser tests passed.
TypeScript and targeted frontend/backend lint checks passed. Production build
validation includes the generated `/monitoring/ai` route.

Backend tests cover token arithmetic, null versus zero, current/previous periods,
source failures, row limits, filters, pagination, AI SQL detection, UTC conversion
parameters, and the active administrator role boundary. The API only reads existing tables.

Browser tests render the real dashboard with controlled API fixtures. They cover
all filters, rankings, refresh, auto-refresh toggle, pagination, expandable daily
data and source availability, empty/loading/error/denied states, keyboard focus,
and theme contrast. The fixture values belong to tests and are not shipped as
dashboard fallback data.

Responsive checks use a 320px viewport, a 1280px viewport, and a simulated open
assistant panel. The header stays outside the content scroller, the page does
not acquire horizontal overflow, and long activity tables stay in their own
horizontal scroll regions. Light and dark screenshots were reviewed.

Live verification is limited: the documented default LakeSpace account was rejected
by the running local application, and a read-only StarRocks connection using the
local CLI configuration returned OperationalError (StarRocks has since been
removed; the history is now read from PostgreSQL). No account, credential, or
authentication configuration was changed. The live authenticated route and live
database totals still need verification in the user's configured session.
