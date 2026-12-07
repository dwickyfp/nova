---
title: Search records by text
description: Build a search index over text columns and find matching records.
---

## What AI Search does

An index selects the table and text columns you can search. Results show
matching text and the source record's key. Search does not change those records.

## Before you start

Your active role needs access to the source table and the columns in the index.
To create or rebuild an index, use its owner account or an authorized administrator.
Text search needs no AI provider. Meaning-based search needs a configured
embedding model: a model that turns text into values used to compare meaning.

An index is built by the AI Search service, which reads the source table
under its own role, `ai_search`. On a LakeSpace engine deployment, an
administrator grants that role `SELECT` on each table you index. Without it the
build fails and the version shows **FAILED**. Search results still show only
records your own role can read.

## Search an existing index

1. Open **AI → AI Search**.
2. Enter words or a question in the search bar at the top, such as `billing`.
3. Open the index picker and type in **Find an index**. Choose a ready index or **Search all indexes**, then click **Search** or press Enter. Searching all indexes groups matches by source index.
4. Read the results. Each result shows its first text column as a title, the
   other text columns below it, the source record's key and a **Match** score.
   The line above the results says how many records matched and how long the
   search took. If no records match, try a word present in the indexed columns.

An index with an embedding model searches by text and meaning together. An index
without one searches by text only.

## Read the index list

**Indexes** lists every index your role can read: its **Source**, the number
of records in the version in use (**Chunks**), when that version finished
(**Refreshed**) and its **Status**. **Ready** means it can be searched.
**Indexing** means a version is still building; an index with no finished
version shows **Building** and cannot be searched yet.

## Create an index

1. Click **New index** and enter a **Name**.
2. For **Files in a stage**, choose the **Stage**, optional **Folder**, **File types**, **Refresh** and **Run as role**. Scheduled runs check that you still hold the role and that it can read the stage.
3. For **A table column**, choose the **Source relation**, **Key columns** and **Search text columns**. Optionally select **Filter columns**.
4. Select an **Embedding model** for meaning-based search or leave it at **Lexical only** for text search. Stage file embeddings require an administrator to allow the selected role to use that provider.
5. Click **Create index**. If a stage run shows **Paused**, read its reason, restore the necessary access, and retry the failed version from the index menu.

Stage search reads selectable text from PDFs, Markdown and Word documents. Search checks the viewer’s current stage access and verifies that the matched passage still exists.

A newly created index shows **Indexing** until its first version is ready.
When you choose a stage folder, the dialog counts matching files your active role can list. If you have built the same source with the same role and embedding model before, it also shows how long the last first build took.

While a stage index is building, the index picker shows the percentage of matching files processed once the first batch finishes.

## Refresh and remove

Point to an index row and open its **⋯** menu. **Rebuild** requests a new
version from the source. A version built with the same embedding model
replaces the one in use when it is ready. A version built with another model
waits until you choose **Use version N** in the same menu, and a failed build
offers **Retry version N**. **Delete index** removes the search resource, not
the source table.

## Limits and errors

- Key, text and filter columns must be distinct. A missing or inaccessible
  source column prevents creation or use.
- Results remain subject to the current role's access to the source.
- A build may fail even after it was accepted. Check the version status;
  changing the source or choosing a valid model may be needed before rebuilding.
