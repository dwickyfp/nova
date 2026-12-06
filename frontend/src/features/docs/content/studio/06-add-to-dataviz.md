---
title: Add an answer to Dataviz
description: Turn a chart or table from an agent's answer into a live chart on a native Dataviz dashboard.
---

## What it is

**Add to Dataviz** takes a chart or table from an answer and places it, as a
live chart, on a native dashboard in [Dataviz](/docs/dataviz/what-is-dataviz).
LakeSpace rebuilds the chart from the exact query that produced the answer, not from
a picture of it. Everyone who opens the dashboard later sees only the rows
their own role allows.

## Before you start

- The answer must be finished.
- To add to an existing dashboard, it must be one you can edit.

## Steps

1. In the answer, find the chart or table and click **Add to Dataviz** at its
   top right.
2. The **Add to Dataviz** window names the chart and, when LakeSpace knows it, its
   **Business meaning**.
3. Keep **Existing dashboard** selected, type part of the name in
   **Search dashboards you can edit**, and click the dashboard in the list.
   To start a new dashboard instead, choose **New dashboard** and type its
   **Dashboard name**.
4. Click **Add chart** (or **Create and add** for a new dashboard).
5. A message confirms the chart was added. Click **Open in Dataviz**, or click
   **Dashboards** in the Studio sidebar: it now shows the dashboard the chart
   went to.

LakeSpace saves the query as a dataset of that dashboard, adds the chart in the
first free space, and keeps both in the dashboard's history. The chart gets a
short title from what it shows, such as "Revenue by region"; rename it in the
editor if you like. You can then move,
resize or edit the chart like any other. See
[Build a native dashboard](/docs/dataviz/native-dashboards).

## Limits and errors

- The button does not appear for results LakeSpace cannot rebuild, for example an
  answer that was not produced by a query, or a map.
- If the dashboard was changed by someone else at the same moment, LakeSpace tries
  again once; if that also fails, the message asks you to try again.
- Adding the same answer to the same dashboard again does not add a second
  copy: the message says the chart is already there. A chart with a different
  title from the same answer reuses the dashboard's existing dataset.
