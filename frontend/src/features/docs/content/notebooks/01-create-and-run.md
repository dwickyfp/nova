---
title: Create and run a notebook
description: Combine Python, SQL and written explanations in a Workspace notebook.
---

## What a notebook is

A notebook is a document made of cells. Each cell contains Python, SQL or
Markdown. Its runtime keeps Python variables and local SQL results available
between cells while it is running.

## Before you start

Sign in with the role you want to use for data access. Your deployment needs
notebook runtimes configured by an administrator. You can edit a notebook
without a runtime, but executing Python or SQL needs one.

## Create and run

1. Open **Workspaces** and select your folder.
2. Click **Add new** and choose **Notebook**.
3. Click **Start runtime** and wait until the runtime status at the left of
   the toolbar says **Python 3.12 · Ready**.
4. Hover between two cells and click the **Python**, **SQL** and **Markdown**
   row. The menu adds a Python, SQL or Markdown cell there, **Chart from a
   result** (a Python cell that charts the nearest named SQL result above),
   or **Ask Astro to write a cell**.
5. Click a cell's editor to enter code. Use **Run this cell** or **Ctrl+Enter**
   to execute it. **Cmd+Enter** also works on macOS.
6. Use **Run all** (**Shift+Cmd+Enter**) to run the document in order. It
   stops on an error and marks the cells after it as skipped. To run part of
   the notebook, open a cell's **Cell actions** and choose **Run cells above**
   or **Run this and below**.

In a Python cell, this returns `[(42,)]`:

```python
import duckdb
duckdb.sql('SELECT 41 + 1').fetchall()
```

Markdown cells contain explanations, headings and lists. Double-click a Markdown
cell to edit it, or select the cell and press **Enter**. Press **Ctrl+Enter** or **Cmd+Enter** to render the text;
Markdown does not need a running runtime. It uses its own headings and has no title field.
Python and SQL cells have an optional **Cell title** to identify them in the outline.

Use the **Cell type** dropdown at the top left of each cell to choose
**Python**, **SQL** or **Markdown**. A Python or SQL cell shows its name after
**as**; click it to rename it. A SQL cell's name is its result, which later
cells can use. The type shows even when the cell is not selected.

At the right of a cell's header is how its last run went: the time it took
and, for a table, its rows (**142 ms · 3 rows**); **Running · 3.1 s** with
**Stop** while it runs; or **Not run since edit** when the code changed after
the output was made. The selected cell also shows **Run this cell**, **Ask
Astro about this cell** and **Cell actions**; other cells show them on hover.
A thin line between the line numbers and the code shows the same state at a
glance: green when the cell ran, blue while it runs, red when it failed and
grey when the code changed after its last run.
SQL and Python syntax is highlighted as soon as the notebook opens.
Syntax colors follow your theme before and during editing.
A cell's editor is as tall as its code, whether you are editing it or not, and
grows one line at a time as you type. Very long cells scroll inside the editor.

## Save and organize

Changes save automatically; check that the toolbar says **Saved** before
leaving. Press **Ctrl+Z** (**Cmd+Z** on macOS) outside an editor to undo the
last cell change. A Markdown cell that starts with a `#` heading shows the
workspace owner and when the notebook was last edited under the heading.

**Cell actions** (the **...** on a cell) has **Run cell**, **Run cells above**,
**Run this and below**, **Move up** and **Move down** (**Alt+↑** and
**Alt+↓**), **Duplicate**, **Change to Python** (or **Change to SQL**),
**Collapse output**, **Clear output** and **Delete cell** (**Cmd+Backspace**,
or **D D**). You can also drag a cell by its handle.

The toolbar shows the role the notebook reads data as; click it to switch
roles. **Share** (in a workspace you own) shares the workspace with roles.

Beside the role is the notebook's database (**No database** until you pick
one). Click it to choose from the databases your role can see. The choice is
saved with the notebook. From the next cell you run, a table named without a
database is looked up there, in SQL cells and in Python through `db`:

```sql
SELECT plan, COUNT(*) AS customers
FROM churn_inputs
GROUP BY plan
```

Tables the notebook made itself, and results named by its cells, still come
first, and a table you create without a database stays in the notebook. Write
the database out (`ml_db.churn_inputs`) to read from another database. Older
SQL cells marked **Runs in LakeSpace** also need the database written out.
Choosing a database grants no access: your role still decides what you can
read.

On a wide screen the **Outline** runs down the right side of the notebook;
click an entry to jump to that cell. **Packages** in the toolbar opens the
package panel. The **Notebook menu** (the **...** in the toolbar) has **Run
all**, **Restart and run all**, **Clear all outputs**, **Schedule as a task**,
**Export as .ipynb**, **Export as HTML**, **Copy link**, **Notebook settings**
and **Delete notebook**.

- **Schedule as a task** opens a SQL file with a `CREATE TASK ... LANGUAGE
  PYTHON` statement that runs the notebook's code cells in order, with the
  packages you added. Check its schedule and run it; a new task starts
  suspended.
- **Export as HTML** saves a page with the code, Markdown and last outputs.
  Interactive output is left out.
- **Notebook settings** shows the runtime limits and opens the **Variables**,
  **Packages** and **Outline** panels and the keyboard shortcuts.

The bar at the bottom shows how many code cells there are, how many are
running, and the runtime's CPU and memory use. Its buttons hide the file
panel, show variables and packages, and open the keyboard shortcuts.

## Runtime controls

Open the runtime status (**Python 3.12 · Ready**) to see memory and CPU use,
who the code runs as and how long the runtime has been up. **Restart**
restarts the kernel, **Interrupt** stops the running cell, and **Shut down**
stops the runtime. The same panel lists the installed packages, marks the
ones you added with **Added by you**, and installs another approved package.
Restarting clears Python variables and local SQL tables. Stopping releases
the runtime; the saved document remains. Run the setup cells again after a
restart or a new runtime.

The runtime is also stopped after inactivity or its lifetime limit, and when
the notebook (or a folder or shared workspace containing it) is deleted.
Closing the document is not a substitute for stopping a runtime you no longer
need.

## Limits and errors

- If startup reports that the runtime service did not answer in time, wait
  for the failed start to finish before trying **Start runtime** again.
- A Python exception appears with its traceback under the cell. Fix the code
  and run it again.
- If another tab saves a newer version, your stale edit is refused. Reload the
  notebook to see the latest version before editing again.
- If the connection ends before a result arrives, the code may already have
  run. Check any writes before repeating the cell.
- A notebook's saved code and its running state are separate. Saving does
  not preserve live Python variables across runtime restarts. Saved outputs
  remain visible until you run or clear them; editing code does not refresh them.
  After you edit a cell its output is dimmed and marked **Not run since edit**;
  after a restart or a new runtime it is marked **Not run in this runtime**.
