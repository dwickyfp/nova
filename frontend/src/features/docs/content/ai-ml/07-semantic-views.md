---
title: Semantic Views
description: Define business measures and breakdowns, check a draft, and publish it for agents and BI.
---

## What it is

A Semantic View gives data shared business meaning. A **measure** is a number,
such as total revenue. A **breakdown** is a field used to group that number,
such as store or sale date. Agents and BI use the published definition.

## Before you start

Your source tables must exist and be readable under your active role. Know what
one row represents and which columns identify it. Creating a view does not
grant access to its sources.

## Find a view

**Semantics → Semantic Views** lists the views you can read. Each row shows
what the view covers, how many tables it reads and in which database, its
**Metrics** and **Dimensions**, and **Queries · 7 d**: how many times anyone
queried it in the last seven days. The count never says who asked or what.
Use **Search views**, **All**, **Published** or **Drafts**, and **Owner** to
narrow the list. Click a row, or **Open** in its **⋯** menu, to open the view.

## Build a draft

1. Open **Semantics → Semantic Views** and click **New view**.
2. On **Tables**, enter a **Name**, choose the **Database** and select the
   tables the view reads. Only tables your active role can read are listed,
   each with its row count and key. Click **Next**.
3. On **Relationships**, keep the joins LakeSpace found where one table holds
   another table's key. Clear any that are wrong, then click **Next**.
4. On **Metrics**, keep the suggested metrics (a count for each table with a
   key and a sum for each number column) and the suggested dimensions (text
   and date columns). Click **Next**.
5. On **Review**, check the summary and click **Create draft**. The view
   opens as a draft.

Masked columns stay masked for every role that queries the view.

To set every field, expression and key by hand, open the builder from
**Build one field by field** on an empty list, or go to the builder page
directly. Its **Import a definition (advanced)** section saves an existing
Ossie YAML or JSON definition as a draft when you click **Import as draft**.

## Import and export Ossie YAML

**Import Ossie YAML** (in the **...** menu on **Semantic Views**) creates a published view from an
Apache Ossie model: choose the **Database** (`<catalog>.<database>`), upload or paste
the YAML, click **Validate**, then **Create**. Problems are listed with their
place in the YAML. **Export Ossie YAML** in a view's header downloads the
view as Ossie YAML. Your role needs **CREATE SEMANTIC VIEW** on the schema.
See [Semantic views from Ossie YAML](/docs/sql/semantic-views-from-ossie-yaml)
for the SQL procedures, the mapping and every error.

## Check and publish

1. In **Versions**, click **Check** for the draft.
2. Resolve blocking problems. Review suggestions even when the check passes.
3. Click **Make live** for the checked version.
4. Open **Overview** and confirm that **At a glance** identifies the live
   version.

A saved draft is not live. Publishing selects the version used by agents.
Source changes or missing access can still prevent a query from running after
a definition passes validation.

## Read a view

Open a view from **Semantic Views**. The header has **Export Ossie YAML**,
**Query** and **Edit**. The tabs across the top are **Metrics**,
**Dimensions**, **Relationships**, **Definition**, **Versions**, **Overview**
and **Try and improve**. The version picker at the end of the tab row chooses
which version the page shows.

**Metrics** lists each metric with its definition, format and table. Click a
row to open it on the right: **Details** shows its description, expression and
settings, **Preview** runs it on a live version under your active role, and
**Lineage** shows the table and fields it is built from. **Dimensions** works
the same way for the fields people break numbers down by. Use the search box
and the **Table** filter to narrow either list.

## Try a question and run a query

In **Try and improve**, **Try a question** shows how the selected version
interprets a business question. It does not run the question on the data.
**Health check** reports definition quality, **Approved examples** holds
reviewed examples, **Concepts** connects the view to business definitions and
**Suggestions** holds proposed improvements. **Definition** shows everything
the version defines.

On **Overview**, under **Explore the numbers**, choose **Numbers**, **Break
down by**, and any available **Filters**, then click **Show results**. This
runs a published version using your active role. A source column must be
defined as a breakdown before it can be used to group the result.

## Versions and BI

**Edit** in the page header, or **Use as draft** in **Versions**, loads a
saved version into **Edit definition directly (advanced)** on **Definition**. Changes create a new
version instead of rewriting published history.

Each row in **Versions** shows who saved the version, when, and what changed
since the one before. When a version drops or redefines a metric, the summary
adds how many dashboards use those metrics, such as **6 dashboards affected**,
so you can check them before publishing. The count includes dashboards you
cannot open; it names none of them.

**BI datasets** shows the datasets associated with the published view. Review
these before building [charts](/docs/dataviz/native-dashboards) from its measures.

## Limits and errors

- A view with no live version cannot run **Explore the numbers**.
- Unknown measures or breakdowns are validation errors. Check the selected
  version's definitions rather than guessing a column name.
- A metric without a default time dimension needs an explicit date definition
  before time-based questions can be resolved reliably.
- A successful preview describes a plan; only a completed query supplies data.

## Verify a reviewed example

When you add or validate a verified query on LakeSpace, your active role must
be able to read every source in both the semantic plan and the supplied SQL.
Verification checks the joins, projections, filters, grouping and ordering
before the example can count as a match. A missing source or a missing grant
leaves the example unverified.

Legacy models with verified SQL stay available to their owners during
migration. The migration report lists the model ID and owner for each model
that needs an owner-run import before cutover.
