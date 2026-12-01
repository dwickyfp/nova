---
title: Find your way around
description: Use the Home page, the sidebar, and your account menu to reach everything in LakeSpace.
---

## The Home page

**Home** is the first page after you sign in. It greets you and shows your
own query activity, counted from the queries you ran:

| Part | What it does |
| --- | --- |
| Figures | **Queries today** against the same time yesterday, **Failed queries** since midnight, **Average run time** today, and **Queries this week** against the week before. Each figure's **...** menu has **View queries** and **Compare with** (**Yesterday** or **Same day last week**). |
| **Query volume** | Your queries per hour today, drawn against the same day last week. |
| **Quick actions** | **New SQL query**, **Upload files to stage**, **Browse databases**, and **Manage users**. |
| **Recent work** | Your saved files and notebooks, newest first. **Queries** lists your recent query runs, with failed runs marked; **Notebooks** shows only notebooks. Type in **Search work and docs** to filter the list and find matching documentation pages. Click a row to open it. |
| **Start with a template** | Ready-made examples with sample data. Click one to open it in a worksheet, then edit and run it. |

**New query** at the top of the page opens a menu: **SQL file**, **Dashboard**, **Task**
and **Upload to a stage**. **Dashboard** opens the dashboards in Studio.

## The sidebar

The sidebar on the left lists every area of LakeSpace:

- At the top, **Home** and **Studio**. **Studio** opens LakeStudio in a new
  browser tab so the page you were on stays open.
- Below them, the sections **Develop**, **AI**, **Semantics**,
  **Machine learning**, **Governance**, **Monitor**, and **Admin**. Click a
  section name to show or hide its pages. **Develop** and **AI** start open,
  and the section that holds the page you are on opens by itself.
- At the bottom, **Docs** opens this documentation in a new browser tab.

Click the panel button at the top (**Collapse sidebar**) to shrink the sidebar
to a narrow strip of icons, one per section; click a section icon to pick one
of its pages. **Expand sidebar** brings the names back.

See [Welcome to LakeSpace](/docs/getting-started/welcome#map-of-the-app) for
what each page is for, and how to reach **Stages** and **Functions**, which
have no sidebar item of their own.

## Your account menu

Click your name at the bottom of the sidebar. The menu shows your username
and your active role, and has these items:

| Item | What it does |
| --- | --- |
| **Switch role** | Work under another of your roles. See [Sign in and choose your role](/docs/getting-started/sign-in-and-roles). |
| **Appearance** | Choose **Light**, **Dark**, or **System** (follow your computer's setting). |
| **Docs** | Opens this documentation in a new browser tab. |
| **Settings** | Opens your profile. See [Your settings](/docs/administration/your-settings). |
| **Information** | Opens **Account details**. See below. |
| **Sign out** | Ends your session after you confirm. |

### Account details

**Information** opens a window with three tabs:

- **Account**: your **Login name**, **Active role**, **Available roles**, the
  **Console URL**, and the SQL engine and client protocol LakeSpace uses.
- **Connection**: the **Host** and **Port** to connect a MySQL-compatible SQL
  client (such as the `mysql` command-line tool or DBeaver) to LakeSpace. You sign in
  there with the same LakeSpace username and password.
- **SQL commands**: a ready-to-copy command for your terminal, and an example
  that reads a file from a stage.

Each value has a copy button next to it.
