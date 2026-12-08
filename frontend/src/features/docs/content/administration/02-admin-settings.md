---
title: Admin settings
description: Look up the query engine's parameters, such as the statement timeout and time zone, and change them for your session.
---

## What it is

The query engine has a few **parameters**: named settings your queries start
with. The **Admin Settings** page lists them:

| Parameter | What it sets |
| --- | --- |
| `TIMEZONE` | The time zone dates and times are shown in. |
| `QUERY_TAG` | A label recorded with each query. |
| `STATEMENT_TIMEOUT` | How long a statement may run, for example `30 SECONDS`. |
| `DATE_OUTPUT_FORMAT` | How dates are written in results. |
| `TIMESTAMP_OUTPUT_FORMAT` | How timestamps are written in results. |
| `BINARY_OUTPUT_FORMAT` | How binary values are written: `HEX`, `BASE64` or `UTF8`. |

A value can be set for the whole account, for one user, or for one session.
A session uses its own value first, then the user's, then the account's.

There are two tabs:

| Tab | Meaning |
| --- | --- |
| **Session** | The value each parameter has in a session of yours: what your queries use. An empty value means none is set. |
| **Global** | The account's values. The engine does not report them on their own yet, so this tab lists none and says so. |

## Before you start

- Reading the lists works for any signed-in user.

## Find a parameter

1. In the sidebar, under **Admin**, click **Admin Settings**.
2. Stay on the **Session** tab.
3. Type part of the name in **Search variables**, for example `timeout`.

Each row shows the parameter and the value your session has.

## Change a value for your session

1. Click the **...** button at the end of the parameter's row, then **Edit
   value**.
2. Type the new **Value**, for example `90 SECONDS` for `STATEMENT_TIMEOUT`,
   `Europe/Berlin` for `TIMEZONE`, or `BASE64` for `BINARY_OUTPUT_FORMAT`.
3. Click **Save for my session**. LakeSpace shows, for example,
   *STATEMENT_TIMEOUT updated*.

Leaving **Value** empty and saving removes your session's own value.

## Limits and errors

- **Session changes do not carry over.** LakeSpace opens a new session for
  each request, so a value set here does not reach your later queries, even
  though LakeSpace reports it as updated. In a worksheet,
  `ALTER SESSION SET STATEMENT_TIMEOUT = 90 SECONDS` changes the value for
  the statements that follow it in the same run.
- A name that is not one of the parameters above is refused: *Unknown
  parameter 'query_timeout': use one of TIMEZONE, QUERY_TAG, ...*.
- A value of the wrong kind is refused before it reaches the engine, for
  example *STATEMENT_TIMEOUT takes a duration such as 30 SECONDS*.
