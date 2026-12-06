---
title: Create and configure an agent
description: Give a Studio agent its instructions, resources, and a published configuration.
---

## What it is

An agent answers questions in [LakeStudio](/docs/studio/what-is-studio).
Its configuration describes the work it should do and the tools and resources
it may use. Each Studio turn uses one selected agent.

## Before you start

You need an AI provider available to your account. For questions about business
data, prepare a Semantic View and make sure your active role can read its
sources. An agent's configuration does not grant access to the owner's data.

## Create an agent

1. Open **AI → Agents** and click **New agent**.
2. Enter a **Name** that describes its job and, under **What should it answer?**,
   a short description. Optionally choose its **Main source**, a published
   Semantic View, then click **Create agent**.
3. Open its detail page and select **Configuration**.
4. Under **General**, review **Display name**, **Description**, and **Analysis depth**.
5. Use **Instructions** for directions that affect answers. The description is
   shown to users; it does not instruct the agent.
6. Review **Tools**, **Resources**, **Skills**, and **MCP** for the capabilities
   the agent needs.

The runtime adjusts its own routing and recovery. **Analysis depth** controls
the amount of analysis the agent can do; it is not a choice between agents.

## Save and publish

1. Click **Save** after editing the configuration.
2. In **Version history**, compare **Saved draft** with **Active configuration**.
3. Review the changed fields, then click **Publish selected version**.
4. Check the **Agent version published** confirmation.

Saving a draft and publishing it are separate steps. The published
configuration is the one to check before testing the agent in Studio.
History can describe configuration references whose dependencies have since
changed; check the resources as well as the saved settings.

## Try the agent

Click **Open in Studio**. Ask a question with a clear period and measure,
then inspect the evidence supporting the answer. See
[Ask questions](/docs/studio/ask-questions) for the conversation workflow.

Use **Access** to review sharing, **Observability** to inspect runs, and
**Improve** to review quality. Sharing the agent does not replace the active
role's permissions on its underlying data.

To verify a published Semantic View, use a role assigned to your account that
can read its sources. Assigning a role to an agent does not assign that role
to you; missing role or source permissions keep the access check from succeeding.

Agent usage groups activity by UTC calendar day, including today. The totals
and daily chart cover the same selected period.

## Observability

**Observability** lists conversations with the agent, newest first. Filter them
by date, person, role, status or model, and group them by person or show one
list. Each row shows the role the question was asked under, its turns, tool
calls, tokens, answer time and status: **Completed**, **Running**,
**Step failed** or **Guard refused**.

You see your own conversations. A security administrator (active role
`ACCOUNTADMIN`, `SECURITYADMIN` or `security_admin`) also sees other people's,
read only. Each time a security administrator opens another person's
conversation, LakeSpace records it in **Audit** before showing any of it. An
agent's owner who is not a security administrator sees only their own
conversations and the agent's usage figures, never other people's messages.

Open a conversation to see its trace:

- **Conversation** shows the chat as LakeStudio shows it, with the selected
  turn highlighted: **Thought for** and the tool cards, the sources under the
  answer, and the answer's time, steps and tokens. When you select a step in
  the trace, a blue label such as **Step 5 · SQL execution** marks the part of
  the answer it belongs to: the thought for a model call, or the card of the
  tool it ran or the call a policy refused. Collapse the pane to a column of
  turn numbers, or click the expand icon to read the whole conversation. Turn
  on **Show trace** to go back.
- **Thread details** lists each turn and its steps: planning, routing, skills,
  attachments, Semantic View context, SQL execution, tool calls, guard
  decisions, result review and the answer, each with its time and place in the
  turn.
- **Trace detail** shows the selected step: the question and files, the
  instructions the model received (secrets show as **redacted**), the model call,
  the tools it picked, generated SQL, errors and retries, usage and the raw
  events. An image attachment appears as a file-type tile. Its details show
  the filename, size and recorded dimensions. A spreadsheet or CSV shows its
  row count when available. **Raw JSON** shows the recorded step.

Click the search icon to find steps by name or detail; use the arrows to move
between matches. A conversation in Observability is read only: nothing in it
can be answered or run again.

On a phone the conversation opens as its own page with three views: **Chat**,
**Steps** and **Detail**. **Steps** lists the steps of one turn with their
time; tap the turn at the top to pick another. Tap a step to open it in
**Detail**, and tap back to return to the list.

API clients can read a conversation's run ID from the streaming response
header `X-LakeSpace-Run-ID`.

## Concurrent changes and scheduled reports

If a saved configuration or workflow changed while you were editing it, reload
the latest version and compare your changes before saving again. A conflict
does not mean your earlier edit replaced someone else's work. During maintenance,
wait until changes are available again before retrying a save.

Scheduled reports keep the owner's selected role. A lost role assignment or an
unavailable data source can stop a run. If a delivery is marked **VERIFYING**
or **BLOCKED**, ask your administrator to check its outcome before creating a
replacement schedule. LakeSpace does not automatically repeat an external delivery
whose outcome is unknown.

To delete an agent, click the trash icon on its page, or **Delete agent** in the
⋯ menu of its row in **Agents**, and confirm **Delete agent**; this
cannot be undone. Deleting an agent also removes its active memories. If cleanup fails, the agent
and its memories stay available so you can resolve the error before trying again.
