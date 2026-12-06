---
title: AI Monitoring
description: Track AI token usage across LakeStudio, the assistant, and AI SQL functions, by day, action, model, and user.
---

## What it is

**AI Monitoring** counts the AI work LakeSpace records: saved assistant and LakeStudio
turns, and AI SQL functions such as `AI_COMPLETE`. It shows how many
**tokens** (the units AI providers count and bill by) were used, by whom, and
for what.

It is a usage record, not a bill. LakeSpace does not estimate missing token counts
and does not calculate money.

## Before you start

Use an administrator role, such as `ACCOUNTADMIN`.

## Open the page

In the sidebar, under **Monitor**, click **AI
Monitoring**.

## Choose what to look at

Use the filters at the top:

| Filter | Choices |
| --- | --- |
| **Period** | **Today**, **Last 7 days**, **Last 14 days**, **Last 30 days**. |
| **Source** | **All sources**, **Studio / Astro**, **AI Functions**, or **Measured AI function tokens**. |
| **Model** | **All models** or one model. |
| **User** | **All users** or one person. |

**Clear filters** resets them. The page refreshes itself every 60 seconds while
**Auto-refresh** is on; **Refresh** updates it at once.

## What the page shows

| Section | What it tells you |
| --- | --- |
| **Reported tokens**, **Input / output**, **Observed activities**, **Token coverage** | The totals for the period (coverage is the share of activities that reported their tokens), compared with the previous period. |
| **Daily token usage** | Input and output tokens per UTC day. Today is still in progress. Open **Daily breakdown** for the exact numbers per day: **Input**, **Output**, **Total**, **Activities**. |
| **By model** | Tokens per model. Click a model to filter the whole page by it. |
| **By action** | Tokens per kind of action, with **Avg. tokens**, **Missing totals**, and **Failed**. |
| **Usage summary** and **Top users** | The period compared with the previous one, and the people who used the most tokens. Click a name to filter by it. |
| **Activity history** | Each activity, most recent first. |
| **Data coverage and definitions** | Which sources were available for this period and the previous one, and how the numbers are counted. |

An **activity** is one saved assistant turn or one audited AI SQL statement. It
can include several calls to the provider.

On the LakeSpace engine, an **AI Functions** activity lists the functions a
statement actually called, as the engine reported each call. If any call was
refused or failed, the activity shows that status.

## Limits

- Activities whose provider did not report token counts are listed but left
  out of the totals. **Token coverage** tells you how complete the totals are.
- Dates are UTC.

## Export token counts

Choose **Export**, select a period and choose hourly or daily rows. Select the
breakdowns you need and choose **CSV**, **JSON** or **Parquet**. **Person and role**
includes user names and the role recorded for each activity. Records without a
reported role leave that column empty. The download contains usage counts.
If a source is unavailable or the period exceeds the record limit, choose a
shorter period or retry when the source recovers.
