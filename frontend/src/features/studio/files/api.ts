/** LakeStudio · My files over HTTP (`/studio/files`, backend `workspaces/my_files.py`). */
import { api, apiBase, ApiError, authHeaders, errorDetail } from "@/lib/api-client";

export type FileGroup = "spreadsheet" | "document" | "image" | "other";
export type FileUse = { thread_id: string; title: string; used_at: string };

/** A file in My files with what was measured from it at upload (backend `workspaces/studio_files.py`). */
export type MyFile = {
  id: string;
  name: string;
  category: FileGroup;
  type_label: string;
  size_bytes: number;
  rows: number | null;
  columns: number | null;
  pages: number | null;
  sheets: number | null;
  width: number | null;
  height: number | null;
  uploaded_at: string | null;
  updated_at: string | null;
  uploaded_in: { thread_id: string; title: string } | null;
  used_in: FileUse[];
  last_used_at: string | null;
};

export type TablePreview = {
  columns: { name: string; type: "text" | "number" | "date" }[];
  rows: string[][];
  total_rows: number;
  total_columns: number;
};

const BASE = "/studio/files";

export const myFilesApi = {
  list: (signal?: AbortSignal) => api.get<{ files: MyFile[]; total_bytes: number }>(BASE, signal),
  get: (id: string, signal?: AbortSignal) => api.get<MyFile>(`${BASE}/${encodeURIComponent(id)}`, signal),
  preview: (id: string, signal?: AbortSignal) =>
    api.get<{ table: TablePreview | null }>(`${BASE}/${encodeURIComponent(id)}/preview`, signal),
  upload: async (file: File) => {
    const form = new FormData();
    form.append("file", file);
    const response = await api.upload<MyFile>(BASE, form);
    return response;
  },
  rename: (id: string, name: string) => api.patch<MyFile>(`${BASE}/${encodeURIComponent(id)}`, { name }),
  remove: (ids: string[]) => api.post<{ deleted: string[] }>(`${BASE}/delete`, { file_ids: ids }),
  recordUse: (id: string, threadId: string, title: string) =>
    api.post<MyFile>(`${BASE}/${encodeURIComponent(id)}/uses`, { thread_id: threadId, title }),
};

/** A file's bytes through the workspace owner's download route, as the signed-in person. */
export async function fileBlob(id: string): Promise<Blob> {
  const response = await fetch(`${apiBase()}/workspaces/files/${encodeURIComponent(id)}/download`, {
    headers: authHeaders(),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(errorDetail(body?.detail, "The file could not be downloaded."));
  }
  return response.blob();
}

export async function downloadFile(file: Pick<MyFile, "id" | "name">): Promise<void> {
  const url = URL.createObjectURL(await fileBlob(file.id));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const fileKeys = {
  list: ["studio", "files", "list"] as const,
  one: (id: string) => ["studio", "files", id] as const,
  preview: (id: string) => ["studio", "files", id, "preview"] as const,
};

export function fileSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const count = (value: number) => value.toLocaleString("en-US");

/** "CSV · 18,240 rows", "PDF · 14 pages", "Excel · 3 sheets", "Image · 1600 × 900", "JSON". */
export function typeLine(file: MyFile): string {
  const parts = [file.type_label];
  if (file.category === "image" && file.width && file.height) parts.push(`${file.width} × ${file.height}`);
  else if (file.sheets) parts.push(file.sheets === 1 ? "1 sheet" : `${count(file.sheets)} sheets`);
  else if (file.pages) parts.push(file.pages === 1 ? "1 page" : `${count(file.pages)} pages`);
  else if (file.rows !== null && file.rows !== undefined) parts.push(file.rows === 1 ? "1 row" : `${count(file.rows)} rows`);
  return parts.join(" · ");
}

export function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}
