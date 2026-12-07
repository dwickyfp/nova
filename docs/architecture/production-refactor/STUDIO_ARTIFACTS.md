# Studio artifacts and My files: storage record and needed migration

Status: checkpoint. The contract and services are built and active through the
normal Studio path; the PostgreSQL grant index below is **not built**.

## What is active

| Capability | Owner | Storage today |
| --- | --- | --- |
| Studio artifacts (`studio-artifact/1`: sheet, doc, slides, canvas, whiteboard, chart) | `backend/app/modules/viz/studio_documents.py`, HTTP `/api/v1/studio/artifacts` | One workspace file per artifact, `LakeStudio/Artifacts/<id>.lsartifact`, in the owner's personal workspace (`studio_documents_store.py`). Writes use the workspace file revision CAS; history is the file's versions plus the envelope's bounded revision log; idempotency receipts are in the envelope write. |
| My files | `backend/app/modules/workspaces/studio_files.py`, HTTP `/api/v1/studio/files` | Workspace files under `LakeStudio/Files` in the person's personal workspace. Measured facts and "Used in" are one per-user preference key per file (`studio.files.<entry id>` in `lakespace_meta.config_user_preferences`) with revision CAS; deletes tombstone the key. |

Neither adds a metadata table, a second file writer or a flag. Governed data in
an artifact is a `DataBinding` reference read with the viewer's active role
when drawn; envelopes and revisions never hold rows. Sharing grants decide only
who may open or change an artifact.

`CONFIG_STUDIO_ARTIFACTS` (`agents/artifact_repository.py`) is the historical
chat-artifact table. Nothing writes it; it is not the store for
`studio-artifact/1` and is not read by these services.

## Needed migration (not built)

1. **Artifact grant index** (`lakespace_meta.studio_artifact_grants`): artifact id,
   owner principal, grantee kind (`principal` | `role`), grantee, access
   (`view` | `edit`), general access, updated revision. RLS: a row is visible
   to its owner, to the named principal, and to sessions whose active role is
   the named role. Written in the same unit of work as the envelope's sharing
   revision (envelope revision CAS + index upsert), with an outbox entry so a
   lost commit outcome is reconciled from the envelope, never replayed.
   Without it, artifacts shared *with* a person are reachable by link only and
   are not listed in Artifacts › Everyone.
2. **Access requests** (`lakespace_meta.studio_artifact_access_requests`): requester,
   artifact, requested access, state, decided by. Today they live in the
   envelope, so only the owner's next open of Share shows them; an index
   lets the owner be notified.
3. **Envelope cutover** (optional, after 1): move envelopes from workspace
   files to a PG row with JSONB content and revision CAS, imported by the
   metadata import path with per-artifact revision preservation. Payload size
   and object storage stay with the workspace owner if envelopes exceed the
   preference/row limits.
4. **Live presence**: artifact presence (who is viewing or editing) needs the
   Redis presence owner used by Dataviz (`viz/presence.py`) extended to
   artifact ids. Today the header shows only the viewer.
5. **My files quota and stage**: no per-person storage quota exists, so the
   page shows bytes used without a limit; no personal `@chat_uploads` stage is
   registered, so the Stage row and "Copy stage path" are not shown.

## Acceptance checks for the migration

Real PG17 transaction, grant and RLS tests (owner, named principal, role
grantee under another active role must see nothing); revision CAS conflict on
concurrent sharing changes; import of existing envelope grants; reconciliation
after an unknown commit outcome.
