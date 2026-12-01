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
   the toolbar says **Python · Ready**.
4. Use **Add cell**, or hover between two cells and click **Python**, **SQL**,
   or **Markdown** to add a cell there.
5. Click a cell's editor to enter code. Use **Run this cell** or **Ctrl+Enter**
   to execute it. **Cmd+Enter** also works on macOS.
6. Use **Run all** to run the document in order. It stops on an error; the
   adjacent **More ways to run** menu offers **Run all, continue after errors**,
   **Run cells above the selected one**, **Run selected and below**, and
   **Clear all outputs**.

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
**Python**, **SQL** or **Markdown**. A SQL cell shows its result name after
**as**; click it to rename the result. It shows the current type even when the cell is not selected.
SQL and Python syntax is highlighted as soon as the notebook opens.
Syntax colors follow your theme before and during editing.

## Save and organize

Changes save automatically; check that the toolbar says **Saved** before
leaving. Open **Cell actions** for **Move up** and **Move down**, or use the
drag handle to reorder a cell.
**Undo the last cell change** restores the last supported document edit.

On a wide screen the **Outline** runs down the right side of the notebook;
click an entry to jump to that cell. **Packages** in the toolbar opens the
package controls, and **Outline, variables and packages** opens the side
panel with live variables. The **Notebook menu** (the **...** in the toolbar)
has **Outline**, **Variables**, **Packages**, **Download as .ipynb**,
**Keyboard shortcuts**, **Undo the last cell change**, and **Clear all
outputs**. The bar at the bottom shows how many cells there are, how many are
running, and the runtime's CPU and memory use.

## Runtime controls

Open the runtime status menu (**Python · Ready**) to stop the runtime or restart its kernel.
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
  After you edit a cell or restart the runtime, its output is dimmed and marked
  **Out of date, run again to update**.
