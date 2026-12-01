---
title: Welcome to LakeSpace
description: Learn what LakeSpace is, what each part of the app is for, and where to start.
---

## What LakeSpace is

LakeSpace is one place to store, query, understand, and act on your organization's
data. You can:

- ask questions with SQL in a worksheet, or in plain language with LakeStudio;
- load files and connect other databases;
- describe what your data means for the business (semantic views and the
  business ontology), so people and AI agents use the same definitions;
- run work on a schedule with tasks;
- control exactly who may see which data, down to single rows and columns.

Every query, whether you type it or an AI agent writes it for you, runs with
**your** permissions. LakeSpace never borrows someone else's access to answer you.

## Words you will see everywhere

| Word | Meaning |
| --- | --- |
| User | A person who signs in to LakeSpace with a username and password. |
| Role | A named group of permissions, such as "Sales Jakarta". People get data through roles. |
| Active role | The one role you are working under right now. What you can see depends on it. |
| Database | A container for tables. A table holds rows and columns of data. |
| Worksheet | A page where you write and run SQL. |
| Stage | A named folder of files that LakeSpace can read. |

Read [Access control concepts](/docs/access-control/concepts) for more on users
and roles.

## Map of the app

The sidebar on the left is grouped like this. Click a section name to open or
close it. Every page still checks your active role, so a page can be empty or
refuse an action when your role is not allowed to use it.

| Section | Items | What you do there |
| --- | --- | --- |
| (top) | **Home** | Start a query, reopen recent work, open a starter template. |
| | **Studio** | Ask questions in plain language in LakeStudio, and build dashboards in its **Dataviz** tab. It opens in a new browser tab. |
| Develop | **Workspaces** | Write and run SQL and notebooks. |
| | **Database Explorer** | Browse databases, tables, views, columns, stages, and functions. |
| | **Tasks** | Run SQL or Python on a schedule or when data changes. |
| | **Connections** | Connect other databases and Kafka, and turn them into catalogs. |
| AI | **Agents**, **Skills**, **Tools**, **AI Search** | Set up the agents that answer in LakeStudio and what they may use, and build search indexes over text columns. |
| Semantics | **Semantic Views**, **Business Ontology** | Define business measures and the shared words agents use. |
| Machine learning | **Entities**, **Feature Store**, **ML Models** | Prepare features and train and use models. |
| Governance | **Users**, **Roles**, **Data Access**, **Audit** | Manage who can sign in, what each role may see, and review what happened. |
| Monitor | **Queries**, **Data Loads**, **AI Monitoring**, **Cluster Monitor**, **Production Health** | Follow queries, data loads, AI usage, the cluster, and its health. |
| Admin | **AI Providers**, **Admin Settings**, **Migration** | Connect AI model providers, change engine settings, and move data in from another system. |
| (bottom) | **Docs** | Open this documentation in a new browser tab. |

**Stages** and **Functions** have no item of their own in the sidebar. Open
**Database Explorer** and expand a database: its **Stages** and **Functions**
groups are listed with its other objects. The full stages page also opens from
**Home** (**New query** > **Upload to a stage**), and the full functions page
opens when you go to `/functions` in the address bar. See
[Stages](/docs/data/stages) and
[User-defined functions](/docs/sql/user-defined-functions).

Your own account menu sits at the bottom of the sidebar. See
[Find your way around](/docs/getting-started/navigating).

## Where to start

1. [Sign in and choose your role](/docs/getting-started/sign-in-and-roles).
2. On **Home**, click **New query** and choose **SQL file** to open a worksheet, or pick a starter
   template under **Start with a template**.
3. If you are an administrator, create users and roles next:
   [Users](/docs/access-control/users), [Roles](/docs/access-control/roles),
   and [Data access](/docs/access-control/data-access).
