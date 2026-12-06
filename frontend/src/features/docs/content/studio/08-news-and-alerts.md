---
title: News and alerts
description: Read LakeStudio's daily News edition, choose past editions, set your desks, and work monitor alerts.
---

## What it is

**News** is a daily newspaper in Studio that reports material changes in the
business, drawn only from the Semantic Views your role can read. Each edition
is numbered, and every figure in it was checked again for your role before it
was shown to you.

**Monitor alerts** is the alerts desk next to it: what the monitors caught,
with the measures, timeline and investigation behind each alert.

## Before you start

News is a managerial page, so it is **off** for every user until an
administrator switches it on for that user. The setting is per user: in the
LakeSpace sidebar, under **Governance**, click **Users**, open the user, and
turn on **Studio News**. Ask your administrator if you need it.

News access never widens data access: it shows only changes in data your
active role may read.

## Set up News for a Semantic View

The owner of a Semantic View chooses what its desk reports.

1. Open the view from **Semantics → Semantic Views**.
2. In the header, switch on **News** (**Publish News from this view**).
3. Fill in the settings:
   - **Paper name** is the name on the masthead, such as **Toko Nusantara
     Daily**. Leave it empty to show **News**.
   - **Metrics to watch**, **Break down by**, **Record count metric** and
     **Date** choose what the desk compares.
   - **Mark business events from** picks a dimension, such as a courier, whose
     leading value is followed in each city or channel. A day when it changes
     is marked on that story's chart. Choose **No event marks** to skip it.
   - **Press a new edition** sets how often a new edition is pressed.
4. Click **Save and switch on**.

## Read the front page

1. In LakeStudio's left sidebar, click **News**.
2. The newest edition opens. At the top are the paper's name, the edition
   date and number, when it was pressed and how many checks ran.
3. Under the masthead, up to three business conditions show today's value,
   the change against the usual level and a small trend.
4. The desk bar lists one desk per Semantic View with its story count. Click a
   desk to show only its stories, or **All desks** to show every desk again.
5. The lead story fills the left column. Hover the chart to read each day's
   value, and use **7 d**, **30 d** or **90 d** to change the days shown. For a
   story about one city or channel, a grey line shows the average of the
   others (for example **Other cities**). A dashed mark labels a business
   event, such as the day the leading courier in that city changed.
6. **In brief** on the right lists the other front-page stories. The ticker at
   the bottom runs every story in the edition.

Scroll down to read each desk. When a desk's story names a city and LakeSpace
knows where at least two of the compared cities are, the desk shows a small map:
each dot is sized by the day's value, the story's own city carries its colour
and other cities above their usual level are marked. A slim masthead with the desk names and a
reading-progress line stays at the top while you scroll.

## Read a story

Click a headline to open the story. The page shows:

- an outline under **On this story** to jump between sections
- what happened, where it moved, why it matters, the same weekday in past
  weeks, what to check and the business rules behind the figures
- the verification panel, which lists each check that confirmed the story
- related stories that share the same measure or slice

Hover a highlighted number to see how it was calculated. Select text in the
story to **Ask Astro**, **Add to brief**, **Share** or **Copy** it. Type a
question in **Ask Astro about this story**, or press **/** to jump there, and
a new Studio chat opens with your question. **Investigate in Studio** starts a
Studio Mission for the story.

Mark a story **More like this** or **Less like this** to shape what the next
edition puts first.

## On a phone or tablet

On a phone, LakeStudio shows tabs along the bottom of the screen: **Chat**,
**News**, **Dashboards**, **Files** and **More**. **More** is a page with
your name, **Artifacts** (how many you have), **Capabilities**, **Memory**
(how many memories are saved), and under **Account**: **Role**, **Appearance**,
**Back to LakeSpace** and **Sign out**. **Role** shows your active role; tap
it to open **Switch role**, search your roles and tap one. New answers use the
role you pick; open chats keep the role they started with.

- The News front page shows the masthead, the business conditions as a strip
  you can swipe, the lead story with its chart and three stories **In brief**.
  Tap the chart to read one day's value; touch and slide to compare two days.
- A story opens on its own page. **Back to the front page** returns to the
  paper. The bookmark button (**Keep stories like this**) works like **More
  like this**, and the share button shares the story. **Ask about this story**
  at the bottom starts a Studio chat about it.
- The bell in the app bar opens your notifications. See
  [Notifications](/docs/getting-started/navigating#notifications).

On a tablet, the sidebar is a narrow strip of icons. The front page shows the
business conditions as cards, the lead story on the left and **In brief** on
the right.

## When the edition updates while you read

If a newer pressing changes the numbers on screen, nothing moves under you. A
notice, such as "Updated 2 min ago", says what changed. Click **Show what changed** to load the new numbers,
which are marked where they moved, or keep the numbers you are reading.

## Choose an edition

1. In the top bar, click the edition button (for example, **Today ·
   Edition 12**).
2. Pick a day in the calendar. A red dot marks a day with a critical story; an
   amber dot marks a day with only material stories.
3. Use the arrows beside the button to step one day back or forward.

The calendar shows a day's lead story only when that edition has already been
checked for your role. Open the edition to see its stories.

## End of the edition and your desks

At the bottom of the paper, **End of edition** shows how many stories you have
read, what to watch in tomorrow's edition and the stories still unread. Use
**Previous day** to read the day before, or **Back to the front page**.

Click **Your desks** to set the paper for yourself:

- drag desks into your own order, or move one with the arrow keys
- switch a desk off to hide it; hidden desks still raise critical stories
- choose whether **Critical only** or **Material and up** reaches the front page
- switch off **Learn from More like this** to keep the edition's own order
- see the **Edition time**, when the next edition is pressed, in the view's
  own time zone
- switch on **Email me critical stories** to ask for an email when Astro
  verifies a critical story. Your choice is saved; sending the email is not
  available yet

Click **Save**. Your settings are your own and do not change what anyone can
read.

## Work monitor alerts

1. In the top bar on the News page, click **Monitor alerts**. The number on the
   button counts alerts that are still open.
2. Choose **Open**, **Resolved** or **Dismissed** to filter the list.
3. Click an alert to see its state, the measures, who owns it and its
   timeline. The measures table shows the alert's own measure and up to three
   related monitors on the same view, each with its unit, the week before, the
   current value and the change. A change in a percentage is shown in points
   (**pts**). The owner is the role the monitor runs for.
4. Every alert moves along six steps: **Triaged**, **Investigating**,
   **Decision pending**, **Action in progress**, **Observing the outcome**,
   **Resolved**. Once the newsroom groups the alert into an incident, the steps
   follow the incident. When an alert is tied to a News story, the caption says
   **linked to a News story**.
5. Click **Investigate** to rank the likely drivers, **Mark resolved** or
   **Dismiss** to close the alert with a reason, or **Reopen** a closed one.
6. Click **Manage monitors** to change what the monitors watch.

## Limits

- Only an administrator can switch News on or off for a user.
- News and alerts cover only the Semantic Views your active role can read.
- Email delivery of critical stories is not available yet; only your
  preference is saved. Editions are pressed on each Semantic View's own
  schedule, not at a personal time.
- The city map appears only for cities LakeSpace knows the location of.
- A story about one city or channel shows the comparison line, the map and
  other cities' figures only to a reader who may read the whole view.
