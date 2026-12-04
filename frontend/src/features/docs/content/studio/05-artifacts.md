---
title: Artifacts
description: Open, edit, review and share the sheets, docs, slides and boards you make with Astro.
---

## What it is

An **artifact** is a piece of work Astro makes with you in a chat: a sheet, a
doc, a slide deck, a canvas, a whiteboard or a chart. Artifacts are kept, so
you can come back to them, change them yourself or with Astro, and share them.

Numbers in an artifact come from queries that run with the **active role** of
the person looking at it. Sharing an artifact never gives anyone more data
access: a colleague who opens your sheet sees only the rows their own role may
read.

## Open your artifacts

1. In LakeStudio's left sidebar, click **Artifacts**.
2. Pick a type (**All**, **Sheets**, **Docs**, **Slides**, **Canvas**,
   **Whiteboards** or **Charts**), or type in **Search artifacts**.
3. Choose **Everyone** to see artifacts shared with you as well as your own, or
   **Mine** for only your own. Sort by **Last edited** or **Title**.
4. Click a card to open the artifact at full width.

To start an empty one, click **New artifact** at the top right and choose a
type.

## Artifacts in a chat

When Astro makes or changes an artifact in a chat, the answer shows a small
card with its name and type. Click **Open** on the card: the artifact opens in
a panel beside the chat, and the card is outlined while it is open.

In the panel header:

- **Open full width** opens the artifact on its own page.
- **Share** opens the sharing dialog.
- **More actions** has **Version history**, **Review changes** and **Mark an
  area for Astro**.
- **Close artifact** closes the panel. The chat stays as it was.

While Astro is working on the artifact, a bar shows what it is doing. Click
**Stop** to stop it. When it finishes, **Undo all** puts back the version from
before Astro started.

## Ask Astro about part of an artifact

1. Drag a box over the part you want to change, or right-click it and choose
   **Ask Astro about this…**.
2. A box opens under the marked area, which is named on a chip (for example
   "Cells B4:E9"). Everything outside the area fades, because Astro changes
   only what is inside it.
3. Type what you want, or click **Rewrite**, **Restyle**, **Explain** or **Fix
   numbers**. Type **@** to mention Astro, an agent or a semantic view. Tables
   are not listed: mention a semantic view instead.
4. Click **Send**. Your request, with the area named, appears in the message
   box of the chat beside the artifact. Check it and send it. On the
   full-width page, a new chat opens beside the artifact with the request
   ready.

## Review Astro's changes

Astro's edits arrive as changes you can check before keeping them.

1. Open **More actions** and choose **Review changes**.
2. For each change, click **Accept** or **Reject**. **Show in** jumps to where
   the change is.
3. Use **Accept rest** or **Reject rest** to finish the remaining changes at
   once.

Rejecting a change puts back exactly what was there before it.

## Version history

1. Open **More actions** and choose **Version history**.
2. Filter by **All**, **Astro** or **People**, and click a version to view it.
3. Click **Restore** to make that version the latest one, or **Back to latest**
   to return without changing anything. Restoring adds a new version; nothing
   is deleted.

## Share an artifact

1. Click **Share**.
2. In **Add people or roles**, type a person's name or a role name, choose the
   access (**Can view** or **Can edit**), and click **Invite**. A role gives
   access to everyone while that role is their active role.
3. Under **General access**, choose **Restricted** (only the people and roles
   listed) or **Anyone in your organization with the link**.
4. Click **Copy link** to copy the address, then **Done**.

When someone asks for edit access, the request appears in the dialog. Click
**Allow edit** or **Decline**.

If you can only view an artifact, the full-width page says so and shows
**Request edit access**. The owner sees your request the next time they open
**Share**.

## Edit with AI

On the full-width page, click **Edit with AI**. A new chat opens with the
artifact beside it and already mentioned, so you can describe the change.

## Dashboards

**Dashboards** in the left sidebar lists the native dashboards you can open. It
is the same list and editor as the [Dataviz](/docs/dataviz/what-is-dataviz)
tab. Use **Search dashboards** to narrow the list, and click a dashboard to
open it. To build one, see [Build a native dashboard](/docs/dataviz/native-dashboards).

## Limits

- An artifact you edit at the same time as someone else saves only if nobody
  saved in between. If someone did, LakeStudio shows their version and asks you
  to make your change again.
- Artifacts shared with you by name or role are not listed under **Everyone**
  yet. Open them from the link the owner sends you.
- Charts and dashboards saved by the earlier BI tool are no longer available.
