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
| **Event** | The kind of event, such as `query`, `login`, or `security_admin`. |
| **Action** | What they did, such as `execute`, `LOGIN`, `GRANT_ROLE`, or `PUT_MASK`, and the object it touched. |
| **Result** | **Success**, or **Error** with the reason. |
| **Duration** and **Rows** | For queries: how long it took and how many rows it touched. |

Click a row to open the event beside the list. It shows the error, if any,
then **User**, **Event**, **Object**, **Database**, **IP address**,
**Session**, **Event ID**, **Result**, **Rows**, and **Took**, and the
**Statement** that ran. **Copy event ID** copies the ID; **Check access** opens
the [Data access](/docs/access-control/data-access) page. The list stays usable
while the event is open. **Export** saves the rows on screen as a CSV file.

## Find an event

1. Click **Event** and choose **query**, **workspace**, **login**, or
   **security_admin** (changes to users, roles, and data access), then **Apply**.
2. Choose **Succeeded** or **Failed** to show only those events; **All** shows both.
3. Click **Period** and choose a range such as **Last 24 hours** or **Last 7
   days**, or pick a start and end day on the calendar (**Custom range**), then
   **Apply**. Times are in your browser's time zone. Click **×** on the chip to
   clear it.
4. Click **User**, choose one person, then **Apply**.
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

A statement LakeSpace refuses before it reaches the engine still leaves an `ERROR`
entry. For example, `DROP ROLE ACCOUNTADMIN` appears with the message
*ACCOUNTADMIN role cannot be dropped*. Queries refused for missing permissions
appear with the engine's *Access denied* message.
