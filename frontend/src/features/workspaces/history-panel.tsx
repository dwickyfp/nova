import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FileCode2, Loader2, RotateCcw, X } from "./icons";
import { ListFilter } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { cn } from "@/lib/utils";
import { diffLines } from "@/features/assistant/query-attach";
import type { WorkspaceSpace } from "./explorer/api";
import type { FileVersion, FileVersionResponse, FileVersionsResponse, WorkspaceEntry, WorkspaceEvent } from "./types";

/** A saved version picked in the History panel, shown read-only in the editor. */
export type PastVersion = {
  entryId: string;
  fileName: string;
  version: number;
  savedAt: string | null;
  content: string;
  /** The version before it ("" for the first), for the inline diff. */
  previous: string;
  /** Who made this version's change and the role active then; unknown for the first or carried-over versions. */
  editedBy?: string | null;
  /** The editor's sign-in name, for their avatar tone. */
  editedByUser?: string | null;
  editedRole?: string | null;
};

/**
 * Who wrote a version's content. A version row records the save that replaced
 * it, so the change that produced version N is recorded on version N - 1.
 */
function editorOf(version: FileVersion, versions: FileVersion[]): FileVersion | undefined {
  return versions
    .filter((item) => item.version < version.version)
    .sort((a, b) => b.version - a.version)[0];
}

const versionsKey = (entryId: string) => ["workspaces", "file-versions", entryId];
const fetchVersions = (entryId: string) =>
  api.get<FileVersionsResponse>(`/workspaces/files/${encodeURIComponent(entryId)}/versions`);
const fetchVersion = (entryId: string, version: number) =>
  api.get<FileVersionResponse>(
    `/workspaces/files/${encodeURIComponent(entryId)}/versions/${version}`,
  );

/** Reads one version and the one before it, for the editor's diff view. */
/**
 * Who saved the file's current content and when, from its version list (the
 * same one History reads): the top row of History. Used for "Saved by Sara M.
 * · 14:32" in a shared workspace (frame 02g). Null until the list loads or
 * when the saver is unknown.
 */
export function useLastSave(entryId: string | null, enabled: boolean) {
  const versions = useQuery({
    queryKey: versionsKey(entryId ?? ""),
    queryFn: () => fetchVersions(entryId ?? ""),
    enabled: enabled && Boolean(entryId),
    staleTime: 15_000,
  });
  const list = versions.data?.versions ?? [];
  if (!list.length) return null;
  const latest = list.reduce((best, item) => (item.version > best.version ? item : best));
  const editor = editorOf(latest, list);
  if (!editor?.edited_by || !latest.created_at) return null;
  return { name: editor.edited_by_name || editor.edited_by, user: editor.edited_by, at: latest.created_at };
}

export async function loadPastVersion(
  entryId: string,
  fileName: string,
  version: FileVersion,
  versions: FileVersion[],
): Promise<PastVersion> {
  const older = versions
    .filter((item) => item.version < version.version)
    .sort((a, b) => b.version - a.version)[0];
  const [current, previous] = await Promise.all([
    fetchVersion(entryId, version.version),
    older ? fetchVersion(entryId, older.version) : Promise.resolve(null),
  ]);
  return {
    entryId,
    fileName,
    version: version.version,
    savedAt: version.created_at,
    content: current.content,
    previous: previous?.content ?? "",
    editedBy: older ? (older.edited_by_name ?? older.edited_by ?? null) : null,
    editedByUser: older?.edited_by ?? null,
    editedRole: older?.edited_role ?? null,
  };
}

/** Lines added and removed by one change, read from the two immutable versions. */
function ChangeCounts({ entryId, version, older }: { entryId: string; version: number; older: number }) {
  const [current, previous] = useQueries({
    queries: [version, older].map((number) => ({
      queryKey: ["workspaces", "file-version", entryId, number],
      queryFn: () => fetchVersion(entryId, number),
      staleTime: Infinity,
    })),
  });
  const counts = useMemo(() => {
    if (!current.data || !previous.data) return null;
    const ops = diffLines(previous.data.content.split("\n"), current.data.content.split("\n"));
    return {
      added: ops.filter((op) => op.type === "insert").length,
      removed: ops.filter((op) => op.type === "delete").length,
    };
  }, [current.data, previous.data]);
  if (!counts) return null;
  return (
    <>
      {" "}
      <span className="text-status-success">+{counts.added}</span>{" "}
      <span className="text-status-danger">−{counts.removed}</span>
    </>
  );
}

/** "Sara M." → "SM", "sara" → "SA". */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words.map((word) => word[0]).join("") : name.trim();
  return letters.slice(0, 2).toUpperCase();
}

function dayLabel(value: string | null, now = new Date()): string {
  if (!value) return "Earlier";
  const date = new Date(value);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

const clock = (value: string | null) =>
  value ? new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";

/**
 * Spec "Avatar" tones (02g): you are Lake; everyone else keeps one of the
 * other tones, picked from their name so a person looks the same everywhere.
 */
const OTHER_TONES = [
  "bg-avatar-green-bg text-avatar-green",
  "bg-avatar-rose-bg text-avatar-rose",
  "bg-avatar-amber-bg text-avatar-amber",
];
export function avatarTone(name: string, self: boolean): string {
  if (self) return "bg-avatar-lake-bg text-avatar-lake";
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return OTHER_TONES[hash % OTHER_TONES.length];
}

type Row = { entry: WorkspaceEntry; version: FileVersion; first: boolean; editor?: FileVersion };
type Item = { at: string; row?: Row; event?: WorkspaceEvent; shares?: WorkspaceEvent[] };

/** Shares one person made within this long read as one "shared with A, B" row. */
const SHARE_BURST_MS = 5 * 60_000;

/**
 * Folds a person's shares made together into one row (02g): the first share
 * keeps the newest one's place and lists the roles in sharing order.
 */
export function mergeShares(items: Item[]): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    const event = item.event;
    if (
      event?.event_type === "shared" &&
      last?.event?.event_type === "shared" &&
      last.event.actor === event.actor &&
      Math.abs(Date.parse(last.at) - Date.parse(item.at)) <= SHARE_BURST_MS
    ) {
      // Newest first in the list; the roles read in the order they were shared.
      last.shares = [event, ...(last.shares ?? [last.event])];
      continue;
    }
    out.push({ ...item });
  }
  return out;
}

const ACCESS: Record<string, string> = { view: "Can view", edit: "Can edit" };

/** One event's sentence and the line under it in Mono (02g). */
function eventText(event: WorkspaceEvent): [string, string] {
  const d = event.detail;
  const who = d.principal ?? "";
  switch (event.event_type) {
    case "created":
      return ["created", d.name ?? ""];
    case "renamed":
      return ["renamed", `${d.from ?? ""} → ${d.name ?? ""}`];
    case "moved":
      return ["moved", `${d.from_path || "/"} → ${d.path || "/"}`];
    case "deleted":
      return ["deleted", d.name ?? ""];
    case "shared":
      return ["shared the workspace with", `${who}: ${ACCESS[d.permission ?? "view"]}`];
    case "unshared":
      return ["stopped sharing with", who];
    case "access":
      return ["changed access for", `${who}: ${ACCESS[d.from ?? "view"]} → ${ACCESS[d.permission ?? "view"]}`];
  }
}

/**
 * History (frame 02g): the saves of a workspace's SQL files and what else
 * happened there (files created, renamed, moved or deleted, sharing changes),
 * newest first, grouped by day. "This file" keeps the open file's. Picking a
 * save shows it in the editor next to the version before it. Names are the
 * people's preferred names, which only members of the workspace receive.
 */
/** What the History filter (frame 02g) can hide: saved edits, file changes, and sharing. */
const HISTORY_KINDS = [
  { value: "edits", label: "Edits" },
  { value: "files", label: "Files created, renamed or moved" },
  { value: "access", label: "Sharing and access" },
] as const;
type HistoryKind = (typeof HISTORY_KINDS)[number]["value"];

function kindOf(item: { row?: unknown; event?: WorkspaceEvent }): HistoryKind {
  if (!item.event) return "edits";
  return ["shared", "access", "unshared"].includes(item.event.event_type) ? "access" : "files";
}

export function HistoryPanel({
  space,
  files,
  activeEntryId,
  selected,
  initialTab,
  onSelect,
  onClose,
}: {
  space: WorkspaceSpace;
  /** The workspace's SQL files, as listed in its tree. */
  files: WorkspaceEntry[];
  activeEntryId: string | null;
  selected: { entryId: string; version: number } | null;
  initialTab: "all" | "file";
  onSelect: (entry: WorkspaceEntry, version: FileVersion, versions: FileVersion[]) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState(initialTab);
  const [hidden, setHidden] = useState<ReadonlySet<HistoryKind>>(() => new Set());
  const shown = useMemo(
    () => (tab === "file" ? files.filter((file) => file.id === activeEntryId) : files.slice(0, 30)),
    [tab, files, activeEntryId],
  );
  const queries = useQueries({
    queries: shown.map((file) => ({
      queryKey: versionsKey(file.id),
      queryFn: () => fetchVersions(file.id),
      staleTime: 15_000,
    })),
  });
  // Renames, new files and sharing changes, for members of the workspace.
  const fileFilter = tab === "file" ? activeEntryId : null;
  const eventsQuery = useQuery({
    queryKey: ["workspaces", "events", space.id, fileFilter],
    queryFn: () =>
      api.get<{ events: WorkspaceEvent[] }>(
        `/workspaces/spaces/${encodeURIComponent(space.id)}/events${fileFilter ? `?file_id=${encodeURIComponent(fileFilter)}` : ""}`,
      ),
    staleTime: 15_000,
  });
  const loading = queries.some((query) => query.isLoading) || eventsQuery.isLoading;
  const rows = useMemo(() => {
    const all: Row[] = [];
    shown.forEach((entry, index) => {
      const versions = queries[index]?.data?.versions ?? [];
      const lowest = Math.min(...versions.map((item) => item.version));
      for (const version of versions)
        all.push({ entry, version, first: version.version === lowest, editor: editorOf(version, versions) });
    });
    return all.sort((a, b) => (b.version.created_at ?? "").localeCompare(a.version.created_at ?? ""));
  }, [shown, queries]);
  const items = useMemo(() => {
    const all: Item[] = rows.map((row) => ({ at: row.version.created_at ?? "", row }));
    for (const event of eventsQuery.data?.events ?? []) all.push({ at: event.created_at ?? "", event });
    return mergeShares(all.filter((item) => !hidden.has(kindOf(item))).sort((a, b) => b.at.localeCompare(a.at)));
  }, [rows, eventsQuery.data, hidden]);
  const groups = useMemo(() => {
    const out: Array<{ day: string; items: Item[] }> = [];
    for (const item of items) {
      const day = dayLabel(item.at || null);
      const last = out[out.length - 1];
      if (last?.day === day) last.items.push(item);
      else out.push({ day, items: [item] });
    }
    return out;
  }, [items]);
  const versionsOf = (entryId: string) =>
    queries[shown.findIndex((file) => file.id === entryId)]?.data?.versions ?? [];
  const spaceName = space.kind === "personal" ? "My workspace" : space.name;
  const username = useAuthStore((state) => state.auth.user?.username ?? "");

  return (
    <aside
      aria-label="History"
      className="flex w-[320px] shrink-0 flex-col border-l border-border bg-surface"
    >
      <header className="flex h-[52px] shrink-0 items-center gap-2 pr-2 pl-4">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-caption text-muted-foreground">{spaceName}</span>
          <h2 className="type-body-medium text-foreground">History</h2>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={hidden.size ? `Filter history, ${hidden.size} hidden` : "Filter history"}
              className={cn(hidden.size > 0 && "text-lake")}
            >
              <ListFilter />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[240px]">
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            {HISTORY_KINDS.map((kind) => (
              <DropdownMenuCheckboxItem
                key={kind.value}
                checked={!hidden.has(kind.value)}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={(checked) =>
                  setHidden((current) => {
                    const next = new Set(current);
                    if (checked) next.delete(kind.value);
                    else next.add(kind.value);
                    return next;
                  })
                }
              >
                {kind.label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size="icon-sm" variant="ghost" aria-label="Close history" onClick={onClose}>
          <X />
        </Button>
      </header>
      <div role="tablist" aria-label="Show" className="flex h-9 shrink-0 items-end gap-4 border-b border-border px-4">
        {(
          [
            ["all", "All files"],
            ["file", "This file"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            disabled={value === "file" && !activeEntryId}
            onClick={() => setTab(value)}
            className={cn(
              "-mb-px h-9 border-b-2 type-body outline-none focus-visible:ring-2 focus-visible:ring-ring",
              tab === value
                ? "border-foreground type-body-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {loading && !items.length ? (
          <div className="flex h-24 items-center justify-center text-muted-foreground">
            <Loader2 aria-label="Loading history" className="size-4 animate-spin" />
          </div>
        ) : !items.length ? (
          <p className="px-2 py-6 text-center type-body text-muted-foreground">
            {hidden.size
              ? "Nothing to show with this filter."
              : tab === "file"
                ? "This file has no saved versions yet."
                : "No saved versions yet."}
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.day} aria-label={group.day} className="pb-2">
              <h3 className="flex h-7 items-center px-2 type-caption text-muted-foreground">{group.day}</h3>
              <ul className="flex flex-col gap-0.5">
                {group.items.map(({ row, event, shares }) => {
                  if (event) {
                    const [action, single] = eventText(event);
                    // Several roles shared together: the roles, each one's access in the tooltip.
                    const line = shares ? shares.map((share) => share.detail.principal ?? "").join(", ") : single;
                    const lineTitle = shares ? shares.map((share) => eventText(share)[1]).join(", ") : single;
                    const name = event.actor_name || event.actor;
                    return (
                      <li key={`event-${event.id}`} className="flex gap-2.5 px-2 py-2">
                        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full type-caption-medium", avatarTone(name, event.actor === username))}>
                          {initialsOf(name)}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex flex-wrap gap-1">
                            <span className="type-body-medium text-foreground">{name}</span>
                            <span className="type-body text-ink-secondary">{action}</span>
                          </span>
                          {line ? <span title={lineTitle} className="truncate type-mono text-foreground">{line}</span> : null}
                          <span className="type-caption text-muted-foreground tabular-nums">
                            {clock(event.created_at)}
                            {event.actor_role ? ` · as ${event.actor_role}` : ""}
                          </span>
                        </span>
                      </li>
                    );
                  }
                  if (!row) return null;
                  const editorName = row.editor?.edited_by_name || row.editor?.edited_by;
                  const on =
                    selected?.entryId === row.entry.id && selected.version === row.version.version;
                  return (
                    <li key={`${row.entry.id}-${row.version.version}`}>
                      <button
                        type="button"
                        aria-current={on ? "true" : undefined}
                        onClick={() => onSelect(row.entry, row.version, versionsOf(row.entry.id))}
                        className={cn(
                          "flex w-full gap-2.5 rounded-lg px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          on ? "bg-selected" : "hover:bg-subtle",
                        )}
                      >
                        {editorName ? (
                          <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full type-caption-medium", avatarTone(editorName, row.editor?.edited_by === username))}>
                            {initialsOf(editorName)}
                          </span>
                        ) : (
                          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted">
                            <FileCode2 aria-hidden className="size-3.5 text-ink-secondary" />
                          </span>
                        )}
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          {editorName ? (
                            <span className="flex flex-wrap gap-1">
                              <span className="type-body-medium text-foreground">{editorName}</span>
                              <span className="type-body text-ink-secondary">
                                {row.editor?.edit_source === "astro" ? "accepted an Astro edit in" : "edited"}
                              </span>
                            </span>
                          ) : (
                            <span className="type-body text-foreground">
                              {row.first ? "Created" : "Saved"} version {row.version.version}
                            </span>
                          )}
                          <span className="truncate type-mono text-foreground">{row.entry.name}</span>
                          <span className="type-caption text-muted-foreground tabular-nums">
                            {clock(row.version.created_at)}
                            {row.editor?.edited_role ? ` · as ${row.editor.edited_role}` : ""}
                            {row.editor ? (
                              <ChangeCounts entryId={row.entry.id} version={row.version.version} older={row.editor.version} />
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>
      <footer className="flex h-11 shrink-0 items-center border-t border-border px-4 type-caption text-muted-foreground">
        Each save keeps a version. Only editors can restore.
      </footer>
    </aside>
  );
}

/** The bar above a past version: what it is, Back to latest and Restore. */
export function VersionBar({
  past,
  canRestore,
  restoring,
  onBack,
  onRestore,
}: {
  past: PastVersion;
  canRestore: boolean;
  restoring: boolean;
  onBack: () => void;
  onRestore: () => void;
}) {
  const username = useAuthStore((state) => state.auth.user?.username ?? "");
  return (
    <div
      role="status"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-subtle pr-2 pl-4"
    >
      {past.editedBy ? (
        <>
          <span className={cn("flex size-5 shrink-0 items-center justify-center rounded-full type-caption-medium", avatarTone(past.editedBy, past.editedByUser === username))}>
            {initialsOf(past.editedBy)}
          </span>
          <span className="truncate type-body-medium text-foreground">{past.editedBy} edited this file</span>
          <span className="shrink-0 type-caption text-muted-foreground">
            {dayLabel(past.savedAt)} {clock(past.savedAt)}
          </span>
        </>
      ) : (
        <>
          <span className="type-body-medium text-foreground">Version {past.version}</span>
          <span className="truncate type-caption text-muted-foreground">
            {past.fileName} · {dayLabel(past.savedAt)} {clock(past.savedAt)}
          </span>
        </>
      )}
      <span className="flex-1" />
      <Button size="sm" variant="ghost" onClick={onBack}>
        Back to latest
      </Button>
      {canRestore ? (
        <Button size="sm" variant="secondary" disabled={restoring} onClick={onRestore}>
          {restoring ? <Loader2 className="animate-spin" /> : <RotateCcw />}
          Restore
        </Button>
      ) : null}
    </div>
  );
}

/** A read-only unified diff of a version against the one before it. */
export function VersionDiff({ past }: { past: PastVersion }) {
  const rows = useMemo(() => {
    const ops = diffLines(past.previous ? past.previous.split("\n") : [], past.content.split("\n"));
    let oldLine = 0;
    let newLine = 0;
    return ops.map((op) => {
      if (op.type === "equal") return { kind: "context" as const, old: ++oldLine, new: ++newLine, text: op.line };
      if (op.type === "delete") return { kind: "removed" as const, old: ++oldLine, new: null, text: op.line };
      return { kind: "added" as const, old: null, new: ++newLine, text: op.line };
    });
  }, [past]);
  return (
    <div aria-label={`Version ${past.version} of ${past.fileName}, read only`} className="h-full overflow-auto py-2.5">
      <ol className="w-max min-w-full type-mono leading-[18px]">
        {rows.map((row, index) => (
          <li
            key={index}
            className={cn(
              "grid grid-cols-[3px_36px_34px_14px_auto] items-center",
              row.kind === "removed" && "bg-status-danger-bg",
              row.kind === "added" && "bg-selected",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-full",
                row.kind === "removed" && "bg-status-danger",
                row.kind === "added" && "bg-lake",
              )}
            />
            <span aria-hidden className="pr-2 text-right text-disabled tabular-nums">
              {row.old ?? ""}
            </span>
            <span aria-hidden className="pr-2 text-right text-disabled tabular-nums">
              {row.new ?? ""}
            </span>
            <span
              aria-hidden
              className={cn(
                "text-center",
                row.kind === "removed" && "text-status-danger",
                row.kind === "added" && "text-lake",
              )}
            >
              {row.kind === "removed" ? "-" : row.kind === "added" ? "+" : ""}
            </span>
            <span className="pr-4 whitespace-pre text-foreground">
              {row.kind === "removed" ? <span className="sr-only">Removed: </span> : null}
              {row.kind === "added" ? <span className="sr-only">Added: </span> : null}
              {row.text || " "}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
