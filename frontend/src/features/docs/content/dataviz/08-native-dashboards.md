---
title: Build a native dashboard
description: Create a dashboard, add a dataset, build charts and filters, arrange them, publish, and work on it with Astro.
---

## What it is

A **native dashboard** is a LakeSpace dashboard made of charts, KPIs, tables and
text placed on a page. Every chart reads a **dataset** of the dashboard
and runs its query with your sign-in and active role, so row filters and
masks apply exactly as they do in a SQL worksheet. Each saved change becomes a
new revision; viewers only see what you publish.

## Before you start

- Open LakeStudio and click **Dataviz**.
- To add a dataset, your active role needs permission to read the table or
  view you choose. See [Who sees what](/docs/dataviz/who-sees-what).

## Create a dashboard

The **Dashboards** list shows every dashboard you can open as a card with its
status (**Published** or **Draft**), its workspace, **Can edit** or **View only**,
its owner and when it was last edited. Search by name, choose **All**,
**Shared with me** or **Drafts**, and narrow the list with **Space** and
**Owner**.

Click the star on a card, or in an open dashboard's header, to add it to your
**Favorites**. Favorites appear above **All dashboards**, newest first, and only
you see them. Click the star again, or choose **Remove from favorites** in the
card's **…** menu, to take it off. Starring never changes who can open a
dashboard: if your role loses access, it no longer appears.

On a phone, the list shows one row per dashboard. Tap the search button at the
top to search, or the plus button to create a dashboard. **All**, **Shared**
and **Drafts** pick what is listed, and a starred dashboard is listed once,
under **Favorites**.

An open dashboard's header shows when its data was last read (**data as of**)
and, for people who manage sharing, how many roles it is shared with. The bar
at the top of the page names the dashboard, and adds **Edit** while you edit
it. While you edit, the header leaves out **Download** and **Refresh data**.

On a phone, the header keeps **Share** and puts the other actions, such as
**Filters**, **Refresh data**, **Comments**, **Selection and bookmarks** and
**Add to favorites**, in the **…** menu. The pages are tabs above the filters.

On a tablet, an open dashboard has no header row of its own. The bar at the
top of the screen names it and holds **Filters**, the favourite star,
**Share** and **More actions**. **More actions** has **Edit**, **Ask Astro**,
**Back to dashboards** and the other reading actions. Filters open in a pane
beside the dashboard. While you edit, the dashboard header comes back.

1. Click **New dashboard**.
2. Type a **Name**, choose a **Workspace**, and click **Create dashboard**.
   Personal dashboards stay private; dashboards in a shared workspace can be
   shared.
3. The editor opens on the **Canvas** tab.

## Delete a dashboard

Only a dashboard's owner can delete it; the **Delete** action is not shown to
anyone else, including people who can edit it.

1. On the **Dashboards** list, open the dashboard card's **…** menu and choose
   **Delete**. In an open dashboard on a phone or a tablet, **Delete** is at the
   bottom of the **…** (**More actions**) menu.
2. Read the confirmation and click **Delete dashboard**, or **Cancel** to keep
   it.

The dashboard, its pages and its published version are removed for everyone
who could open it. The charts and datasets it used stay. Deleting cannot be
undone and is recorded in [Audit](/docs/access-control/audit). After a delete
from an open dashboard, LakeSpace returns to the **Dashboards** list.

If someone changed the dashboard since you opened it, LakeSpace says *This
dashboard changed since you opened it* and keeps it; reload it and try again.

## Add a dataset

1. Click the **Data** tab, then **Add dataset** and **New dataset**.
2. Type a **Dataset name**, choose a **Database** and a **Table or view**, and
   click **Inspect columns**. LakeSpace lists the fields and their types without
   reading any rows.
3. Click **Save dataset**. Click **Run preview** to look at a few rows.

You can also build a dataset from a SQL query, with named parameters. See
[SQL dataset parameters](/docs/dataviz/native-documents#sql-dataset-parameters).

## Add charts

1. Go back to **Canvas** and click **Edit**. The page grid and the toolbar
   appear.
2. Click **Chart**, **KPI** or **Table**. The chart panel opens on the right
   with a live preview of the new chart. To choose where it goes, drag the button onto the page
   instead: an outline shows the space it will take, and the chart is placed
   there when you add it. **Text** can be dragged the same way.
3. On **Build**, pick a **Visual type** (KPI, Bar,
   Line, Area, Combo, Pie, Funnel, Table, Pivot, Scatter, Heatmap,
   Treemap, Flow, Histogram, Gauge or Map), and choose the fields. Click **Add field**
   or **Add value** to fill a slot. On a wide screen, the **Data** list beside
   the panel shows the dataset's **Measures** and **Dimensions**, each with an
   icon for what it holds (a city, a region, a store, people, products or a
   date). Click one to put it in the next free slot, or drag it onto a slot:
   while you drag, each slot it fits says **Drop** and the field's name. A date field shows its grain inside the slot:
   day, week, month, quarter or year. A value shows how it is added up inside
   its slot: Sum, Average, Minimum, Maximum, Count or Distinct count.
   **Tooltips** adds values that show only when someone points at the chart,
   for example the number of orders beside a revenue bar.
4. On **Format**, type a **Chart name** and choose the legend, data labels,
   **Colours** and **Number format**. A chart you don't name is called after
   its fields, for example **Net revenue by city**.
5. Click **Add to dashboard**. The chart is placed in the first free space.

To change a chart already on the page, open its **⋯** menu and click **Edit
chart**. There is no Save button: the chart saves itself when you stop typing
for a moment, when you close the panel and when you open another chart, so
each burst of changes becomes one version you can undo. Press Escape to close
the panel. **Change visual** in the same menu switches the chart to any visual,
including **Bar list**, which is not among the tiles on **Build**.

### Calculated fields

A calculated field is a value worked out from other fields, such as the
average basket for members only. It belongs to this dashboard, and every chart
on the dashboard can use it.

1. With the chart panel open on a wide screen, click the function button
   beside **Data**, or click **Calculated field** in the toolbar while you
   edit, which starts with the dashboard's first dataset. **New calculated
   field** opens.
2. Type a **Name** (letters, digits and underscores, for example
   `avg_basket_members`) and choose a **Format**: **Number**, **Currency** or
   **Percent**.
3. On **Formula**, write the formula. Put field names in square brackets, for
   example `SUM([net_revenue]) / COUNTD([order_id])`. As you type, a list
   suggests functions, or fields inside `[`; press Tab or Enter to insert the
   highlighted one, and Escape to close the list. The pills under the box
   insert common functions.
4. The line under the box says **Valid · returns Number** once the formula
   works, or what is still missing, for example **Incomplete · COUNTD needs an
   expression**. **Preview** lists the first three values the field will be
   shown by, for example three cities, and fills in their results once the
   formula is valid. Beside a valid formula, the line also shows the total
   over all the rows you may read. When the dataset has a date, the preview
   and the total cover the last 30 days of its first date field, and the line
   says so. If you click **Add field** before the formula
   is complete, the box that needs work is selected instead.
5. Click **Add field**. The field appears under **Calculated** in the **Data**
   list, and you can put it in a slot like any other value. A formula that adds
   up on its own shows **Calculated** in its slot instead of Sum or Average.

On **Describe it**, write what you want in plain words and click **Write
formula**. Astro writes a formula from the dataset's fields and explains what
it assumed. **Use formula** keeps it, **Edit formula** opens it on
**Formula**, and **Try again** asks for another one. Astro only writes the
formula; it is checked the same way as one you type, and the total beside it
says which rows it covers, for example **Rp 191,280 for all members, last 30
days**.

The formula runs as your role, so row filters and masks still apply. Each
viewer sees the result for the rows they may read.

### Show a value as a calculation

For a bar, line, area, combo, pie, funnel or table chart, the **Table
calculation** choice at the end of **Build** applies to the chart's values:
**None** (the default), **Running total**, **Percent of total**, **Difference
from previous**, **Percent difference from previous**, **Rank**, **Dense rank**
or **Moving average** (choose how many rows it averages).

### Change a value's aggregation, mark or axis

Each value in **Build** shows its aggregation, for example **Sum**. Click it to
choose another aggregation or to **Remove** the value. In a combo chart the
values are listed under **Bars** and **Line**; the same menu moves a value to
**Bars**, **Line** or **Area** and to the **Left axis** or **Right axis**.
**Layout and order** on **Format** holds the orientation, stacking, sort order
and row limit.

- The calculation runs over the rows the chart shows, after your role's data
  access and the filters, so it never adds data you cannot read.
- It goes along the first field you group by, in ascending order, and starts
  again for each series or other grouping. For example, a running total of
  revenue by month split by region adds up each region's months separately.
- Percent of total divides by the total of the rows shown in that series; it is
  labelled **(%)**.
- Equal values share a rank: **Rank** gives 1, 1, 3 and **Dense rank** gives
  1, 1, 2, with the highest value ranked first.
- A moving average uses the previous rows in order, not calendar days, so a
  month with no data is skipped rather than counted as zero.
- A missing value stays empty. Tables and pivots show no total for a
  calculated value, since adding up running totals or ranks means nothing.

A few rules apply to every chart:

- On a line, area or bar chart over dates, every period between the first and
  the last one is on the axis. A month with no data is a gap in the line,
  rather than disappearing, unless the chart is set to show missing values as
  zero. A chart sorted by its value keeps that order instead.
- When a chart is split by a field, each value keeps its own colour. Filtering
  out **North** does not repaint **West**.
- A KPI with nothing to show for the current filters says **No data for the
  current filters** under its dash.
- A KPI shows large values in short form, such as **Rp 48.2B** or **1.26M**,
  from 10,000 up. Point at it to see the full value; screen readers read the
  full value.
- A KPI with a comparison value shows the change under the value, such as
  **+6.4%**, with an arrow. A percentage KPI states the change in points, such
  as **+0.8 pt**. A rise is green and a fall is red, unless the KPI is one where
  lower is better, such as a refund rate; then a rise is red.
- A KPI with a trend field draws a small line of the same value over that
  field, oldest first, beside the change.
- When a chart has more than one series, its legend sits in the card's title
  row, to the right of the title, as small square swatches. Click an entry to
  select that series.
- A pie or funnel shows the values with the largest totals, up to the number
  in **Show the top** under **Slices** (12 unless you change it). On a pie of
  a Sum or Count, **Combine the rest into Other** (on for new pies) adds one
  **Other** slice worth exactly what was left out, so the percentages are
  shares of the real total. Otherwise the chart says **Showing the top 12
  only.** and shows no percentages, because it does not have the whole.
  Clicking **Other** filters nothing.

Downloads, printed reports and scheduled files show the same calculated values.

### Tables

A **Table** shows 100 rows at a time. When there are more rows, a label such as
**Rows 101–200** and two arrows, **Previous page** and **Next page**, appear
under the table. Each page is read when you open it, so a long table loads
quickly, and a page you already opened shows again without waiting.

- Click a column heading to sort by it; click it again to reverse the order.
  Sorting starts again at the first page.
- Rows with the same value keep a fixed order, so moving between pages never
  shows a row twice or skips one.
- The table pages through rows up to the chart's **Row limit**. A note under
  the table says when more rows exist beyond it.
- With **Show a total row**, the total covers every row that matches the
  filters, not only the page on screen.
- A table with a **Table calculation** reads all its rows at once, up to the
  row limit, because the calculation needs every row.

- A change column, such as a **Difference from previous** calculation or a
  value with green and red **Highlight when** rules on the value, shows a
  plus or minus sign and is coloured green for a rise and red for a fall.
- Click a row to narrow the other charts to it, like clicking a bar. The rows
  it leaves out are greyed.

### Bar lists

A **Bar list** ranks one field by one value, largest first, as rows of a name,
a thin bar and the value, for example refund reasons by share. Each bar is
scaled to the largest value. Click a row to narrow the other charts to it; the
other rows are greyed. To make one, open a chart's **⋯** menu while you edit
and choose **Change visual** › **Bar list**.

### Pivot tables

A **Pivot** puts one or more fields down the side (**Rows**) and others across
the top (**Columns**), with a value in every cell. Choosing **Pivot** puts a
date across the top when the dataset has one; change it under **Columns**.
Under **Totals**, **Show totals** adds a total column and a total row, and
**Subtotal each row group** adds a total after each group of the first row
field. Totals add up sums and counts only; an average is never added up.

### Maps

A **Map** places each row of the dataset at its latitude and longitude on a
street map. The dataset needs two number fields that hold them; fields named
latitude and longitude are picked for you, and you can change them under
**Location**.

- **Point size:** each point is a plain dot until you click **Size by a value**
  and choose a measure. Then the largest value gets the largest point, and the
  point's area grows with its value.
- **Legend:** colours the points by a field, such as country or
  region. The legend names up to eight groups; click a point to see its group
  and value.
- Rows without a valid latitude and longitude are not placed. The map says how
  many it left out.

Drag to move the map. To zoom, hold Ctrl (⌘ on a Mac) while you scroll, or
pinch on a touch screen, where you move the map with two fingers; plain
scrolling scrolls the dashboard. **Show all locations**, in the top-right
corner of the map, brings every point back into view. Clicking a point with a group narrows
the other charts to that group, like clicking a bar. The street map is loaded
from an online map service, which sees the area you are looking at but none of
your data. If it cannot load, the chart says so and its data can still be
downloaded.

### Conditional formatting

For a **Table** or **Pivot**, open **Format** → **Conditional formatting** and
click **Add formatting**:

- **Colour scale** shades each value of the chosen measure from light to strong
  by where it falls between the smallest and the largest value shown.
- **Highlight when** colours a value that is **Above**, **At least**, **Below**,
  **At most** or **Equal to** the limit you type, in **Blue**, **Green**,
  **Red** or **Amber**. A matching highlight wins over a colour scale.
  A highlighted value also gets a small dot and bold text. Point at it to see
  the rule it passed, for example **Highlighted: above 1,000**; screen readers
  read the same words. The meaning doesn't depend on telling the colours apart.

For a **KPI** card, select the card on the page and open the **Rules** tab of
the **Format and layers** panel. **Based on** names the value the rules read.
Each rule card shows its condition, such as **> 4.0 %**, its colour and what it
colours. The rule the current value passes is marked **Matches**, and on the
page the card shows a small **Rule** chip with its number. Click a rule to
change its **Comparison** (**Above**, **At least**, **Below**, **At most**,
**Equal to** or **Between** two limits), its **Limit**, its **Colour** and its
**Effect**: **Border and value**, **Value** or **Card fill**. Type a limit as a
number and press Enter. **Add rule** adds a rule at the end. Rules run top to
bottom and the first match wins; **Move up** and **Move down** in a rule's
actions menu change the order. **Otherwise** is what the card shows when no
rule matches.

Click **Text** to add a heading or paragraph. Text is shown exactly as typed.

## Arrange the canvas

Each page has a size, and the whole page is scaled to fit your window, so items
keep their places at any width, only larger or smaller. Text keeps its own
size so it stays sharp, which means text in a small box can be cut off in a
small window. A dashboard made before pages had sizes is 1,200 pixels wide and
grows downwards; it scrolls as before.

- In **Edit**, the page shows its grid as light bands: 12 columns with a gap
  between them, and some room below the lowest widget to move things into. The
  grid is only a guide and disappears when you click **Done**.
- Click an item to select it. Hold Shift (or Ctrl, or ⌘ on a Mac) and click to
  add an item to the selection or take it out again. To select several at
  once, drag across empty page: everything the rectangle touches is selected.
  Ctrl+A (⌘A) selects everything on the page, and Escape clears the selection.
- Drag a selected item to move it; the other selected items move with it.
  With one item selected, drag one of the eight handles on its edges and
  corners to resize it. Press Escape during a drag to cancel it. Each completed
  move is saved as a new revision.
- While you drag, edges and centres snap to other items' edges and centres, to
  the middle and margins of the page, and to the column edges; anything else
  snaps to 8-pixel rows. Guide lines show what the item lined up with, and
  numbers show the gap in pixels to its nearest neighbours. Hold Alt (⌥ on a
  Mac) or ⌘ while dragging to place it freely.
- The **Snap** switch in the toolbar turns snapping off or on. Right-click
  empty page and choose **Show grid** to hide or show the bands. Both are
  saved with the page, so everyone editing it sees the same. The page size
  beside the page names, such as **Page 1200 × 720 · 5:3**, opens **Page and
  grid settings** (also on the empty-page menu). It sets the page size, how the page
  fits the window (**Whole page**, **Fit to width** or **Actual size**), the
  number of columns, the gutter between them, the margin, the row height and
  whether items snap to each other, and can show or hide the grid. The window
  tells you if the columns do not fit the page width.
- Items may overlap. An item added later is drawn on top. Shapes, icons and
  lines sit on their own layer in front of the charts; see
  [Shapes and layers](#shapes-and-layers).
- Right-click the selection for its menu. From the keyboard, press Shift+F10
  or the menu key on a selected item. The menu acts on the selection:
  - **Align and space** holds **Align left**, **Align centre**, **Align
    right**, **Align top**, **Align middle** and **Align bottom**, which line
    several items up with each other. One item aligns with the page (or with
    its group). A single shape's menu leaves this out.
  - **Space evenly across** and **Space evenly down** make the gaps between
    three or more items equal. The two outer items stay where they are.
  - **Auto-arrange page** (on the empty-page menu, or **Align and space** >
    **Auto-arrange selected**) puts each chart, filter, text and group on whole
    columns and rows, one after another in reading order, so nothing overlaps.
    Shapes, icons, lines and locked items stay where they are. With several
    items selected, it is **Auto-arrange selected** and moves only those. On a
    page with a fixed height, it tells you when the result would not fit.
  - **Bring to front**, **Bring forward**, **Send backward** and **Send to
    back** change which items are drawn on top.
  - **Group** puts two or more items into one group that moves as one. Its
    links between charts stay as they were. Double-click a group to work on
    the items inside it; click outside the group to close it. **Ungroup** puts
    the items back on the page where they were. With two items selected,
    **Connect with a line** joins them.
  - **Lock** stops an item from being moved or resized until you choose
    **Unlock**. To hide an item from viewers, use its eye in
    [Layers](#shapes-and-layers) or Ctrl+Shift+H. In **Edit** it stays faintly
    visible.
  - **Duplicate** adds a copy a little below and to the right; **Delete**
    removes the selection.
- Use **Undo** and **Redo** in the toolbar, or Ctrl+Z / Ctrl+Shift+Z
  (⌘Z / ⌘⇧Z on a Mac). Every change above, from a move to new page settings,
  is one step. Undo saves the previous page as a new revision. Deleting an item
  from inside an open group cannot be undone; LakeSpace says so when you do it, and
  Undo then starts again from that point.
- Select an item, by clicking it or moving to it with Tab, and press Alt with
  an arrow key to nudge it, or Alt+Shift with an arrow key to resize it. Left
  and right go to the next column; up and down move by 8 pixels. Several
  selected items move together.
- Empty rows you leave between items stay where you put them; items never
  slide up on their own.

- Open a widget's **…** menu for **Edit chart**, **Duplicate** or **Remove**.
  On an item without a title, the menu sits in its top-right corner and shows
  when you point at the item or select it.
- A new chart, KPI, table or text goes into the first free space on the page.
  On a page with a fixed size (**Whole page** or **Actual size**), it goes into
  the first free space that fits. When there is none, it goes to the top-left
  corner, over what is there, for you to move.
- The page names sit under the canvas. Click **Add page** after the last page
  name to add a page. To the right, **Zoom out**, **Zoom in** and the
  percentage change how large the page is drawn, and **Fit the page** returns
  to the size that fits your window. While you edit, the page opens at 100%
  and you scroll to see the rest; when you view it, it fits your window. Zoom only changes your view. A page holds up to 150
  items; when it is full, the add buttons are turned off and a note says
  so. Add another page for more.
- Click **Done** to return to the view.

Keyboard shortcuts in **Edit**:

| Shortcut (Windows and Linux) | On a Mac | Does |
| --- | --- | --- |
| Ctrl+A | ⌘A | Select everything on the page |
| Escape | Escape | Clear the selection |
| Delete or Backspace | Delete | Delete the selection |
| Ctrl+D | ⌘D | Duplicate |
| Ctrl+G / Ctrl+Shift+G | ⌘G / ⌘⇧G | Group / Ungroup |
| Ctrl+] / Ctrl+[ | ⌘] / ⌘[ | Bring forward / Send backward |
| Ctrl+Shift+] / Ctrl+Shift+[ | ⌘⇧] / ⌘⇧[ | Bring to front / Send to back |
| Ctrl+Shift+L | ⌘⇧L | Lock or unlock |
| Ctrl+Shift+H | ⌘⇧H | Hide or show |
| Alt+arrow / Alt+Shift+arrow | ⌥+arrow / ⌥⇧+arrow | Move / Resize |
| Shift+Space or Ctrl+Space | ⇧Space or ⌘Space | Add the focused item to the selection, or take it out |
| Ctrl+Z / Ctrl+Shift+Z | ⌘Z / ⌘⇧Z | Undo / Redo |

On a phone-width window, the page becomes its phone layout, in reading order:
top to bottom, then left to right. KPI cards are 84 pixels high; quarter-page
items sit two per row and everything else takes the full width. A block arrow
between two items stays in the column, turned to point down (an up arrow keeps
pointing up), with its words beside it; other shapes and lines are left out
unless you add them. The saved page is kept for larger screens.

On a tablet-width window, KPI cards sit four in a row and the other visuals
two per row. The page fits the screen, so there is no zoom.

#### Choose what a phone shows

In **Edit**, choose **Phone** beside **Done** (**Web** returns to the page).
**Add to phone layout** lists the page's **Visuals** and **Shapes**. A tick
means the item is on the phone; click it to take the item off. Click **+** to
add an item, including a callout or other shape. Drag an item on the phone, or
focus its tick and press **Alt** with the up or down arrow, to change the
order. The phone beside the list shows the result as one column. Items you
leave out stay on the web layout.

### Add shapes, icons and lines

- **Shapes and icons** in the toolbar opens a picker with **Connectors**, **Basic
  shapes**, **Block arrows**, **Flowchart**, **Callouts**, **Stars and
  banners**, **Icons** and **Image**. Type in the search box to narrow it.
  Click an item to add it to free space on the page.
- Select a shape to edit it. Drag the round handle above it to turn it; hold
  Shift to turn in 15° steps. Drag a yellow diamond to change the shape
  itself, such as the head of an arrow or the tail of a callout. The tooltip
  says what the diamond changes.
- Shapes are placed freely: they do not snap to the grid. While you drag
  one, red guides show the gaps in pixels, and a note beside the shape names
  the card it is centred on and the nearest card, such as "Centred on Late
  deliveries · 12 px to Weekly net revenue". Hold Alt (⌥ on a Mac) to turn
  the guides off.
- A selected shape opens the **Shape** pane on the right: **Type**, **Fill**,
  **Outline**, **Text** (words shown inside the shape, their size, colour and
  alignment), **Size and rotation**, **Arrange** and **Pin to a card**. Close
  the pane with its close button; it opens again when you select another
  item.
- **Pin to a card** ties a shape to the chart under it: when you move the
  chart, the shape moves with it. Deleting the chart unpins the shape.
- **Connectors** draws a line, an arrow, a double arrow, an elbow, a curve or
  a dashed line. Drag either end onto another item: the end snaps to the
  middle of that item's top, right, bottom or left edge, and the line follows
  the item when it moves. Hold Alt while you drop an end to leave it loose.
  To join two selected items, you can also right-click them and choose
  **Connect with a line**.
- A selected connector opens the **Connector** pane: **Type** (**Straight**,
  **Elbow** or **Curved**), **Line**, **Ends** for the start and the end,
  **Label** with its position and background, **Attached to** and
  **Arrange**.
- **Icon** in the picker lists icons. Type in **Search icons** to narrow it,
  move with the arrow keys and press Enter, or click one.
- Shapes, icons and lines are decorative: screen readers and the keyboard skip
  them. To have an icon read out, give it a **Label for screen readers** in
  **Format and layers**; that makes it readable.

### Shapes and layers

The page has four layers, front to back: **Shapes · in front**, **Visuals**,
**Behind visuals** and **Background**. New shapes, icons and lines go in front
of the charts. Shapes added before layers existed keep their place among the
visuals.

- Right-click an item for **Cut**, **Copy**, **Paste**, **Duplicate**, **Bring
  to front**, **Bring forward**, **Send backward**, **Send to back**, **Send
  behind visuals** (or **Bring in front of visuals**), **Group**, **Lock**,
  **Pin to a card** and **Delete**. A note at the bottom says which layer the
  shape is on.
- **Layers** at the right end of the toolbar opens the **Layers** pane on the
  left of the page. It lists each layer's items front to back. Drag a row to
  change the order, or into another layer to move a shape there. Each row has
  **Hide** and **Lock**. The bar at the bottom brings the selection to the
  front, sends it to the back, groups it or locks it, and counts the layers.
- In view mode, shapes in front still overlap the charts. The part of a chart
  under a shape takes no clicks; tooltips and cross-filters work on the parts
  you can see.

### Add images

- **Image** in the toolbar opens **Add an image**. Choose a PNG, JPEG, WebP or
  SVG picture of up to 5 MB under **Picture**, then describe it under
  **Description for screen readers**, such as "Jakarta warehouse at night".
  Click **Add image**. The picture goes into free space on the page, up to
  320 × 240 pixels, in its own proportions; resize it like any other item.
- To use a picture already on a stage, open **Shapes** in the toolbar and
  click **From a stage**, shown with the stage's name such as
  **@brand_assets**, beside **Upload image**. **Add an image from a stage**
  lists the folders and pictures on the **Stage** you choose; only stages your
  role can read are offered. Click a folder to open it, choose a picture,
  describe it and click **Add image**. LakeSpace copies the picture into the
  dashboard, so it keeps showing if the stage file changes later.
- LakeSpace checks the file itself, not its name. Other files are refused with
  the reason, and nothing is added.
- An SVG drawing keeps only its shapes, text and colours. Scripts, links to
  other files or sites, embedded web content and animations are removed before
  it is saved, so a drawing that relies on them can look different. A drawing
  needs a width and height or a viewBox.
- A picture belongs to its dashboard. Everyone who can view the dashboard sees
  it, and nobody else does: each time the page shows a picture, LakeSpace checks
  that the person can still view the dashboard.
- In [Format and layers](#format-and-layers), an image has a **Description
  for screen readers**, a **Fit** (**Show the whole picture** or **Fill the
  box**, which crops the edges) and **Replace picture**. An image always keeps
  a description; if it only decorates the page, turn on **Decorative** so
  screen readers skip it.
- If a picture cannot be shown, its box says **Image unavailable** instead of
  staying empty.

### Format and layers

Select a chart, text, filter or image, or several items, and the **Format and
layers** panel opens beside the page. Close it with its close button; it opens
again when you select something else. For the page background, right-click
empty page and choose **Page background…**.

With an item selected, the panel's heading names it, for example **Format ·
KPI · Refund rate**, and the tabs are **Style**, **Text** and **Rules**. With
several selected, each change applies to all of them. Click a group's heading
to fold it.

**Style** changes how the item looks:

- **Fill and border**: **Fill** and **Border** take a colour from the theme, so
  the dashboard follows light and dark mode; each shows its swatch and colour
  code. Choose **None** for no fill or no border. **Border width** (0 to 4),
  **Corner radius** (0 to 32), **Padding** (0 to 48, for charts, text and
  filters) and **Opacity** (0 to 100) take whole numbers. A number out of range
  is refused, and the panel says which range to use.
- **Shadow**: **Show shadow** turns a soft shadow on or off.
- For a shape, **Shape** changes its form; the **Shape** pane has more. For an
  icon, **Icon** picks another, and **Colour and line** colours it. For a line,
  **Line** sets its colour, width and dash, and **Ends and path** sets the
  **Ending** (**Arrow**, **Dot** or **None**) and the **Path** (**Straight**,
  **Elbow** or **Curved**).
- For a chart, **Tooltip** → **On hover, show** picks **The chart's own
  tooltip** or one of the dashboard's tooltip pages (see below).

**Text** holds the item's names:

- **Name in the layers list** names the item in **Layers**. For text, **Text
  style** is **Title**, **Heading**, **Body** or **Caption**. Text with no
  fill, no border and little padding reads as a plain label.
- **Screen readers** holds the **Label for screen readers** of an icon, the
  **Description for screen readers** of a picture, and **Decorative**, which
  decides whether screen readers and the keyboard skip the item.

**Rules** holds a KPI card's conditional formatting (see **Conditional
formatting** above).

With nothing selected, the tabs are **Page**, **Layers** and **Tab order**.
**Page** sets the **Page background**: **None**, a
**Colour**, a **Gradient** from one colour to another, with a
**Direction**, or an **Image**. For an image, click **Choose a picture**; the
background changes once the picture is uploaded. **Fit** is **Fill the page**
or **Show the whole picture**, and **Darken** (**None** to 70%) dims the photo
so text and charts on top stay readable. **Replace picture** swaps it. A
background picture is drawn on screens wider than a phone; a phone shows the
items in one column without it.

**Layers** lists every item on the page, front to back. Click a name to select
the item; Shift+click, Ctrl+click, Shift+Enter or Shift+Space adds it to the
selection. **Bring forward** and **Send backward** on a row, or Alt+Up and
Alt+Down on a focused name, move the item one step; the name keeps the
focus, also when the item moves to another group. Each row also has
**Hide**/**Show** and **Lock**/**Unlock**.

**Tab order** lists the items that Tab and screen readers reach, in order.
Decorative items are not listed. **Move earlier** and **Move later** change
the order. **Follow the page** goes back to reading order: top to bottom,
then left to right.

### Report theme

A report theme puts your own brand colours on one dashboard. In **Edit**, click
**Theme** in the toolbar. **Report theme** has a **Name**, **Series 1** to
**Series 5** for chart colours, and **Page**, **Card border** and **Warning**.
Pick each colour or type it as `#RRGGBB`, then click **Apply theme**. The
colours apply to this dashboard's pages only, in light and dark mode, and the
colour lists in the format pane show them. **Use LakeSpace colours** removes
the theme.

## Filters and selections

1. In **Edit**, click **Filter** in the toolbar. The **Filters** pane opens on
   the right. **On this page** shows each filter with its values; a filter that
   follows another one says **Depends on** and that filter's name. To add or
   change filters, click **Add filter** or **Edit filters** in the filter bar
   above the canvas. **On this dashboard** lists the filters already there.
2. Under **Add a filter**, choose a **Dataset** and **Field**, pick a filter
   type (for example **Multiple values**, **Date range** or **Relative
   date**), change the **Label** if you like, and click the **Add … filter**
   button.
3. Click **Apply filters**. The filters appear above the canvas. **Cancel**
   closes the panel without changing them.

Filters apply to every chart built on the same dataset. The values in a list
come from your role's own data. A filter with a value shows an **×**; click it
to clear that filter. **Reset** puts every filter back to its starting value and
clears all selections. If you can edit the dashboard, **Add filter** in the
filter bar opens the **Filters** panel.

A list shows up to 200 values. When there are more, it says so; type in
**Search values** to find the rest. A value you chose that is no longer in the
data stays chosen and is marked **Not in the data now**. Untick it to remove
it.

A list filter can follow another filter. When you add it, choose that filter
in **Values follow**; its list then shows only the values that match what is
chosen there, for example only the customers in the chosen city. The other
filter needs the same dataset or a field mapped to it. A value chosen earlier
that no longer matches is marked **Not in the current selection**. Removing
the filter it follows makes it an ordinary filter again.

A **True / false** filter offers **All**, **True**, **False** and **No value**.
**True** and **False** never include rows where the field is empty; choose
**No value** to see only those rows.

Charts reuse a result for up to 30 seconds when you return to the same view,
so moving between pages is quick. Click **Refresh data** (the circular arrows
in the header) to run every chart again now, for example after a data load or
after an administrator changed what your role may read. Switching your role
always runs every chart again.

Click a bar, point or slice to see what you can do with that value:

- **Filter the dashboard to this** filters the other charts on the same
  dataset by that value. The selection appears as **Selected:** with the value;
  click the **×** on it, click the mark again, or press **Esc** to clear it.
- **Drill into this by** shows the same chart for that value only, broken down
  by another field you choose, for example one region by channel, or one month
  by week. The chart title shows the path, such as **Revenue by region ›
  Jakarta**. Click the back arrow to go up one level, or **Reset** to return to
  the start. Drilling only changes your view; the saved chart stays the same.

- **Show details** opens the rows behind that value in a larger window. The
  path at the top, such as **City › Store › Day**, shows where you are: click a
  bar to pick another value at the same level, click the picked bar again to go
  one level down by the **Next level** field, and click **Up one level** or an
  earlier step to go back. **Rows only** hides the chart. The rows follow your
  role's row filters and masks. **Show 50 more** reads the next rows, and
  **Export CSV** or **Export Excel** downloads them if your access includes
  downloads.
  On a phone it opens as a sheet from the bottom: tap a step in the path to go
  back, tap a bar to pick another value, and use **Export CSV** or **Ask Astro**
  at the bottom. The table shows the columns the path has not fixed yet and the
  first value; the exported file keeps every column.

A chart with nothing to drill into filters the dashboard straight away.

A KPI, or a chart that shows only totals, has no value to filter by, so
clicking it does nothing. Point at it to see why.

To select several values from one chart, hold **Shift** (or **Ctrl**, or
**Cmd** on a Mac) while you click. The other charts then show rows matching any
of the selected values, still narrowed by the dashboard filters and by
selections in other charts. Each value appears as its own **Selected:** chip.

When a chart has a legend, for example bars split by channel or a pie, clicking
a legend entry selects that group in the same way.

On a phone, the filters show as one row of buttons under the page tabs:
**Filters** with the number of filters on the page, then each filter's value. The row
scrolls sideways. Tap any of them, or **Filters** in the **…** menu, to open a
sheet from the bottom. A value you selected on a chart keeps its own button
with an **×** to clear it. Each
filter is a row with its current value, such as **All Java** or **Last 30
days**; tap a row to change it, and tap the back arrow to return to the list.
Nothing changes on the page until you tap **Show results**. **Reset** returns
every filter to its default. **Same filters on every page** shows whether the
filters keep their values on every page; people who can edit the dashboard
change it while in **Edit**.

### Filters across pages

In the **Filters** pane, **Sync across pages** lists the dashboard's pages for
one filter (choose it at the top when there are several):

- **Sync** applies the filter's value on that page, so it keeps its value when
  you change page.
- **Show** also puts the filter's control on that page. A filter can apply on
  a page without showing there, but not show without applying.

Until you change these, a filter applies everywhere its dataset is used.
Outside **Edit**, people who can edit the dashboard see the same table as
set, without changing it.

### What a click on a chart does

Select a chart on the canvas while the **Filters** pane is open. **When you
select on** and the chart's name lists the other charts on the page, each with
**Filter**, **Highlight** or **None**:

- **Filter** narrows that chart to the value you click. This is what every
  chart does until you change it.
- **Highlight** and **None** leave that chart showing all its rows.

When a page has two or more KPI cards, one **KPI cards** row sets them all at
once. Charts built on another dataset cannot be narrowed by the click and stay
on **None**. This works on charts grouped by one field. Outside **Edit**, the
pane shows these settings for the chart you last clicked, without changing
them.

Viewers can open the same pane with the **Filters** button in the header to
see and change the filter values. A list filter with up to 12 values shows
them as a checklist, each with its total for the first measure on the page,
the values you chose first; below it, a line such as **7 cities in Java · 2
selected** counts them. A longer list, or a single-value filter, shows one
button with the value; click it to choose.

### What-if parameters and tooltip pages

In **Edit**, click **Parameters** in the toolbar to open **Parameters and
tooltips**.

- Under **New what-if parameter**, type a name such as `refund_cut` and click
  **Add**. Set its **Min**, **Max**, **Step** and **Default**, and whether
  viewers get a **Slider** or a **Number box**. A percent parameter reaches
  formulas as a fraction, so 20 % is 0.2.
- Use it in a calculated field as `[refund_cut]`, for example
  `SUM([net_revenue]) + SUM([refunds]) * [refund_cut]`. The pane shows every
  formula that reads it.
- Each parameter's **…** menu holds **Add a what-if card**, **New what-if
  parameter**, **New field parameter** and **Remove**. The **New what-if
  parameter** and **New field parameter** forms show on their own only while
  the dashboard has no parameters yet. The pane shows each formula that reads
  a parameter in plain words, for example `net_revenue + refunds * refund_cut`.
- **Add a what-if card** puts a card on the page with a slider for the parameter and what the first
  calculated field that reads it would be, with the change from the default.
  Moving the slider changes only your own view, and every chart using that
  calculated field follows it.
- Under **New field parameter**, choose a **Chart**, tick the **Fields viewers
  can choose** (the field the chart is split by now is always included), name
  it and click **Add**. Outside **Edit**, the chart then shows a **By** list,
  such as **By City**; choosing another field splits the chart by it for your
  own view only. The saved chart stays the same.
- **Tooltip pages** lists small pages (270 × 160 to start) meant to show more
  detail about a point. Click **New tooltip page** to add one; it opens for
  editing. Tooltip pages are not shown in the page tabs. To use one, select a
  chart and choose the page under **Tooltip** → **On hover, show**. Pointing
  at a bar or point then shows that page beside the pointer, its charts
  narrowed to that value. Hold **Ctrl** (**Cmd** on a Mac) to pin it; press
  **Esc** or click elsewhere to close a pinned one.

### Link a chart to another dashboard

1. In **Edit**, open a chart's **⋯** menu and choose **Link to a dashboard…**.
2. Choose the **Dashboard to open** and, under **Narrow it by**, the field there
   whose values match this chart's grouping (for example **Region**).
3. Optionally change the **Menu label**, then click **Save link**.

Now clicking a value offers **Open ‹dashboard›**. The other dashboard opens with
that value selected (for example **Selected Jakarta**); click the **×** on it to
see everything. People only get there if they can open that dashboard, and
they see only the rows their own role allows. To change or remove the link,
choose **Link to a dashboard…** again; **Remove link** deletes it. Removing the
chart also removes its link.

## Bookmarks and the selection pane

A **bookmark** brings back a view of the dashboard: a page, its filter values
and which items are shown. Click **Selection and bookmarks** (the bookmark icon
in the header) to open the pane on the left of the canvas.

- Click a bookmark to apply it. Applying a bookmark only changes your view.
- If you can edit the dashboard, set up the view and click **Add a bookmark of
  this view**. Under the bookmarks, choose what the selected bookmark brings
  back: **Data** (filter values), **Display** (which items are shown) and
  **Page**. Its **…** menu has **Update to this view**, **Rename** and
  **Delete**. Bookmarks are saved with the dashboard and published with it.
- **Selection** lists the page's items, groups open with their contents
  inside. Click the eye on a row to show or hide that item; **Show all** and
  **Hide all** act on every item. In the view this changes only what you see;
  in **Edit** it changes the dashboard. In **Edit**, click a row's name to
  select that item on the page.
- Click the bookmark icon in the header again, or press **Esc**, to close the
  pane.

### Toggle buttons

In **Edit**, click **Button** in the toolbar, or **Add a toggle button** in the
pane, to place a button with
one segment for each of the first four bookmarks. Readers click a segment to
apply its bookmark, and the segment shows as selected. While you edit, hold
**Ctrl** (**Cmd** on a Mac) and click a segment to try it. Deleting a bookmark
also removes its segment, and a button with no segments left. With no
bookmarks yet, **Button** opens the bookmarks pane so you can save one first.

## Publish and share

1. Click **Publish**. The dialog lists the **Changes since version** the
   viewers see now (new pages, moved or restyled items, removed items and new
   calculated fields), says how many roles the dashboard is shared with, and
   offers **Manage sharing**. Click **Publish version** with the version
   number. Viewers now see this version, including the chart and dataset
   versions it uses. The change list is kept with the version. The badge shows
   **Published** until you change the draft; **Publish** reappears once there
   is something new to publish. **Notify people with access** and **Preview as
   role** are shown but not available yet: publishing doesn't send a note, and
   you can't view the dashboard as another role from this dialog.
2. Click **Share** to decide which roles can open the dashboard. Dashboards
   are shared with roles, not with individual people. Type a role name in
   **Add roles** (press Enter to add several), pick the access next to it and
   click **Share**; the new rows show **Adding** until you click **Done**.
   Each row's access is **Can view**, **Can edit**, **Can edit and publish**
   or **Can manage**, with **Can export data** as an extra, and
   **Remove access** takes a role off the list. **General access** is always
   **Restricted**: only the roles on the list can open the dashboard.
   **Copy link** copies a link that opens this dashboard in Dataviz.
   Sharing also lets the roles open the charts and datasets the dashboard uses.
   **Can view** includes using filters, selections, drill-down and links. Access
   given as view only, without that, shows the published dashboard with its
   default filters: the filters appear as fixed labels and clicking a chart does
   nothing.
   People also need access to the dashboard's workspace. If you share with a
   role the workspace isn't shared with, the dialog says so, and that role
   can't open the dashboard until the workspace owner adds it with
   **Share with roles…** on the workspace in **Workspaces**.
3. Click **Version history** (the clock icon) to see every saved version, who
   saved it and when. **Current draft** marks the version you are editing and
   lists the first changes it has not published yet. Every other saved version
   is named by what it changed, such as "Overview: new chart “Orders”", with
   "And 2 more changes" when it changed more. **Published** marks each
   version viewers were shown, with its list of changes. The panel opens beside
   the dashboard without dimming it.
   Choose **All**, **Published** or **By Astro** to filter the list. **By
   Astro** shows the versions that saved a change Astro made for you; each
   one says "Drafted by Astro, saved by" and your name, because Astro saves
   as you. Select a published
   version and click **Restore this version** to copy it into your draft;
   viewers keep seeing the current published version until you publish again.

> **Note:** Sharing never grants access to data. Each viewer sees only the rows
> and columns their own role can read.

## Comments

Click **Comments** (the speech-bubble icon) in the dashboard header to read
and write notes about the dashboard. The number on the icon counts open
comments.

- Under **About**, choose **The whole dashboard**, **This page**, or, when a
  widget is selected in **Edit**, **The selected widget**. Each comment shows
  who wrote it, when, and what it is about.
- **Resolve** marks a comment as done; **Show resolved** brings resolved
  comments back, and **Reopen** opens one again.
- The bin icon removes a comment. You can remove your own; people who manage
  the dashboard can remove any.

Anyone who can open the dashboard can read its comments. Writing and resolving
need **Comment** access, which **Can edit** and higher include. Comments are
shown exactly as written and never change the dashboard or its data.

## Accessibility

- Every drawn chart also carries a table of its rows for screen readers, so
  categories and values never depend on colour alone.
- A chart you can click to filter can also be used from the keyboard. Press
  Tab to reach it, then use the arrow keys to move from bar to bar or slice to
  slice. A screen reader announces each one. Press **Enter** to do what a click
  does, and **Escape** to leave the mark.
- When your system is set to reduce motion, charts appear without animation,
  loading placeholders stay still and other people's pointers jump instead of
  gliding. Widgets never slide on their own.
- Tab and screen readers go through the widgets in reading order: top to
  bottom, then left to right, whatever order they were added in.
- In **Edit**, press Tab to move from item to item; the focused item is
  selected. Press Shift+Space to add it to the selection instead. While
  several items are selected, Tab moves the focus without changing the
  selection, so you can collect items from the keyboard and then arrange them.
  **Format and layers** works from the keyboard too; see
  [Format and layers](#format-and-layers). Press **Alt** with an arrow key to move it, or **Alt** and
  **Shift** with an arrow key to resize it. Every shortcut in
  [Arrange the canvas](#arrange-the-canvas) works from the keyboard, and the
  item menu opens with Shift+F10 or the menu key. A screen reader announces what each one
  did, such as the new position and size, "Grouped 2 items" or "3 items
  selected", or why it could not, such as an item being locked.
- An image always has a description, which screen readers read in its place,
  unless it is marked **Decorative**. A background picture is decoration and
  is never read.
- Closing the **Filters** panel returns you to the button that opened it.
- Every button, field and widget you reach with Tab shows a focus ring and has
  a name a screen reader can read. With a high-contrast theme (forced colours)
  turned on, the ring is drawn in your system's highlight colour.

## See who else is here

When other people have the same dashboard open, their initials appear in the
header next to **Ask Astro**. A dot on an avatar means that person is editing;
point at an avatar to see their name. On the page you are looking at, each
person's pointer moves across the canvas with their name beside it.

Only people who can open the dashboard take part, and others see only your
user name and where your pointer is on the canvas, never your role or what you
have selected. Someone who closes the dashboard or switches to another browser
tab disappears within a few seconds. Two people can edit at the same time. If
both save at the same moment, the later save is not applied: the dashboard
reloads with the other person's change, the header says **Reloaded after
someone else’s change**, and you can make your change again.

While you are not saving, a change someone else saves appears on your canvas
within a few seconds. If your connection drops for a while, the dashboard
catches up with every change made meanwhile once it is back, and it never
goes back to an older version.

## The chart menu

Point at a chart and click **⋯** at its top right. The menu shows only what
you can do with that chart:

- **Ask Astro about this** and **Explain the change** open Astro with a
  question about the chart.
- **Drill down** and **Drill through** act on the value you selected in this
  chart: **Drill down** shows the next level inside the chart, and **Drill
  through** opens a linked dashboard filtered to that value.
- **Show as table** lists the chart's numbers as rows; **Show as chart** turns
  it back. This changes only your view.
- **Export data** downloads the chart (see below).
- In **Edit**: **Edit chart**, **Duplicate**, **Bring to front**,
  **Link to a dashboard…** and **Remove**.

Beside **⋯**, while you read the dashboard:

- The funnel lists **Filters on this visual**: each dashboard filter on the
  chart's data with its current value, and any value you selected in another
  chart.
- The expand button opens the chart in focus mode, over the whole canvas.
  Press Esc, click outside it or click the button again to return to the
  report. Focus mode isn't available in **Edit** or on a phone.

## Download charts and data

Downloads need **Export** access to the dashboard. The owner has it; others get
it when the dashboard is shared with **Export** turned on. Every download is
recorded in the audit log, and a file holds only the rows your current role can
read, exactly as the charts show them with the filters you chose.

- **One chart:** point at the chart, click **⋯** at its top right and choose
  **Export data**, then **Image (PNG)**, **Data (CSV)** or **Data (Excel)**. KPIs, tables and
  pivots have no image; download their data instead. A map's image is the map
  as it is drawn on your screen, at its current position and zoom. If the
  chart is still updating after a filter change, the image waits until it
  shows the new result.
- **The whole page:** click **Download** (the arrow icon) in the dashboard
  header.
  - **Data of this page (Excel)** makes one workbook with a sheet per chart.
  - **Print or save as PDF** opens your browser's print window with a clean,
    light report: the title, when the data was read, the filters and
    selections in effect, then every page of the dashboard, each starting on a
    new sheet, with its charts, KPIs, tables and notes in reading order. Choose
    **Save as PDF** there to keep a file.

If the icons are missing, your access does not include **Export**; ask the
dashboard's owner. If access changed after you opened the page, the download is
refused and nothing is saved.

### Schedule an Excel export

A schedule saves one page as an Excel workbook, one sheet per chart, on a
timetable. Click **Download** in the dashboard header, then **Schedule Excel
export…**. Choose the **Page**, how often it should **Repeat** (every day, week
or month), the day, the **Time** and the **Time zone**, then click **Save
schedule**. **Current schedules** in the same window lists every schedule for
this dashboard, with the role it runs as; click the bin icon to remove one of
yours.

Each file appears in the dashboard's workspace, in the folder **Scheduled
exports**, named after the dashboard, the page and the time it was scheduled
for. Charts use the dashboard filters' default values, as when you open the
page, and nothing is selected.

Each scheduled time saves one file. If a run is interrupted and tried again,
even minutes later, LakeSpace finds the file the first attempt saved, checks that it
is complete and unchanged, and keeps it instead of saving a copy. If that file
is incomplete or was changed, the run fails rather than counting it as saved;
the next scheduled time saves its own file. If another file already has the
name, for example from another role's schedule at the same time, the new
file's name ends with a short code.

A schedule runs as your current role, through that role's scheduled-task
account, not as you. Each file holds what the role can read, with its row
filters and masks, even if you can see more. Because of that, LakeSpace checks
before saving that:

- your current role is a business role, not an administration role;
- an administrator has set up a scheduled-task account for the role;
- the dashboard is published, and its published version has the page;
- the dashboard is in a shared workspace, shared with the role with edit
  access, so the files can be saved there;
- the dashboard is shared with the role, including **Export**.

If one of these is missing, the window says which one. Each run checks the
role's access again: if the dashboard is no longer shared with the role
including **Export**, the run saves nothing. Only people with the same role, or
an administrator, can remove a schedule.

## Work with Astro

- Click **Ask Astro**, or the sparkle icon on a widget, to ask about
  the dashboard. You can also type in the **Astro** panel, for example:

  ```text
  Add a line chart of total revenue per month to this dashboard.
  ```

- The assistant reads the dashboard and its datasets and checks the numbers
  with your role. It makes the change you ask for without asking first, as
  you, and saves it as a new version. See
  [Ask Astro about a dashboard](/docs/dataviz/dataviz-assistant).
- The assistant sees the filters and chart selections you have applied. When it
  gives you numbers, it uses the same filters, or says which one it left out.
- When the assistant changes a chart, its step says what the chart shows
  afterwards, for example *It will show total Revenue by City instead of total
  Revenue and average Quantity by City*, and names anything the chart no longer
  shows. The assistant cannot change a calculation or a saved metric; change
  those yourself in the chart editor.
- While a change is being saved, an **Astro** pointer sits on the widget it
  changes, labelled **Saving…**. It then shows **Saved**, or **Not saved** when
  the save failed; nothing changes on the dashboard unless it was saved. The
  pointer never takes your keyboard focus, and with reduced motion it appears
  in place instead of moving across the page.
- When the assistant saves a change, the canvas reloads the new revision on its
  own, and the widgets it changed are marked **Changed by Astro** for a
  few seconds. A rearrangement of many widgets is saved as one version, listed
  under **Version history**.
- In a new chat, the assistant opens the dashboard beside the chat, or one you
  name, at its latest version, checked with your current role. If several
  dashboards match the name, it lists them and asks which one you mean. If the
  page you were on was removed meanwhile, it says so and asks which page to
  use.

## Limits and errors

- "Query capacity is still busy" means many charts are loading at once; LakeSpace
  retries on its own. Click **Retry** if it stays.
- "The data engine is not responding" means the chart could not reach the data,
  or the engine was too busy to answer in time. It is not about your access.
  Click **Retry** in a moment.
- "The data source changed" means the table or query behind a dataset changed.
  The chart shows no data rather than reading the wrong column, including
  when a selection or filter uses a field that changed. If you can edit
  the dashboard, open the **Data** tab to review the dataset; otherwise ask
  someone who can.
- "Someone else changed this dashboard" means another person or the assistant saved
  first. The latest version is loaded; make your change again.
- If the connection drops while a change is saving, LakeSpace checks whether the
  change was saved before deciding what to show. A saved change stays on the
  canvas and an unsaved one is taken back, so the same change is never saved
  twice. "The save could not be confirmed" means LakeSpace could not check yet; the
  dashboard is reloaded to show what is saved. Look at the canvas before you
  make the change again.
- Charts show up to the row limit you choose. A note under the chart says when
  more rows exist.
- "Pictures can be up to 5 MB" and "Use a PNG, JPEG, WebP or SVG picture" come from
  **Add an image**, **Replace picture** or **Choose a picture**. A picture can
  also be at most 8192 pixels on a side and 40 megapixels. Make the picture
  smaller or save it in one of those formats, and try again.
- On a long page, a chart loads once you scroll near it, so a page with many
  charts opens quickly.
- "The chart is still updating" means a download was asked for while a chart
  was loading new results for more than 10 seconds. Download it again once it
  has finished.

Opening a published dashboard records a view in Audit. The user’s recent activity can show the dashboard title when the activity viewer has access to it.
