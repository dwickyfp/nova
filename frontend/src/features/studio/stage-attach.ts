/**
 * Frames F4 and M3 "From a stage": the stages and files the active role can
 * read, and one file's bytes for a chat attachment (backend
 * `stages/attachments.py`). Every call runs as the signed-in person under the
 * active role, so a stage the role cannot read is not listed and its files
 * are refused.
 */
import { api, apiBase, authHeaders, errorDetail } from "@/lib/api-client";
import { MAX_BINARY_BYTES, MAX_TEXT_BYTES, ACCEPTED_EXTENSIONS } from "./studio-attachments";

export type ReadableStage = { id: string; name: string; database_name: string; schema_name: string };
/** Whether this workspace can read stage files into a chat for the caller, and the largest file. */
export type StageAvailability = { available: boolean; max_bytes: number | null; reason: string | null };
export type StageEntry = { name: string; size: number; last_modified: string | null; is_dir: boolean };
/** A file picked from a stage: the stage, and the path inside it. */
export type StagePick = { stage: ReadableStage; path: string; size: number };

export const stageKeys = {
  list: ["studio", "attach", "stages"] as const,
  availability: ["studio", "attach", "availability"] as const,
  files: (stageId: string, prefix: string) => ["studio", "attach", "stages", stageId, prefix] as const,
};

export const stageAttachApi = {
  availability: (signal?: AbortSignal) => api.get<StageAvailability>("/stages/attach-availability", signal),
  stages: (signal?: AbortSignal) => api.get<{ stages: ReadableStage[] }>("/stages", signal),
  files: (stageId: string, prefix: string, signal?: AbortSignal) =>
    api.get<{ files: StageEntry[] }>(
      `/stages/${encodeURIComponent(stageId)}/files${prefix ? `?prefix=${encodeURIComponent(prefix)}` : ""}`,
      signal,
    ),
};

const TEXT = ACCEPTED_EXTENSIONS.filter((extension) => ![".pdf", ".xlsx", ".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extension));

function sizeLabel(bytes: number): string {
  if (bytes >= 1_048_576 && bytes % 1_048_576 === 0) return `${bytes / 1_048_576} MB`;
  if (bytes >= 1024) return `${Math.floor(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

/**
 * Why a stage file cannot be attached ("Over 2 MB"), or null when it can. The
 * limit is the composer's for the file's type, or `cap` (the gateway's) when
 * that is smaller.
 */
export function stageFileRefusal(entry: Pick<StageEntry, "name" | "size">, cap: number = MAX_BINARY_BYTES): string | null {
  const lower = entry.name.toLowerCase();
  if (!ACCEPTED_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "This type cannot be attached";
  const text = TEXT.some((extension) => lower.endsWith(extension));
  if (!entry.size) return "Empty";
  const limit = Math.min(text ? MAX_TEXT_BYTES : MAX_BINARY_BYTES, cap);
  if (entry.size > limit) return `Over ${sizeLabel(limit)}`;
  return null;
}

/** The file's bytes, read under the active role; throws the server's reason when refused. */
export async function stageFileBlob(pick: Pick<StagePick, "stage" | "path">): Promise<Blob> {
  const path = pick.path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(`${apiBase()}/stages/${encodeURIComponent(pick.stage.id)}/attachment/${path}`, {
    headers: authHeaders(),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(errorDetail(body?.detail, "The file could not be read from the stage."));
  }
  return response.blob();
}
