---
title: Capabilities
description: See the skills, connectors and memory that shape every LakeStudio chat, and start a new skill.
---

## What it is

The **Capabilities** page shows what Astro can do and what it knows about you.
All three tabs shape every chat:

- **Skills**: written instructions that teach an agent a repeatable piece of
  work, such as how your team builds a monthly sales review.
- **MCP Connectors**: connections to other internal tools, managed by your
  administrator.
- **Memory**: the facts the selected agent has saved from your messages.

## Open Capabilities

1. In LakeStudio's left sidebar, click **Capabilities**.
2. Choose **Skills**, **MCP Connectors** or **Memory** in the tabs at the top.
   Each tab shows how many items it holds.

## Skills

The **Skills** tab lists the skills you own. Type in **Search skills** to find
one by name. Click a skill to open and edit it.

To add a skill, click **Create with chat** (write the skill together with
Astro in a conversation) or **Upload a skill** (add a SKILL.md you already
wrote).

### Upload a skill with its files

1. Click **Upload a skill**.
2. Drop or choose one SKILL.md, together with any files it refers to. A
   reference file can be CSV, TSV, Markdown, text, JSON or YAML, for example a
   small lookup table of refund reasons. The skill and its files together can
   be up to 5 MB.
3. Check the **Name** and **Description** read from SKILL.md. **Files in this
   skill** lists each file; click its remove button to leave one out.
4. **Verify your skill** on the right checks the skill. Fix anything it
   reports, then click **Check again**.
5. Under **Try it**, type a question the skill should answer and click **Try
   the skill**. Your usual Studio agent answers in a new chat named **Try**
   and the skill name, with the skill loaded but not saved. The result shows
   whether the skill was used, how many queries ran and how long it took.
6. Click **Save skill**.

The agent reads a reference file only when it uses the skill, and only for you
or an agent you share the skill through. A very long file is shortened in what
the agent reads, which it is told.

To edit or delete a skill, click **...** (**Actions for** the skill) and
choose **Edit** or **Delete**. Delete asks you to confirm.

When you have no skills yet, the tab shows **Get started with skills**.
Built-in skills are always available and are not listed here.

## MCP Connectors

This tab lists the internal connectors your administrator has made available.
Each one shows **Listed** when it is available or **Disabled** when it is
switched off. You cannot add connectors here.

## Memory

The **Memory** tab lists what the selected agent remembers about your work,
under your current role. Each row shows the fact, where it came from (for
example **From your message** and the date) and its scope: **This agent**, or
**Shared definition** for a fact shared as verified knowledge. Type in
**Search memory** to narrow the list.

Click **...** on a row to review the knowledge behind it, propose it as a
business rule, or delete it. Delete asks you to confirm. You can also open this
tab from **Memory** in your account menu.

## Limits

- Connectors are listed here for reference; only an administrator manages
  them.
- Memory belongs to one agent. Pick an agent in a chat first; until then the
  tab says **Choose an agent first**.
- You cannot add or edit a memory here. Teach the agent in a conversation
  instead.
