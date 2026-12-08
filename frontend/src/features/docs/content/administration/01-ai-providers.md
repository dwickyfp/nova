---
title: AI providers
description: Connect AI model providers, register their models, choose the default assistant model, and map AI SQL functions to models.
---

## What it is

LakeSpace's AI features, such as LakeStudio, the Astro assistant, AI agents, and AI
SQL functions like `AI_COMPLETE`, call language models from an **AI provider**,
for example OpenAI or a model server you run yourself. The **AI Providers** page
is where an administrator connects those providers.

API keys you enter here are stored encrypted. After saving, LakeSpace only ever shows
a masked hint of a key, never the key itself.

## Before you start

- Your active role must be an administrator role, such as `ACCOUNTADMIN`.
  Having that role assigned is not enough while another role is active.
- Have the provider's endpoint address and an API key ready.

## Open the page

In the sidebar, under **Admin**, click **AI Providers**. The page has
two tabs: **Providers** and **SQL AI functions**, each with its count.
**Add provider** sits at the top right on both tabs.

## The Providers tab

Select a provider name to open its drawer. **Models** lists its registered models. **Usage** links to AI Monitoring for model activity. The **Settings** tab shows:

- **Name** and the stored **API key**, masked. **Replace key** lets you type a new one.
- **Endpoint**: the provider's default address, or **Custom endpoint** with an address you type.
- **Agents can use this provider**: when off, agents that people build cannot call this provider, even through the default assistant model. Astro can still use the default provider while it is active.
- **SQL AI functions can use this provider**: when off, AI SQL functions mapped to this provider fail with *This AI provider is turned off for SQL AI functions*.
- **Calls · 7 d**, **Errors** and **p50 latency**: how often this provider's models were used in the past seven days, the share that failed and the median response time. Counts are matched by model name.

Click **Save** to apply the name, endpoint, key and both switches. **Turn off**
stops every use of the provider, Astro included, and **Turn on** restores it.
You cannot turn off the provider that serves the default assistant model.
Choose another **Default assistant model** first. Each refusal is recorded in Audit.
The drawer's **...** menu opens **Edit type and parameters** and **Delete provider**.

At the top of the tab are two settings that apply to all of LakeSpace:

- **Default assistant model**: the model used by Astro and agents that have no
  model chosen. **First available model** lets LakeSpace pick. Choose a model and
  click **Save**.
- **Web search key**: the Tavily key that AI agents with web search turned on
  use to search the public web. When a key is saved, it shows **Set** and a
  masked value, with **Replace key** and **Remove** buttons. When none is
  saved, it shows **Not set**; type the key and click **Save key**.

Below them, each provider is a row with its name, type, whether a key is
stored, the models it serves and **Active** or **Off**. Click a provider to
list its models under **Models on** *provider*, with each model's **Display
name**, **Type**, **Max tokens / size** and **Status**. With more than five
providers, use **Search providers or models** and the type filter to find one.

### Add a provider

**Add provider** has three steps: **Provider**, **Connection** and **Models**.

1. Click **Add provider**.
2. Choose **Anthropic**, **OpenAI** or **OpenAI compatible** (any server that
   speaks the OpenAI API, such as vLLM or Ollama), then click **Continue**.
3. Type a **Name**, for example `anthropic_backup`. **Change** goes back to
   the provider choice.
4. Type the **API key**. It is stored encrypted when you save; nobody can
   read it back, including you. A compatible server may not need one.
5. Leave **Endpoint** on the provider's default, for example **Anthropic
   default**, or choose **Custom endpoint** and type the address. An OpenAI
   compatible provider always needs an address.
6. Click **Test connection**. On success it says how long the provider took
   to answer and how many models it offers, for example *Connected in 412 ms ·
   3 models available*. On failure it says why, for example *Cannot connect to
   ... check endpoint URL and network*. See
   [Endpoint refusals](#endpoint-refusals) for the other reasons.
7. Click **Continue**. **Models to add** lists the models the test found, all
   ticked. Untick the ones you do not want. They are added as text models
   (LLM); change a model's type or limits from the provider afterwards.
   Without a test, add models later from the provider's menu.
8. Optionally type **Default parameters** as JSON, then click **Create
   provider**.

**Back** returns to the previous step. If a picked model cannot be added, the
provider is still created and a message names the model.

### Add a model to a provider

1. In the provider's **...** menu, click **Add model**, or click **Add model**
   above its models.
2. Type the **Model name** exactly as the provider names it, for example
   `gpt-4o`, and optionally a **Display name**.
3. Choose the **Type**: **LLM** (a chat model) or **Embedding** (turns text
   into vectors for search).
4. For an LLM, set **Max tokens**. For an embedding model, set the **Logical
   alias**, **Revision**, **Dimensions**, and **Distance metric**.
5. Click **Create model**.

Use **Edit provider** (for the type, default parameters and **Test connection**), **Edit model** (then **Save changes**), **Delete provider**, and **Delete model**
in the **...** menus to change or remove them. When a provider has a stored
key, **Edit provider** shows it as **Stored**, masked. Click **Replace key** to
type a new one; leave it empty to keep the stored key.

## The Functions tab

The tab is labelled **SQL AI functions**. It lists the eight AI SQL functions:
`AI_COMPLETE`, `AI_CLASSIFY`, `AI_EXTRACT`, `AI_SUMMARIZE`, `AI_SENTIMENT`,
`AI_TRANSLATE`, `AI_EMBED` and `AI_FILTER`. The note at the top shows how to call one,
for example `SELECT ai_classify(review, 'refund,delivery') FROM reviews`.
Functions run as the caller's role, and each call counts in AI Monitoring.

Each row shows:

| Column | Meaning |
| --- | --- |
| **Function** | The SQL name. **Not registered** means the function is missing from SQL; point at it for the reason. |
| **What it does** | A short description. |
| **Model** | The model and provider of the function's default alias, or **Not set** when it has none. |
| **Calls · 7 d** | Calls the function answered in the past seven days, counted by LakeSpace as they pass through. |
| **Enabled** | Turns the function's default alias on or off. Off when the function has no model. |

Use **Search functions** and **All**, **On** and **Off** to narrow the list.
The **...** menu offers **Change model** (edits the default alias), and
**Choose a model** or **Add another alias**.

### Function aliases

A **function alias** maps a function to a provider and model. SQL uses the
function's default alias unless a query names another. **Function aliases**,
below the functions, lists every alias.

Creating, changing or deleting an alias requires an active administrator role.
The same requirement applies when registering the AI functions again.

1. Click **Add function alias**, or **Choose a model** in a function's menu.
2. Choose the function **Type** and type an **Alias name**, for example
   `default_complete`.
3. Choose the **Provider** and, optionally, the **Model**. **None (use provider
   default)** uses the provider's default.
4. Optionally add a **System prompt** and **Default params** (JSON).
5. Tick **Set as default alias for this function type** to make SQL use it
   when no alias is named.
6. Click **Create alias**.

Saving an alias queues its SQL function update. The update may take a moment
to appear. **Register all** registers every function again; it also appears in
the note at the top when some functions could not be registered. Test the
function after changing its configuration; the presence of a function alone
does not confirm that the latest update succeeded.

## Limits

- Chat and background AI work use active providers. A saved key is used only
  when LakeSpace calls that provider; the provider list does not reveal it.

- Changing the default model or a provider affects every user and agent that
  relies on it. Test a new provider with **Test connection** first.
- Removing the **Web search key** turns off web search for every agent that
  uses it.


## Endpoint refusals

LakeSpace checks a custom endpoint before it calls or saves it, and says which
rule refused it:

| Message starts with | What to do |
| --- | --- |
| *The endpoint must start with http:// or https://* | Type the whole address, for example `http://localhost:11434/v1`. |
| *The endpoint has no host name* or *The endpoint's port is not a valid number* | Write the address as `http://host:port/path`. |
| *The LakeSpace server could not find the endpoint's host name* | Use a name the LakeSpace server can reach, not one only your computer knows. |
| *Only an administrator can use an endpoint on this machine or the local network* | Switch to an administrator role, such as `ACCOUNTADMIN`, or use an endpoint on the internet. |
| *The endpoint points at a reserved or link-local address* | LakeSpace never calls these addresses, such as a cloud metadata service. Use another address. |
| *Nothing answered at localhost on the LakeSpace server* | Here `localhost` is the server, not your computer. Use the address the server reaches your model at. |

On a LakeSpace your administrator runs on their own computer, `localhost`
means that computer, so a model server started there, for example on
`http://localhost:11434/v1`, works as typed.

## Allow a role to send stage files for embedding

Edit the provider and find **Stage file embedding access**. Enter a role name and choose **Allow role**. Choose **Revoke** beside a role to remove the allowance. Each change takes effect immediately. The allowance covers sending text for indexing. The role also needs access to the source stage.
