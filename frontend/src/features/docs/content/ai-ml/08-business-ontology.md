---
title: Business Ontology
description: Read the business model as a graph, check its data and relations, and propose concepts.
---

## What it is

Business Ontology is the shared dictionary used by Studio. A **concept** defines
a business term, such as revenue or customer. A **domain** groups concepts and
identifies the roles responsible for reviewing them. A metric binding connects
a concept to a calculation in a published Semantic View.

## Read the graph

1. Open **Semantics → Business Ontology**. The page opens on **Graph**.
2. Each shaded region is a domain, with its concept count and steward role.
   Domains that hold only metrics sit in a band below the others.
3. Each card is a concept: its kind and domain, its definition (or its shorter
   **Card line**, when one is set), a figure for
   the last 30 days with the change against the 30 days before, and its trust:
   - **Certified**: released and approved by the domain's stewards.
   - **Draft · v4**: approved, waiting for the next release (stewards only).
   - **Drift**: the Semantic View behind it changed since the release.
   The footer counts the Semantic Views and tables that stand for the concept.
4. Lines are relations. A solid line joins data and shows how many on each
   side, such as **1—n** for one to many. A dashed line is a metric that
   measures or derives from another concept.

The figure on a card runs through the concept's Semantic View as your active
role. When the concept has no metric, or your role cannot query it, the card
says so instead of showing a number.

Use **Find a concept, metric or synonym** and the **Domain**, **Trust** and
**Release** chips to highlight matching cards. **List** switches to the tabs
described below; **Graph** switches back. The **+**, **−** and fit buttons
zoom the canvas.

## Focus on a concept

Select a card to focus on it. Its neighbours stay bright, the rest fade, and a
panel opens on the right:

- **Details**: the definition and what it leaves out, the latest figures,
  **Stands for** (Semantic Views, tables, key and grain), **Trust** (who
  certified it, meaning checks and join checks), the release, the steward role
  and **Also called**.
- **Relations**: each relation with its wording and how many on each side.
  **Add relation** proposes a new one.
- **Data**: the table that stands for the concept, its key, row count and
  freshness, the metrics computed from it and a three-row **Sample**. These
  queries run as your role, which the panel names.

Click **×** in the **Focus** chip or the panel's close button to leave focus.

## Check a relation

Point at the wording on a line, such as **contains**, to see the relation:
what it means, the table it is **Joined through**, its **Keys**, a **Join
check** with the share of rows that find both ends (run as your role), and the
domains that **Approved** it. **Open relation** focuses the first concept on
its **Relations** tab; **Ask Astro** asks about it in a new chat.

## Propose a concept

Click **New concept** in the page header. Enter the **Name**, **Domain** and
**Definition**, then choose the table it **Stands for** and its key. Under
**Relations**, click **Add relation** and choose how it relates to an existing
concept, such as **is part of Order**. Add **Synonyms** with **Add** and press
Enter after each one. Click **Propose concept**. The footer names the stewards
who review it; nothing reaches Studio until the next release.

To propose a metric, a measure or another kind of concept, open **List**, then
**Concepts**, and click **Propose a metric**. Choose its **Kind**, then enter
its **Name**, **Definition**, **Unit** and **Grain**, and propose it the same
way.

## Find a definition in the list

1. Click **List**, then **Concepts**, and find the business term. Each row
   shows the concept's name, label and kind, any other names, its unit and
   whether it is **Approved** or **Deprecated**.
2. Open its name to read the definition, **Unit**, **Other names**,
   **Classification**, and **Version**.
3. Review **Computed by** for its metric bindings and **Related concepts** for
   connections to other terms.
4. Read **History** to see earlier versions, then click **Close**.

To give a long definition a shorter line on its graph card, open the concept,
click **Propose a revision** and fill **Card line**. The definition stays in
full in the concept's **Details**.

Different names may describe the same concept. Check the definition and unit
before treating two similarly named measures as interchangeable.

## Review ownership and proposed changes

**Domains** lists each domain's **Stewards**, **Readers**, and **Status**.
Steward roles review changes; reader roles determine who sees the concepts.
Visibility of a definition does not grant access to the underlying data.

**Proposals** separates changes into **In review**, **Approved**, **Applied**,
and **Closed**. An empty **In review** list means no proposal is waiting for
review. An approved proposal and a definition currently used by Studio are
separate states: check the release before relying on a change.

## Check consistency

**Derived** contains relationships inferred from published definitions.
**Checks** compares business definitions with formulas and checks names for
possible confusion. These checks advise stewards; the page identifies them as
warnings rather than release blockers.

Use [Semantic Views](/docs/ai-ml/semantic-views) to inspect the calculation behind
a bound metric. A familiar business name is not a substitute for a valid,
readable source and a published calculation.

## See what Studio uses

Click **Releases** in the page header. The drawer shows the next release, such
as **v4 · draft**, with each change since the live release and whether its
checks passed. **Published** lists earlier releases; the one Studio and agents
use is marked **Live**. An administrator can click **Publish v4** to release
the draft, or **Roll back** on an earlier release to make it live again.

The **Releases** tab under **List** shows the same releases with their notes,
counts and check results, and **Export as OSI**.

## Limits

- Only the domains and concepts visible to your role appear.
- Figures, samples and join checks run as your active role and can differ
  between roles.
- A term with no metric binding supplies a definition, not a runnable measure.
- Proposals and prepared releases do not become live merely because they exist.
- Domain access and source-data permissions are separate checks.
