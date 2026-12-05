---
title: Find your way around
description: Use the Home page, the sidebar, and your account menu to reach everything in LakeSpace.
---

## The Home page

**Home** is the first page after you sign in. It greets you and shows what
changed in your own work. Only you see your Home layout and your pins.

| Part | What it does |
| --- | --- |
| Figures | **Queries today** (the queries you ran), **Rows scanned** (rows your queries read; shown as a dash where the query engine does not report it), **Failed tasks** (failed runs of task graphs your role can see) and **AI tokens** (tokens Astro and your agents used for you), each against an earlier period. Each figure's **...** menu has **View queries**, a link to the matching monitoring page, **Add to a dashboard**, **Compare with** (**Yesterday** or **Same day last week**) and **Hide from Home**. **Add to a dashboard** puts the figure on the first page of a dashboard you can edit, as a text card with its value at that moment; the card does not update. |
| **Query volume** | Your queries per hour today, drawn against the same day last week. |
| **Pinned** | Files, dashboards, agents and semantic views you pinned. Each pin shows its kind and a count where there is one: a dashboard's widgets, the questions you asked an agent, or a semantic view's metrics. Click **+** to search for one and pin it; click a pinned item again in that list to unpin it. You can pin up to 12 items. An item you can no longer open drops off the list. |
| **Recent work** | Your saved files, notebooks and dashboards, newest first. **Queries** lists your recent query runs with the role each ran as, with failed runs marked; **Notebooks** and **Dashboards** show only those. Click a row to open it. |
| **Activity** | Recent role grants, model training and task runs. Security and user administrators see everyone's; other roles see their own. |
| **Astro suggestions** | Hidden at first. Example questions from the agents your role can use; click one to ask Astro. |

**Customize** opens **Customize Home**: switch each part on or off, drag a part
(or use the arrow keys on its handle) to reorder it, and pick the **Metric
period** (**Today**, **7 days** or **30 days**). **Reset to default** restores
the first layout; **Save** keeps your changes.

**New query** at the top of the page opens a menu: **SQL file**, **Notebook**,
**Dashboard**, **Task**, **Upload to a stage** and **Ask Astro**. **Dashboard**
opens the dashboards in Studio.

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

On a tablet-width window the sidebar is a strip of eight labelled items:
**Home**, **Workspaces**, **Explorer**, **Agents**, **Semantics**, **Monitor**,
**Govern**, and **Admin**. **Home** and **Workspaces** open their page; the
others open a menu of their pages. **Explorer** holds **Database Explorer**,
**Tasks**, and **Connections**; **Agents** holds **Studio** and the AI pages;
**Semantics** also holds the machine learning pages. **Docs** is in your
account menu.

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
