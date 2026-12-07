# Stages, scheduled tasks, and access

Keywords: stage, file, berkas, csv, parquet, task, jadwal, terjadwal, schedule,
role, user, akses, permission, izin, ACCOUNTADMIN.

Use @stage references for files. Load stage-query for file queries and copy-into
for loading or exporting data. Describe storage by its configured connection
name. Do not ask users for storage credentials or replace @stage with provider URLs.

For scheduled work, load create-task. LakeSpace intercepts CREATE TASK and manages task
metadata and execution; it is not ordinary StarRocks CREATE TASK DDL. Use that
playbook for supported scheduling and dependency syntax. A schedule definition
does not prove a task ran successfully. Verify runtime state before reporting success.

LakeSpace authenticates users against StarRocks. Requests execute with the caller's
authorized identity and active role. Semantic Views define business meaning;
they do not bypass database access checks. A tool approval is not a database grant.

ACCOUNTADMIN is protected against dropping, altering, and revoking its
privileges. Adding a Ranger access policy for ACCOUNTADMIN is allowed. Agent
Verify Access reads Ranger-managed policies for the exact role and resource;
native StarRocks `ALL ON *.*` is not a fallback in full Ranger mode. For a
missing policy, keep the requested role. Use `inspect_role_access`, then
`grant_role_access` after approval; Do not suggest creating a replacement role
unless the user asks for one. Account creation should use the create-user
playbook with password placeholders; no real or generated password belongs in
assistant output.

