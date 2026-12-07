---
title: Register entities
description: Name the records that features describe, with their key columns and owner role.
---

## What an entity is

An entity names a kind of record, such as a customer, and the columns that
identify it. Registering an entity does not create or copy the source table.
Feature Store uses this definition to match feature values to a record.

## Before you start

Pick the role that will own the entity. Until a feature view gives the entity
a source table, only that role, roles that inherit it, and administrators can
see the entity. Once a feature view binds a table, the people who can read that
table can see it too, and the owner role still manages it.

## Create an entity

1. Open **Machine learning → Entities** in the sidebar and click **New entity**.
   A dialog opens; **Cancel** closes it without saving.
2. Enter a **Name**, for example `customer`, and a **Description**.
3. Under **Key columns**, enter the column that identifies a record and pick
   its type: **VARCHAR**, **BIGINT**, **INT**, **DATE** or **DATETIME**.
   Click **Add key column** when one column is not unique, such as `store_id`
   and `date`. Up to eight columns are allowed.
4. Choose the **Owner role**. The list shows the roles you hold.
5. Click **Create entity**. The entity appears in the list with its key.

No source table is needed yet. Bind one when you create a
[Feature View](/docs/ai-ml/feature-store) for the entity.

## Limits and errors

- Names use letters, numbers and underscores, and must start with a letter
  or underscore. A name already in use cannot be registered again in the same scope.
- Creating an entity does not grant anyone permission to read data. Other
  roles still need access to the source table a feature view binds.
- You can only choose an owner role you hold. The key columns, their types
  and the owner role cannot change after creation.
- Someone outside the owner role sees no entity at all, not a refusal.
- **Deprecate** retires the entity definition; it does not delete source rows.
  Check the feature groups that depend on it before removing it.
