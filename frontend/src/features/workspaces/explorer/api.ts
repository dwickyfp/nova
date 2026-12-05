import { api, apiBase, authHeaders, errorDetail } from "@/lib/api-client";
import type { WorkspaceEntry, WorkspaceTreeResponse } from "../types";

export const PERSONAL = "personal";

/** A workspace as the person sees it: their own, or one shared with a role of theirs. */
export type WorkspaceSpace = {
  id: string;
  name: string;
  kind: "personal" | "shared";
  owner: string;
  permission: "owner" | "edit" | "view";
};

/** One share: a role (everyone who holds it) or one person, by user name. */
export type WorkspaceShare = {
  role?: string | null;
  user?: string | null;
  permission: "view" | "edit";
  granted_by?: string | null;
  /** The person's preferred name; only members of the workspace receive it. */
  display_name?: string | null;
  /** How many people hold the role (a count only). */
  member_count?: number | null;
};

/** "12 people with this role", or the role's meaning when the count is unknown. */
export const roleMembersLabel = (count: number | null | undefined) =>
  typeof count === "number" ? `${count} ${count === 1 ? "person" : "people"} with this role` : "Everyone with this role";

/** The role or user name a share names. */
export const shareName = (share: WorkspaceShare) => share.user ?? share.role ?? "";
/** A key that keeps a role and a person with the same name apart. */
export const shareKey = (share: WorkspaceShare) => `${share.user ? "user" : "role"}:${shareName(share)}`;

export const canEditSpace = (space: WorkspaceSpace | undefined) =>
  !space || space.permission !== "view";

/** A file's bytes, saved under its own name: workbooks, uploads and other binary files. */
export async function downloadEntry(entry: Pick<WorkspaceEntry, "id" | "name">): Promise<void> {
  const response = await fetch(`${apiBase()}/workspaces/files/${encodeURIComponent(entry.id)}/download`, {
    headers: authHeaders(),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(errorDetail(body?.detail, "The file could not be downloaded."));
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = entry.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Store files from the person's computer in a workspace folder, one request per file. */
export async function uploadFiles(space: string, parentPath: string, files: File[]): Promise<WorkspaceEntry[]> {
  const stored: WorkspaceEntry[] = [];
  for (const file of files) {
    const body = new FormData();
    body.set("space", space);
    body.set("parent_path", parentPath);
    body.set("file", file, file.name);
    const response = await fetch(`${apiBase()}/workspaces/files/upload`, {
      method: "POST",
      headers: authHeaders(),
      body,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${file.name}: ${errorDetail(payload?.detail, "The file could not be uploaded.")}`);
    stored.push(payload.entry as WorkspaceEntry);
  }
  return stored;
}

export const workspaceApi = {
  spaces: () => api.get<{ spaces: WorkspaceSpace[] }>("/workspaces/spaces"),
  createSpace: (name: string) => api.post<{ space: WorkspaceSpace }>("/workspaces/spaces", { name }),
  renameSpace: (id: string, name: string) =>
    api.patch<{ space: WorkspaceSpace }>(`/workspaces/spaces/${id}`, { name }),
  deleteSpace: (id: string) => api.delete<{ success: boolean }>(`/workspaces/spaces/${id}`),
  sharedTree: (id: string) => api.get<WorkspaceTreeResponse>(`/workspaces/spaces/${id}/tree`),
  shares: (id: string) =>
    api.get<{ shares: WorkspaceShare[]; owner_display_name?: string | null }>(`/workspaces/spaces/${id}/shares`),
  /** People per role, for the caller's own roles only. */
  roleMemberCounts: (roles: string[]) =>
    api.get<{ counts: Record<string, number> }>(
      `/workspaces/role-member-counts?${roles.map((role) => `roles=${encodeURIComponent(role)}`).join("&")}`,
    ),
  setShares: (id: string, shares: WorkspaceShare[]) =>
    api.put<{ shares: WorkspaceShare[] }>(`/workspaces/spaces/${id}/shares`, {
      shares: shares.map(({ role, user, permission }) => (user ? { user, permission } : { role, permission })),
    }),
  roles: () => api.get<{ roles: string[] }>("/agents/roles"),
  createFolder: (space: string, parentPath: string, name: string) =>
    api.post<{ entry: WorkspaceEntry }>("/workspaces/folders", {
      space,
      parent_path: parentPath,
      name,
    }),
  /** Rename an entry, or move it to another folder of the same workspace. */
  move: (id: string, name: string, parentPath: string) =>
    api.post<{ entry: WorkspaceEntry }>("/workspaces/rename", { id, name, parent_path: parentPath }),
  /** Move a file to another workspace; edit rights in both are required. */
  moveToSpace: (id: string, space: string) =>
    api.post<{ entry: WorkspaceEntry; space: WorkspaceSpace }>("/workspaces/move-to-space", { id, space }),
  remove: (id: string) => api.delete<{ success: boolean }>(`/workspaces/files/${id}`),
};
