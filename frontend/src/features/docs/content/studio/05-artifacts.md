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

### Ask Astro to change the open artifact

While an artifact is open beside the chat, the message box says **Reply to
Astro, or select something in the artifact**, and a chip above it names the
artifact. Ask for the change in your own words, for example "Add a margin
column" or "Make the intro shorter". Astro reads the artifact first, then
writes its changes into it as changes for you to review (see
[Review Astro's changes](#review-astros-changes)). The answer shows the
artifact's card with how many changes wait, for example "Sheet · v5 · 3 to
review".

Astro can also make a new doc or sheet when you ask for one, for example
"Put these figures in a sheet". The new artifact is listed in **Artifacts**
and linked to the chat.

While Astro reads or changes the artifact, a bar in the panel shows what it is
doing. Click **Stop** to stop the answer; changes already written stay for you
to review.

## Draw on a whiteboard

A whiteboard opens with a row of tools at the top of the board. Pick
**Rectangle**, **Ellipse**, **Decision** or **Sticky note** and click the
board to place one, or drag to give it a size. Pick **Arrow**, **Line** or
**Pen** and drag to draw. An arrow that starts or ends on a shape stays
attached when you move the shape. Double-click a shape to type in it.

- **Select** picks shapes. Drag to move them, or drag over empty board to
  pick several.
- **Pan** moves the board. **Zoom out** and **Zoom in** are at the bottom left.
- **Eraser** removes the shape you click.
- **Lock the board** stops anyone from changing it until it is unlocked.
- **Ask Astro for an image** asks Astro about the shapes you picked.

While Astro draws, its pointer and the line it is drawing show in lake blue.
Shapes it changed are outlined with a dashed line until you accept or reject
the change.

## Design a chart

A chart opens in the chart designer. **Fields** on the left lists the
dimensions and measures of the chart's data. Drag a field onto **X**, **Y**,
**Color**, **Size** or **Filter**, or click it and choose a shelf. Click a
chip on a shelf to remove it. Pick the chart type under **Mark**.

The preview reads the data with your active role, so it shows only the rows
that role can read. When Astro changes a shelf, the old field is struck
through, the new one is marked, and the shelf has its own **Accept** and
reject buttons. The preview already includes Astro's pending changes.
**New calculation** and **Add to Dataviz** open the box that asks Astro, with
the chart named.

## Ask Astro about part of an artifact

1. Drag a box over the part you want to change, or right-click it and choose
   **Ask Astro about this…**.
2. A box opens under the marked area, which is named on a chip (for example
   "Cells B4:E9"). Everything outside the area fades, because Astro changes
   only what is inside it.
3. Type what you want, or click **Rewrite**, **Restyle**, **Explain** or **Fix
   numbers**. Type **@** to mention Astro, a semantic view or one of its
   metrics, or a file from **My files**; type in **Mention** to narrow the
   list. Tables are not listed: mention a semantic view instead.
4. Click **Send**. Your request appears in the message box of the chat beside
   the artifact, and the area is named on a chip above it. The message box
   asks **What should change in this range?** (or text, selection or area).
   Check the request and send it. Astro changes only what is inside the area.
   On the full-width page, a new chat opens beside the artifact with the
   request ready.

In a sheet, the right-click menu also holds the usual cell commands:
**Cut**, **Copy**, **Paste**, **Insert rows above**, **Insert columns left**,
**Clear contents**, **Delete rows**, **Add comment**, **Format cells…** (moves
to the number formats in the toolbar) and **Chart this range** (asks Astro for
a chart). The menu names the count and rows, for example **Insert 7 rows
above** or **Delete rows 7–13**. Inserting or deleting moves the cells,
formulas, totals, rules and comments below with them; a reference to a deleted
cell shows **#REF!**. Rows that come from data keep their shape, so you can't
insert or delete rows inside them. With view access, only **Copy** and **Chart
this range** are available.

Selecting cells, text or shapes in the open artifact also puts them on the
chip. To ask about the whole artifact again, click **Remove** (the X) on the
chip.

## Review Astro's changes

Astro's edits arrive as changes you can check before keeping them. While any
wait, a bar at the bottom of the artifact says how many. Use its arrows to
step through them, or click **Accept all** or **Reject all**.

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

## On a tablet or phone

On a tablet, an artifact you open from a chat appears beside the chat. A
sheet shows as a read-only table there; tap a row to ask about it, or tap
**Full screen** to edit. **Close artifact** hides it again.

On a phone, open **More** and tap **Artifacts**. The back arrow at the top
returns to **More**. An artifact opens full screen, and a sheet reads as a
table: its first column stays in place while you swipe the grid sideways for
the other columns.

To ask Astro about some rows of a sheet on a phone:

1. Touch and hold a row until it is marked, then drag up or down to mark more
   rows. Lift your finger.
2. Tap **Ask Astro** above the marked rows. **Copy** copies them instead,
   and **Comment** leaves a note on them for the people who share the sheet.
3. In **Ask Astro about this area**, type what should change or tap
   **Rewrite**, **Restyle**, **Explain** or **Fix numbers**, then tap
   **Send**. Astro changes only the marked rows, and you review the change
   before it is kept.

**Share** opens as a sheet from the bottom of the screen, with the same
choices as on a computer.

## Edit with AI

On the full-width page, click **Edit with AI**. On a phone, the button is at
the bottom of the artifact. A new chat opens with the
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
- From the chat, Astro changes the cells of a sheet, the paragraphs of a doc
  and the text on a deck's slides. Change canvases, whiteboards, charts and
  slide layouts in their editor. Astro makes new docs and sheets only.
- Astro proposes changes only to artifacts you can edit. On an artifact shared
  with you to view, it explains the change instead.
