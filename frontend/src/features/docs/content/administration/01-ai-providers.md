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
two tabs: **Providers** and **SQL AI functions**. **Add provider** sits at the
top right while the **Providers** tab is open.

## The Providers tab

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

1. Click **Add provider**.
2. Type a **Name**, for example `My vLLM`.
3. Choose the **Type**: **OpenAI**, **Anthropic**, or **OpenAI compatible**
   (for any server that speaks the OpenAI API).
4. Type the **API key**. It is stored encrypted when you save; nobody can
   read it back, including you.
5. Type the **Endpoint**, for example `https://api.openai.com/v1`.
6. Click **Test connection**. LakeSpace tries to reach the endpoint and, if it
   succeeds, lists the models it found. If it fails, it says why, for example
   *Cannot connect to ... check endpoint URL and network*.
7. Click **Create provider**.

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

Use **Edit provider**, **Edit model** (then **Save changes**), **Delete provider**, and **Delete model**
in the **...** menus to change or remove them. When a provider has a stored
key, **Edit provider** shows it as **Stored**, masked. Click **Replace key** to
type a new one; leave it empty to keep the stored key.

## The Functions tab

The tab is labelled **SQL AI functions**.

AI SQL functions such as `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`,
`AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE`, `AI_FILTER`, and `AI_EMBED` need
to know which model to call. A **function alias** maps a function type to a
provider and model.

Creating, changing or deleting an alias requires an active administrator role.
The same requirement applies when registering the AI functions again.

1. Click **Add function alias**.
2. Choose the function **Type** and type an **Alias name**, for example
   `default_complete`.
3. Choose the **Provider** and, optionally, the **Model**. **None (use provider
   default)** uses the provider's default.
4. Optionally add a **System prompt** and **Default params** (JSON).
5. Tick **Set as default alias for this function type** to make SQL use it
   when no alias is named.
6. Click **Create alias**.

Saving an alias queues its SQL function update. The update may take a moment
to appear. **SQL function registration** counts the AI functions that are present;
**Show details** lists each one as **Registered** or **Failed**, and
**Register all** registers them again. Test the function after changing its configuration;
the presence of a function alone does not confirm that the latest update succeeded.

## Limits

- Chat and background AI work use active providers. A saved key is used only
  when LakeSpace calls that provider; the provider list does not reveal it.

- Changing the default model or a provider affects every user and agent that
  relies on it. Test a new provider with **Test connection** first.
- Removing the **Web search key** turns off web search for every agent that
  uses it.
