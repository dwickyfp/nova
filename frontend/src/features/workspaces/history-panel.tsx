import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { FileCode2, Loader2, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { diffLines } from "@/features/assistant/query-attach";
import type { WorkspaceSpace } from "./explorer/api";
import type { FileVersion, FileVersionResponse, FileVersionsResponse, WorkspaceEntry } from "./types";

/** A saved version picked in the History panel, shown read-only in the editor. */
export type PastVersion = {
  entryId: string;
  fileName: string;
  version: number;
  savedAt: string | null;
  content: string;
  /** The version before it ("" for the first), for the inline diff. */
  previous: string;
};

const versionsKey = (entryId: string) => ["workspaces", "file-versions", entryId];
const fetchVersions = (entryId: string) =>
  api.get<FileVersionsResponse>(`/workspaces/files/${encodeURIComponent(entryId)}/versions`);
const fetchVersion = (entryId: string, version: number) =>
  api.get<FileVersionResponse>(
    `/workspaces/files/${encodeURIComponent(entryId)}/versions/${version}`,
  );

/** Reads one version and the one before it, for the editor's diff view. */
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
  };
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
  value ? new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";

type Row = { entry: WorkspaceEntry; version: FileVersion; first: boolean };

/**
 * History (frame 02g): the saves of a workspace's SQL files, newest first,
 * grouped by day. "This file" lists the open file's versions. Picking one
 * shows it in the editor next to the version before it. Saves list the file
 * and time; who saved each version is not recorded with the version yet.
 */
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
  const loading = queries.some((query) => query.isLoading);
  const rows = useMemo(() => {
    const all: Row[] = [];
    shown.forEach((entry, index) => {
      const versions = queries[index]?.data?.versions ?? [];
      const lowest = Math.min(...versions.map((item) => item.version));
      for (const version of versions) all.push({ entry, version, first: version.version === lowest });
    });
    return all.sort((a, b) => (b.version.created_at ?? "").localeCompare(a.version.created_at ?? ""));
  }, [shown, queries]);
  const groups = useMemo(() => {
    const out: Array<{ day: string; rows: Row[] }> = [];
    for (const row of rows) {
      const day = dayLabel(row.version.created_at);
      const last = out[out.length - 1];
      if (last?.day === day) last.rows.push(row);
      else out.push({ day, rows: [row] });
    }
    return out;
  }, [rows]);
  const versionsOf = (entryId: string) =>
    queries[shown.findIndex((file) => file.id === entryId)]?.data?.versions ?? [];
  const spaceName = space.kind === "personal" ? "My workspace" : space.name;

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
        {loading && !rows.length ? (
          <div className="flex h-24 items-center justify-center text-muted-foreground">
            <Loader2 aria-label="Loading history" className="size-4 animate-spin" />
          </div>
        ) : !rows.length ? (
          <p className="px-2 py-6 text-center type-body text-muted-foreground">
            {tab === "file" ? "This file has no saved versions yet." : "No saved versions yet."}
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.day} aria-label={group.day} className="pb-2">
              <h3 className="flex h-7 items-center px-2 type-caption text-muted-foreground">{group.day}</h3>
              <ul className="flex flex-col gap-0.5">
                {group.rows.map((row) => {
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
                        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted">
                          <FileCode2 aria-hidden className="size-3.5 text-ink-secondary" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="type-body text-foreground">
                            {row.first ? "Created" : "Saved"} version {row.version.version}
                          </span>
                          <span className="truncate type-mono text-foreground">{row.entry.name}</span>
                          <span className="type-caption text-muted-foreground tabular-nums">
                            {clock(row.version.created_at)}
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
  return (
    <div
      role="status"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-selected pr-2 pl-4"
    >
      <span className="type-body-medium text-foreground">Version {past.version}</span>
      <span className="truncate type-caption text-muted-foreground">
        {past.fileName} · {dayLabel(past.savedAt)} {clock(past.savedAt)}
      </span>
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
              "grid grid-cols-[3px_2.5rem_2.5rem_1.25rem_auto] items-center",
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
