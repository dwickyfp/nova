---
title: Audit trail
description: Find out who did what in LakeSpace, including sign-ins, queries, refused statements, and access changes.
---

## What it is

The **audit trail** is LakeSpace's record of what happened: every sign-in, every
SQL statement (including ones LakeSpace refused), every change to users, roles, and
data access, and actions in other areas such as tasks and notebooks. Each entry
says who did it, when, and whether it succeeded.

Secrets such as passwords are never written to the audit trail.

## Before you start

Reading the audit trail needs an administrator role, such as `ACCOUNTADMIN`.

## Open the audit trail

In the sidebar, under **Governance**, click **Audit**.

Each row shows:

| Column | Meaning |
| --- | --- |
| **Time** | When it happened: the time of day for today's events, otherwise the date. Point at it for the full time. |
| **User** | Who did it. |
| **Role** | The active role recorded for the event. |
| **Action** | The statement with its literals hidden, or the recorded action and object. |
| **Result** | The recorded outcome. A successful query shows **Succeeded** unless an explicit decision records more detail. |
| **Rows** | How many rows the event affected, when recorded. |

Open an event to see the session, source, client, duration and policy information available for that event. **Copy event ID** copies the identifier. **Check access** opens the [Data access](/docs/access-control/data-access) page. **Export** saves the displayed rows as CSV. Audit and its export hide statement literals. Your own Query History retains query values. Credentials are redacted throughout.

## Find an event

1. Open **Audit** to see the last 24 hours of events.
2. Choose **Allowed**, **Masked** or **Refused** to filter by the recorded decision. **Masked** requires evidence from that execution that a mask was applied. **All** also includes ordinary successes and failures.
3. Click **Period** to choose a preset or a custom date range.
4. Click **User**, select one or more people, agents or services, then **Apply**. The count beside each name is the number of matching events before the user filter.
5. Type in **Search SQL, user or object** to narrow the rows on the current
   page.

> **Note:** The search box filters only the page you are looking at. Use the
> filters first to narrow the whole history, then search.

## What access changes look like

Changes made on the Users, Roles, and Data Access pages, or with security SQL,
appear as `security_admin` events. For example, after the steps in
[Data access](/docs/access-control/data-access):

| Action | Object |
| --- | --- |
| `CREATE_ROLE` | `DOCS_QA_ACL_TEMP` |
| `GRANT_ROLE` | `DOCS_QA_ACL_VIEWER:docs_qa_acl_user` |
| `REVOKE_ROLE` | `DOCS_QA_ACL_VIEWER:docs_qa_acl_user` |
| `GRANT_ACCESS` | the table access rule for the role |
| `PUT_DATA_SCOPE` | the row limit rule |
| `PUT_MASK` | the hidden column rule |
| `DROP_ROLE` | `DOCS_QA_ACL_TEMP` |

## Refused statements are recorded too

Events with an explicit denial appear as **Refused**. An execution error without a recorded denial appears as **Failed**. The event drawer shows the recorded decision details when available.

The event drawer shows the client category recorded at the time of the request. It also shows a refusal reason when the authority supplied one. Older events and missing reasons show **Not recorded**.
