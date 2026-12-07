---
title: Ask a question
description: Choose an agent, ask a question in plain language, and read the answer and how it was found.
---

## What it is

On the **Agent** tab you type a question, such as "Show net revenue per month
from May to October 2026 as a line chart", and the selected agent finds the
data, runs the query for you, and writes the answer. You do not need to know
SQL or table names.

## Before you start

- Open LakeStudio: in the LakeSpace sidebar, click **Studio**.
- Check the role under your name in the bottom-left corner. The agent answers
  only from data that role may read.

## Steps

1. Click **New chat** in the left sidebar.
2. Below the message box, click the agent button (it shows the current agent,
   or **Select an agent**) and choose an agent from the **Agents** list. Pick
   the one whose description matches your question, for example a sales
   agent for revenue questions.
3. Click in the box that says **Ask a question about your data** and type your
   question.
4. Press **Enter** to send. Press **Shift+Enter** if you want a new line
   instead.
5. Watch the agent work. Next to the agent's name, **Working** and the
   seconds so far show that it is still running; when it is done this reads,
   for example, **Answered in 38 s**. Click **Stop** (the square button in the
   message box) to cancel. A running step also has its own **Stop the run**
   button. Stop also cancels a **Reconsider this answer** pass. Under the
   message box, "Stop keeps what is done so far. Running queries are
   cancelled." reminds you what Stop does. A stopped answer shows a bar that
   reads "Stopped before the answer finished." with **Continue**, which asks
   the same question again.

### Suggested questions on a new chat

A new chat lists suggested questions. They are questions your data team has
checked on the Semantic Views your active role can read, so a view you cannot
read never adds a suggestion. Each suggestion shows where it comes from, for
example "sales_semantic · refunds". Tap or click one to send it. When no such
question exists, the agent's own sample questions appear instead.

Under the suggestions, **Continue where you left off** shows your three most
recent chats and artifacts, newest first. Click one to open it.

After you switch to another role, a new chat starts with a note such as "You
switched to ANALYST. Answers and suggestions now use the data ANALYST can
see." Click **Dismiss** to hide it; it also goes away once you ask a question
with the new role.

### What appears while the agent works

Steps appear in the order the agent takes them, as soon as each one starts:

- **Understanding the request**: the first step names the data and the number
  of skills the agent is choosing from, for example "Understanding the request:
  weighing the Sales orders data and 6 skills". With some AI models this step
  takes several seconds.
- **What the agent is about to do**, in one sentence, before it runs a step.
  For example "I will compare revenue by region first." These sentences never
  contain figures. Figures come only in the checked answer.
- **Thinking**: some AI models write a short summary of their thinking. When
  the model sends one, it appears under **Thinking**, with the latest words
  shown as they arrive. When the model is done it reads, for example,
  **Thought for 6 s**. Models that do not send a summary show no such block.
  The summary is for you to read: the agent does not reuse it in later
  answers, and credentials and keys are removed from it before it is shown.
- **Each tool call** on its own card, such as **Query data** or **Load
  skill**, with what it reads from and the role it runs as (for example
  "sales_semantic · as FINANCE"). A card shows how long the call took, the
  **SQL** that ran, a short **Output**, or why it failed. A call that waits
  for your approval says **Awaiting approval**. A call that a LakeSpace policy
  refused before it ran says **Blocked by policy** and gives the reason, for
  example that phone numbers are masked for your role.

The answer text appears only after its figures were checked against the
results the agent received, so a number you see in an answer never changes
afterwards. A short note under the answer says "Figures checked against the
results". When a figure could not be found in the results, it is left out and
the note adds "unsupported ones were left out".

## Choose the model

Next to the agent button, **Default model** shows which AI model answers. The
agent's own model answers by default. Click it to pick another model your
administrator has set up; the choice applies to the next messages in this
chat. **Answer details** under each answer names the model that wrote it.

## Use a skill or a command

Type **/** at the start of the message box to open the skills list above the
box. It shows **Your skills**, **Shared by your team** and **Built-in**, with
a short description beside the highlighted skill. Keep typing to narrow it.
Use the up and down arrows to pick one and press **Enter** or **Tab** to
insert it, or click it. Press **Esc** to close the list. **Manage skills in
Capabilities** opens [Capabilities](/docs/studio/capabilities). Skills you
turned off there are not listed.

Two commands appear once you type a word after **/**:

- **/deep-research** followed by your question breaks the question into
  several investigations and writes a report. It takes a few minutes; a card
  above the message box shows its progress and opens the report when it is
  ready.
- **/create-skill-with-chat** starts writing a skill with Astro. Type the task
  you repeat after the command and press **Enter**.

## Mention data or a file with @

Type **@** anywhere in the message to list the semantic views your active role
can read, their metrics, and the files in [My files](/docs/studio/my-files).
Choosing a semantic view writes its name into your question; choosing a
metric (marked **Metric**) writes the view and metric, such as
`@finance_semantic.margin_by_category`. Choosing a file attaches it to the
message. Tables are not listed: agents answer from semantic views and
the business ontology.

On a phone, **@** opens the **Mention** sheet. Type in its search field to
narrow the list; the text after **@** in your message changes with it. Tap a
view, metric or file to choose it, or **Close** to keep typing.

## Attach files

Click the paperclip (**Attach**) and choose **Upload from computer**, **From
My files** or **From a stage**. **From My files** opens **Attach from My files**: search, switch
between **Recent** and **All**, tick the files and click **Attach file** (or
**Attach 2 files**). Each attached file shows as a card with its type and
size, or "From My files" with its rows, sheets or pages; click **×** on a card
to remove it. A message takes up to three files: text, CSV, PDF, Excel
workbooks (.xlsx) and images. The agent reads each sheet of a workbook as a
table of values; formulas are not run.

**From a stage** opens **Attach from a stage**. Pick a stage under **Stage**:
the list shows only the stages your active role can read. Open a folder to see
its files, tick up to three and click **Attach file** (or **Attach 2 files**).
The file is read as you, under your active role, and its card says **From
@stage_name** with its size. A file of another type, or over the size limit,
is listed with the reason, for example **Over 32 KB**, and cannot be ticked.
If your role cannot read a stage's files, the picker says so and lists none.
Where your workspace cannot read stage files into a chat, **From a stage** is
turned off and shows **Not available**.

While a large file is read, its card shows **Reading** with how much is done.
A file that cannot be added stays as a red card that says why, for example
**Over 2 MB · not added** (text files take up to 32 KB). Click **×** to clear
it. If a file could not be read, click the retry button on its card to try
again.

On a phone, **Attach** opens **Add to this chat**: **Upload from device**,
**Take a photo** to use the camera, **From My files**, and **From a stage**,
which names the stages your role can read. Files stay in this chat; they are
not added to your data.

## Memory

The bookmark button at the right of the message box shows how many things
Astro remembers about you; hover it to read "Astro remembers 12 things about
you". Click it to open **Capabilities › Memory**. It shows **Off** when you
turned memory off for your chats.

## Read the answer

When the agent finishes you see:

- **The answer text**, written for a business reader.
- **Tables, charts or maps** when the answer rests on data. See
  [Charts in answers](/docs/studio/charts-in-answers).
- **Source data**: when the agent drew a chart, the rows it used are folded
  under **Source data (1 table)**. Click it to see them.
- **Sources**: a line under the answer says where the figures came from,
  **From a Semantic View** or **From a query on your data**, followed by
  numbered chips such as "1 sales_semantic · refund_rate". **Trusted** (with a
  shield) appears first when every figure came from a published Semantic
  View with strong evidence. Click a numbered chip to open that call in the
  steps above the answer; a chip for a web page opens the page.
- **Follow-up suggestions**: related questions under the answer, each with an
  arrow (for example "Net revenue by payment method"). Click one to ask it.
  They are saved with the answer and are still there when you reopen the
  conversation.

### See how the answer was found

When the answer is done, its tool calls fold into one line above the answer,
such as "Loaded revenue-analysis, ran 2 queries". Click it to open each call
again: what it read from, how long it took and, for data queries, the **SQL**
that ran.

### Read a result table

Amounts show with thousands separators and at most two decimals (for example
24,999,000 or 10,165,333.33), dates show as dates (Jun 1, 2025), and column
headings show as words (Shipping city). Identifiers such as IDs, codes and
years are shown exactly as stored. Hover over a heading to see the column's
name in the data. **Download CSV** keeps the values exactly as the query
returned them.

Steps and answer parts appear in the order the agent produced them. When the
agent writes part of the answer and then runs more steps, those steps appear
between the parts they came between, with their own summary line.

### When the role changes during an answer

If the agent switches your active role while it answers (for example because
you asked it to work as another of your roles), a line reads "Role changed to *role*. Earlier messages
are hidden because they belong to the previous role." Steps and text produced
under the previous role are removed, and the answer continues below the line
under the new role.

### Answer buttons

Under each answer:

| Button | What it does |
| --- | --- |
| **Copy answer** | Copies the answer text. |
| **Like answer** / **Dislike answer** | Tells the agent's owner whether the answer helped. |
| **Reconsider this answer** | Asks the agent to work the same question again. |
| **Answer details** | Shows the model used and the tokens the answer took. |

On the right of the buttons, a line such as "38 s · 3 steps · 12.4K tokens"
says how long the answer took, how many steps it ran and how much AI model
work it used. Click it to open **Answer details**.

## Share, rename or delete a chat

At the top of an open chat:

- **Share** lets you add a person by user name, or a role written in
  capitals (for example FINANCE). They see the questions and answers. Every
  result runs again with their own role, so they only see the rows their role
  can read. **Shared with** lists who has it; click the X next to a name to
  stop sharing. Until you share it, "Only you can see this chat."
- **More chat actions** (⋯) has **Rename** and **Delete chat**. Deleting a
  chat removes its questions and answers; artifacts it made stay in
  **Artifacts**.

## How the agent works out figures

- **A date without a year** means the year in the data. "Revenue in July"
  uses July of the year the data covers. When the data covers more than one
  year, the agent asks which one and offers only the years in the data.
- **Recent periods in older data**: "the last 7 days of the data" or "last
  week in the data" counts back from the last day the data has, not from
  today. The same happens when a recent period such as "this month" has no
  data yet. The answer names the dates it used. To keep today's dates, say so,
  for example "the last 7 days up to today".
- **Comparing periods**: name both periods, such as "June 2025 and July 2025",
  "this week against last week", or ask for "the trend by month". When the
  agent cannot read a comparison, it says "LakeSpace could not compare those
  periods as asked" and asks you to name both periods. A comparison with no
  period at all ("week over week" on its own) gets "A comparison needs a
  period to compare". After a query that cannot run as planned, the agent
  plans it again instead of repeating the same query.
- **Median and percentiles**: ask for "the median order value" or "the 90th
  percentile of order value". These work for measures that add up, average or
  take the highest or lowest of one value per record. A median of a count is
  not available.
- **What if**: "What if revenue grew 10%?" or "What if it doubled?" The agent
  takes the current figure from the data and works out the new figure and the
  change exactly. It does not estimate them.
- **Against an overall figure**: "Which city has the highest average order
  value, and how far is it above the overall average?" The agent fetches both
  figures and works out the difference or the percentage between them.
- **Worked-out figures** (a percent change, a difference, a what-if total)
  appear as their own table under the answer. A follow-up about the data, such
  as "Show the distribution", still uses the rows those figures came from.
- **Conditions that match nothing**: "orders shipped to Bandung" means orders
  whose shipping city is Bandung. If a combination of conditions matches no
  record, the agent says so, then gives the figure without the condition that
  left nothing, labelled as such.
- **Records with or without a value**: "orders that have a customer" or
  "orders with no shipping city" count the records where that value is filled
  in, or left empty.
- **A table the agent cannot use**: if you name a table or schema that this
  agent does not use, such as `analytics.sales`, the agent says first that it
  is not available here. Any figure it gives instead names the data it came
  from. It never shows data your active role cannot read.

## What the agent does on its own

A Studio agent works without asking permission. When your question needs it,
the agent runs its tools and takes actions itself: for example it calls an
outside tool, schedules an automation, creates an agent or a semantic model,
changes a Dataviz dashboard or a definition, or switches to another of your
roles. Each step appears in the answer's steps as it happens.

What stays in place:

- The agent works as you, with your active role. It reads only what that role
  may read, and every query goes through the same access policies, row filters
  and masks as your own.
- It never runs a statement that would change data from a question.
- On the LakeSpace engine, the SQL the agent runs is LakeSpace SQL. It lists
  views with `SHOW VIEWS IN SCHEMA database.schema` and reads a table's
  columns with `DESCRIBE TABLE database.schema.table`. LakeSpace decides
  whether a statement only reads, and refuses one that would change data
  before anything runs.
- Only an administrator connects outside tools, and an administrator can turn
  any tool off.
- Every tool call is recorded in the audit log under your name and role, with
  its inputs (passwords, tokens and keys are hidden).

When the agent schedules an automation, for example "Send a revenue summary
every morning at 7", the answer states only the next run and the time zone
that the LakeSpace scheduler returned, for example 07:00 in Asia/Jakarta. If the
schedule could not be created, the answer says "Nothing was scheduled." and
why. A failed scheduling step also shows its reason under **Tools used**, for
example "Automations run at most every 60 minutes." or "An agent has at most 20
automations. Remove an automation this agent no longer needs first." Each run
appears in **Recent**.

A scheduled automation runs with nobody there, so it only reads: it answers
from data and can call an outside tool whose server says it only reads, but it
never takes an action, calls any other outside tool, or schedules another
automation.

Answers from **Astro** work differently: Astro asks before an action that changes
something. See [Write SQL in the SQL Workspace](/docs/sql/sql-workspace).

## When the agent asks you

Sometimes the agent needs you to say what you mean before it continues. The
request appears in the answer, in the place where the agent stopped, and waits
for you. Only you can answer it: other people, and you under another role or
another sign-in, cannot.

| Card | What it asks | How to answer |
| --- | --- | --- |
| **Question** | Which of a few things you mean | Click a suggested answer, or type in **Your answer** and press **Enter** |
| **Form** | A few values, such as a revenue definition or a date | Pick a row for each described choice, fill in the other fields and click **Continue** |
| **Choose one** | Which of a few approaches to take | Pick a card (the agent may mark one **Suggested**) and click **Continue with this option** |

The agent's question sits above the card. Every card ends with "Your answer is
saved with this chat." On a question, form or choice, **Skip** lets the agent
continue with its own assumption, which it states in the answer. While a card
waits you can still attach files and change the model for your next message.

### After you answer

The card closes to one line, such as "You chose: By month". Click the line to
see what was asked. Conversations from before agents acted on their own may
show a closed approval line such as "You allowed this action"; it cannot be
answered again. The same line appears when you
open the conversation again from **Recent**.

A request waits up to 10 minutes; after that it shows "The request expired".
Clicking **Stop** while a request is waiting closes it as "Stopped before you
answered". An agent asks at most four times per answer, and never asks during
scheduled automations, where nobody is there to answer.

Requests belong to the login and active role that asked them. A pending
request cannot be answered from another login, even for the same account.

## Limits and errors

- When your active role cannot read a table the agent needed, its step shows
  **Denied** and a card names the role and the table, for example
  "ANALYST can’t read finance_db.gl_adjustments". The answer leaves that
  table out. If another role assigned to you can read it, the card offers
  **Switch to** that role; switching reloads LakeStudio under the new role,
  so ask again for a new answer. Otherwise ask your administrator for access.
- When you scroll up in a long conversation, **Jump to latest** (the round
  arrow above the message box) takes you back to the end.
- When the latest question failed, the bar under it shows why with **Retry**;
  when you stopped it, the bar shows **Continue**. Both send the same question, with the same attached files, again as a new
  message. The failed attempt stays in the conversation. A question reopened
  from **Recent** that had attached files does not offer **Retry**, because
  the files are not kept; attach them again and ask. Check the results of any
  actions before retrying.

- One agent answers each question. Studio does not hand a question from one
  agent to another.
- If the agent asks which metric you mean (for example two metrics with the
  same name in different areas) in its answer text rather than in a card,
  answer in the next message with the one you want.
- "The agent run stopped. Review saved steps before retrying." means the run
  was interrupted. Open the conversation again from **Recent**: anything the
  agent saved is shown. Check the results of any actions before asking again.
- "Saved run events are unavailable." means LakeSpace cannot replay all the saved
  steps for a completed answer. Open the conversation from **Recent** to
  review what remains. Check any actions before asking again; this message
  does not mean an action failed.
- "The run stopped because its progress could not be saved." means LakeSpace
  stopped the agent after a storage problem. A partial answer may remain on
  screen. Waiting requests close, and an unfinished tool is marked **Result
  not confirmed**. Review **Recent** and check any actions before trying
  again; an action may have completed even if its result could not be saved.
- "The run stopped because a check took too long to respond." means a
  security check while LakeSpace was updating the Mission did not answer in time.
  The steps so far were saved. Review **Recent** and check any actions, then
  ask again in a moment.
