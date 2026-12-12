---
title: Find your way around
description: Use the Home page, the sidebar, and your account menu to reach everything in LakeSpace.
---

## The Home page

**Home** is the first page after you sign in. It greets you and shows what
changed in your own work. Only you see your Home layout and your pins.

| Part | What it does |
| --- | --- |
| Figures | **Queries today** (the queries you ran), **Rows scanned** (rows your queries read; shown as a dash marked **Not recorded** where the query engine does not report it), **Failed tasks** (failed runs of task graphs your role can see) and **AI tokens** (tokens Astro and your agents used for you), each against an earlier period. Each figure's **...** menu has **View queries**, a link to the matching monitoring page, **Add to a dashboard**, **Compare with** (**Yesterday** or **Same day last week**) and **Hide from Home**. **Add to a dashboard** puts the figure on the first page of a dashboard you can edit, as a text card with its value at that moment; the card does not update. |
| **Query volume** | Your queries per hour today, drawn against the same day last week. |
| **Pinned** | Files, dashboards, agents and semantic views you pinned. Each pin shows its kind and a count where there is one: a dashboard's widgets, the questions you asked an agent, or a semantic view's metrics. Click **+** to search for one and pin it; click a pinned item again in that list to unpin it. You can pin up to 12 items. An item you can no longer open drops off the list. |
| **Recent work** | Your saved files, notebooks and dashboards, newest first. **Queries** lists your recent query runs with the role each ran as, with failed runs marked; **Notebooks** and **Dashboards** show only those. Click a row to open it. |
| **Activity** | Recent role grants, model training and task runs. Security and user administrators see everyone's; other roles see their own. |
| **Astro suggestions** | Hidden at first. Example questions from the agents your role can use; click one to ask Astro. |

If a part cannot load, it says so and offers **Try again**; nothing you saved
is lost.

**Customize** opens **Customize Home**: switch each part on or off, drag a part
(or use the arrow keys on its handle) to reorder it, and pick the **Metric
period** (**Today**, **7 days** or **30 days**). **Reset to default** restores
the first layout; **Save** keeps your changes.

**New query** at the top of the page opens a menu: **SQL file**, **Notebook**,
**Dashboard**, **Task**, **Upload to a stage** and **Ask Astro**. **Dashboard**
opens the dashboards in Studio.

On a phone, Home shows a large **Home** title with your greeting and active
role. When you scroll, the title shrinks into a bar at the top of the screen.
**Recent work** is a list of your four latest items with **View all**, which
opens Workspaces. Swipe the type tabs to reach **Agents**, the agents you can
open in Studio, most recently changed first; tap one to open it. For roles
that see everyone's activity, **Activity** has **View audit**, which opens the
audit log.

On a tablet-width window, **Recent work** shows your four latest items without
the type tabs, and **Tasks today** appears under it: the tasks your role can
see that ran today, with their schedule, last run time and result, and a count
of today's runs and failures. Click a task to open it in **Tasks**.

## The sidebar

The sidebar on the left lists every area of LakeSpace:

- At the top, **Home** and **Studio**. **Studio** opens LakeStudio in a new
  browser tab so the page you were on stays open.
- Below them, the sections **Develop**, **AI**, **Semantics**,
  **Machine learning**, **Governance**, **Monitor**, and **Admin**. Click a
  section name to show or hide its pages. **Develop** and **AI** start open,
  and the section that holds the page you are on opens by itself.
- At the bottom, **Docs** opens this documentation in a new browser tab.

Your role decides which sections you see. **Governance** and **Admin** show
only while your active role is an administration role, such as
`ACCOUNTADMIN`, `SECURITYADMIN` or `OPS_ADMIN`; with any other role they are not drawn at
all. Switching role updates the sidebar.

To hide more for yourself, right-click the sidebar and choose **Customize
sidebar**, or search for **Customize sidebar** in the search menu (see
[Search](#search)). Switch a section off, or click a page to hide it (the eye closes),
and drag a section by its handle (or use the arrow keys on the handle) to
change the order. **Cluster Monitor** and **Production Health** cannot be
hidden, so they are not listed. Sections your role cannot use are listed last as **Not
available to** your role. **Reset to default** shows everything your role can
use again; **Save** keeps your changes. Hiding a page only tidies your sidebar:
it does not change what you can open.

Click the panel button at the top (**Collapse sidebar**) to shrink the sidebar
to a narrow strip of icons, one per section; click a section icon to pick one
of its pages. **Expand sidebar** brings the names back.

On a tablet-width window the sidebar is a strip of eight labelled items:
**Home**, **Workspaces**, **Explorer**, **Agents**, **Semantics**, **Monitor**,
**Govern**, and **Admin**. **Home** and **Workspaces** open their page; the
others open a menu of their pages. **Explorer** holds **Database Explorer**,
**Tasks**, and **Connections**; **Agents** holds **Studio** and the AI pages;
**Semantics** also holds the machine learning pages. **Govern** and **Admin**
appear only for an administration role, and an item whose pages you all hid
is left out. **Docs** is in your account menu.

On a phone, tabs along the bottom of the screen take you to **Home**,
**Data**, **Monitor**, **Astro** and **Menu**. **Menu** opens a page with your
name, when you signed in, and your active role. Tap the role to open **Switch
role**: your first six roles are listed with the description an administrator
gave each, and you can search for the others. Below that are the pages of your
first sidebar section, then **More sections** (tap one to see its pages),
**Docs** and **Sign out**. Sections you hid or your role cannot use are left
out here too.

See [Welcome to LakeSpace](/docs/getting-started/welcome#map-of-the-app) for
what each page is for, and how to reach **Stages** and **Functions**, which
have no sidebar item of their own.

## Astro, the assistant

**Astro** in the top bar (on a phone, the **Astro** tab) opens the assistant
beside the page. It answers as your active role and sees the page or file you
have open.

Astro asks before it runs a query. Each new chat starts at **Need approval**:
a query card waits for **Allow** or **Deny**. To let read-only queries run
without asking in one chat, choose **Always allow read-only** from the shield
next to the model picker. Changes to data, your role or a file always ask. See
[When Astro asks for approval](/docs/sql/sql-workspace#when-astro-asks-for-approval).

## Notifications

Click the bell at the top of the page (on a phone, at the top of the screen) to
see what happened to your work:

- a task graph run that failed in the last 7 days, when it ran as one of your
  roles. **View run** opens the task; **Retry** starts it again.
- a workspace someone shared with you, or a change to your access, in the
  last 30 days, and an agent someone gave you.
- a monitor alert you own, raised in the last 7 days and still open, for your
  active role.
- one of your roles granted to you or removed from you by an administrator in
  the last 30 days.
- a Studio chat you started that failed or was stopped in the last 7 days, or
  that finished after running for a minute or longer.
- a dashboard comment by someone else in the last 30 days that mentions you as
  **@** followed by your username, on a dashboard you can view in your active
  role.
- an Autopilot suggestion an administrator sent you in the last 30 days,
  because it would change a query you run. If your active role can open
  **Queries**, **View suggestion** opens it on the **Autopilot** tab.

Unread items carry a dot. Click an item to mark it read, or click **Mark all as
read**. Choose **All**, **Unread** or **Mentions** to filter the list; items
from today are listed under **Today**, older ones under **Earlier**. **View all
notifications** shows the whole list, and the settings button opens your
settings. You see only events about yourself, your roles and what you can
open; another person's alerts, chats, role changes and mentions never appear.

## Search

Click **Search** at the top of the page, or press ⌘K (Ctrl K on Windows and
Linux), and type at least two letters. The results are:

- **Tables**: tables, views and materialized views whose name matches, from
  the databases your active role can see in Database Explorer. Choose one to
  open it in **Database Explorer**.
- **Files**: your own workspace files whose name matches. Choose one to open it.
- the pages and settings that match, including **Customize sidebar** and
  **Connection details**.
- **Actions**: **Ask Astro about** what you typed starts a new Astro chat about
  the first table found. When a table, view or materialized view matches,
  **New query on** that table creates a SQL file that reads it and opens it;
  pages and settings never offer it. Hold ⌥ (Alt) and press **N** or **Q** to
  run them from the keyboard.

Use the arrow keys to move and Enter to open. ⌘Enter (Ctrl+Enter) opens a
table, file or page in a new browser tab. Tables and files you cannot open
never appear.

## Your account menu

Click your name at the bottom of the sidebar. The menu shows your username
and your active role, and has these items:

| Item | What it does |
| --- | --- |
| **Switch role** | Work under another of your roles. See [Sign in and choose your role](/docs/getting-started/sign-in-and-roles). ⌥⌘R (Ctrl+Alt+R on Windows and Linux) opens the role list in the top bar from any page. |
| **Appearance** | Choose **Light**, **Dark**, or **System** (follow your computer's setting). |
| **Docs** | Opens this documentation in a new browser tab. |
| **Settings** | Opens your profile. See [Your settings](/docs/administration/your-settings). |
| **Sign out** | Ends your session after you confirm. |

### Account details

Search for **Connection details** in the search menu (see [Search](#search))
to open **Account details**, a window with three tabs:

- **Account**: your **Login name**, **Active role**, **Available roles**, the
  **Console URL**, and the SQL engine and client protocol LakeSpace uses.
- **Connection**: the **Host** and **Port** to connect a MySQL-compatible SQL
  client (such as the `mysql` command-line tool or DBeaver) to LakeSpace. You sign in
  there with the same LakeSpace username and password.
- **SQL commands**: a ready-to-copy command for your terminal, and an example
  that reads a file from a stage.

Each value has a copy button next to it.
