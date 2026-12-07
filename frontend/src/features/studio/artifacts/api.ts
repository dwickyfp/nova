/**
 * Studio artifacts over HTTP (`/studio/artifacts`). The server contract is
 * `backend/app/modules/viz/studio_documents.py` (`studio-artifact/1`); these
 * types mirror its projections. Every call runs as the signed-in person.
 */
import { api } from "@/lib/api-client";
import type {
  Actor,
  ArtifactAccess,
  ArtifactChange,
  ArtifactContent,
  ArtifactKind,
  ArtifactOperation,
  ArtifactRevision,
  ArtifactSummary,
  Person,
} from "./editor-contract";

export type Grant = { type: "person" | "role"; name: string; access: "view" | "edit" };
export type Sharing = {
  grants: Grant[];
  general: "restricted" | "organization";
  general_access: "view" | "edit";
};
export type AccessRequestRow = Person & { role: string | null; message: string | null; requested_at: string };

export type ArtifactListItem = ArtifactSummary & {
  shared_with: string[];
  general: Sharing["general"];
  thumbnail: ArtifactContent;
};

export type LogEntry = { revision: number; actor: Actor; summary: string; created_at: string; run_id: string | null };

export type StoredChange = ArtifactChange & { inverse?: ArtifactOperation[] };

export type ArtifactDetail = ArtifactSummary & {
  shared_with: string[];
  general: Sharing["general"];
  content: ArtifactContent;
  changes: StoredChange[];
  log: LogEntry[];
  run: { run_id: string; revision: number; summary: string; finished_at: string } | null;
  /** Owner only. */
  sharing?: Sharing;
  access_requests?: AccessRequestRow[];
};

const BASE = "/studio/artifacts";
const one = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

export function idempotencyKey(): string {
  return `ui-${crypto.randomUUID()}`;
}

export const studioArtifactsApi = {
  list: (signal?: AbortSignal) => api.get<{ artifacts: ArtifactListItem[] }>(BASE, signal),
  get: (id: string, signal?: AbortSignal) => api.get<ArtifactDetail>(one(id), signal),
  create: (body: { kind: ArtifactKind; title: string; subtitle?: string | null; content: ArtifactContent; thread_id?: string | null }) =>
    api.post<ArtifactDetail>(BASE, { ...body, idempotency_key: idempotencyKey() }),
  remove: (id: string) => api.delete<{ success: boolean }>(one(id)),
  revise: (id: string, baseRevision: number, summary: string, operations: ArtifactOperation[]) =>
    api.post<ArtifactDetail>(`${one(id)}/revisions`, {
      base_revision: baseRevision,
      summary,
      operations,
      idempotency_key: idempotencyKey(),
    }),
  revisions: (id: string) => api.get<{ revisions: LogEntry[] }>(`${one(id)}/revisions`),
  revision: (id: string, revision: number) => api.get<ArtifactRevision>(`${one(id)}/revisions/${revision}`),
  review: (id: string, baseRevision: number, decision: "accept" | "reject", changeIds: string[] = []) =>
    api.post<ArtifactDetail>(`${one(id)}/review`, {
      base_revision: baseRevision,
      decision,
      change_ids: changeIds,
      idempotency_key: idempotencyKey(),
    }),
  restore: (id: string, baseRevision: number, revision: number) =>
    api.post<ArtifactDetail>(`${one(id)}/restore`, {
      base_revision: baseRevision,
      revision,
      idempotency_key: idempotencyKey(),
    }),
  setSharing: (id: string, baseRevision: number, sharing: Sharing, declined: string[] = []) =>
    api.put<ArtifactDetail>(`${one(id)}/sharing`, { base_revision: baseRevision, sharing, declined }),
  requestEdit: (id: string, message?: string) =>
    api.post<{ status: string }>(`${one(id)}/access-requests`, { message: message ?? null }),
  favorite: (id: string, favorite: boolean) => api.put<ArtifactListItem>(`${one(id)}/favorite`, { favorite }),
};

export const artifactKeys = {
  list: ["studio", "artifacts", "list"] as const,
  one: (id: string) => ["studio", "artifacts", id] as const,
  revision: (id: string, revision: number) => ["studio", "artifacts", id, "revision", revision] as const,
};

/** "Astro", "You" or the person's first name with an initial. */
export function actorName(actor: Actor, me: string | null | undefined): string {
  if (actor.type === "astro") return "Astro";
  if (me && actor.person.principal === me) return "You";
  return actor.person.display_name;
}

export function accessLabel(access: ArtifactAccess): string {
  return access === "owner" ? "Owner" : access === "edit" ? "Can edit" : "Can view";
}
