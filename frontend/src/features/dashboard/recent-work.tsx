import { Bot, FileCode, FileSpreadsheet, Inbox, LayoutDashboard, NotebookPen, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadErrorCard } from "@/components/ui/load-error-card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  compactSql,
  formatDuration,
  formatRelativeTime,
  isFailedRun,
  type QueryRun,
  type RecentType,
  type RecentWorkItem,
} from "./home-data";

const typeMeta: Record<RecentType, { label: string; icon: LucideIcon }> = {
  query: { label: "SQL", icon: FileCode },
  notebook: { label: "Notebook", icon: NotebookPen },
  file: { label: "Data file", icon: FileSpreadsheet },
  dashboard: { label: "Dashboard", icon: LayoutDashboard },
  agent: { label: "Agent", icon: Bot },
};

const frame = "overflow-hidden rounded-xl border border-border bg-surface";

/** What an empty tab says: SPEC "Empty state" title and cause. */
export type EmptyCopy = { title: string; body: string };

function activate(event: React.KeyboardEvent, run: () => void) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    run();
  }
}

/** Workspace files and saved-file runs: Name, Type, Location, Edited. */
export function RecentWorkTable({
  items,
  loading,
  hasError,
  empty,
  onRetry,
  onSelect,
}: {
  items: RecentWorkItem[];
  loading: boolean;
  hasError: boolean;
  empty: EmptyCopy;
  onRetry: () => void;
  onSelect: (item: RecentWorkItem) => void;
}) {
  if (loading && items.length === 0) return <SkeletonRows />;
  if (items.length === 0 && hasError) return <RecentWorkError onRetry={onRetry} />;
  if (items.length === 0) return <EmptyRows {...empty} />;

  return (
    <div className={frame}>
      {hasError ? <PartialNotice /> : null}
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Name</TableHead>
            {/* Tablet T1 keeps Name, Type and Edited; Location returns at desktop width. */}
            <TableHead className="w-[88px] lg:w-[120px]">Type</TableHead>
            <TableHead className="hidden w-[200px] lg:table-cell">Location</TableHead>
            <TableHead className="w-[88px] lg:w-[120px]">Edited</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => {
            const meta = typeMeta[item.type];
            return (
              <TableRow
                key={item.id}
                role="button"
                tabIndex={0}
                className="cursor-pointer focus-visible:bg-subtle focus-visible:outline-none"
                onClick={() => onSelect(item)}
                onKeyDown={(event) => activate(event, () => onSelect(item))}
              >
                {/* T1: 44 px rows without the type icon on a tablet. */}
                <TableCell className="h-10 max-w-0 sm:max-lg:h-11">
                  <div className="flex min-w-0 items-center gap-2">
                    <meta.icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground sm:max-lg:hidden" />
                    <span className="truncate type-body-medium">{item.title}</span>
                  </div>
                </TableCell>
                <TableCell className="h-10 sm:max-lg:h-11">{meta.label}</TableCell>
                <TableCell className="hidden h-10 max-w-[200px] truncate type-mono text-ink-secondary lg:table-cell">
                  {item.location}
                </TableCell>
                <TableCell className="h-10 sm:max-lg:h-11">{item.edited}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * P1b: on a phone, recent work is a touch list. Each row names the file, its
 * type and folder, and when it was last edited. Rows sit on a 64 px pitch
 * (63 px plus the divider).
 */
export function RecentWorkList({
  items,
  loading,
  hasError,
  empty,
  onRetry,
  onSelect,
}: {
  items: RecentWorkItem[];
  loading: boolean;
  hasError: boolean;
  empty: EmptyCopy;
  onRetry: () => void;
  onSelect: (item: RecentWorkItem) => void;
}) {
  if (loading && items.length === 0) return <p className="py-3 type-caption text-muted-foreground">Loading your recent work…</p>;
  if (items.length === 0 && hasError) return <RecentWorkError onRetry={onRetry} className="mb-0.5" />;
  if (items.length === 0) return <EmptyState icon={Inbox} title={empty.title} description={empty.body} className="py-5" />;
  return (
    <ul className="flex flex-col">
      {items.map((item) => {
        const meta = typeMeta[item.type];
        const where = item.location.split("/").filter(Boolean).join(" / ");
        return (
          <li key={item.id} className="border-b border-divider last:border-b-0">
            <button
              type="button"
              onClick={() => onSelect(item)}
              className="flex min-h-15.75 w-full items-center gap-3 px-1 text-start focus-visible:bg-subtle focus-visible:outline-none"
            >
              <meta.icon aria-hidden="true" className="size-5 shrink-0 text-ink-secondary" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-medium text-foreground">{item.title}</span>
                <span className="truncate type-caption text-muted-foreground">
                  {where ? `${meta.label} · ${where}` : meta.label}
                </span>
              </span>
              <span className="shrink-0 type-caption text-ink-secondary tabular-nums">{item.edited}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Frame 01c: the user's own query runs: Query, Run as, Rows, Time, Ran. */
export function QueryRunsTable({
  runs,
  loading,
  hasError,
  empty,
  onRetry,
  onSelect,
}: {
  runs: QueryRun[];
  loading: boolean;
  hasError: boolean;
  empty: EmptyCopy;
  onRetry: () => void;
  onSelect: (run: QueryRun) => void;
}) {
  if (loading && runs.length === 0) return <SkeletonRows />;
  if (runs.length === 0 && hasError) return <RecentWorkError onRetry={onRetry} />;
  if (runs.length === 0) return <EmptyRows {...empty} />;

  return (
    <div className={frame}>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Query</TableHead>
            <TableHead className="w-[96px]">Run as</TableHead>
            <TableHead className="w-[64px] text-right">Rows</TableHead>
            <TableHead className="w-[72px] text-right">Time</TableHead>
            <TableHead className="w-[88px]">Ran</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map((run) => {
            const failed = isFailedRun(run);
            return (
              <TableRow
                key={run.log_id || run.query_id}
                role="button"
                tabIndex={0}
                className="cursor-pointer focus-visible:bg-subtle focus-visible:outline-none"
                onClick={() => onSelect(run)}
                onKeyDown={(event) => activate(event, () => onSelect(run))}
              >
                <TableCell className="h-10 max-w-0 truncate type-mono">{compactSql(run.sql_text)}</TableCell>
                <TableCell className="h-10 max-w-[96px] truncate type-mono text-ink-secondary">
                  {run.active_role || "—"}
                </TableCell>
                <TableCell className={cn("h-10 text-right tabular-nums", failed && "text-status-danger")}>
                  {failed ? "Failed" : run.rows_affected === null || run.rows_affected === undefined ? "—" : run.rows_affected.toLocaleString()}
                </TableCell>
                <TableCell className="h-10 text-right tabular-nums">{formatDuration(run.duration_ms)}</TableCell>
                <TableCell className="h-10">{formatRelativeTime(run.event_time)}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function PartialNotice() {
  return (
    <p role="status" className="border-b border-divider bg-status-warning-bg px-2.5 py-2 type-caption text-status-warning">
      Some recent work could not be loaded.
    </p>
  );
}

function SkeletonRows() {
  return (
    <div className={cn(frame, "divide-y divide-divider")} aria-label="Loading recent work">
      <div className="h-[30px] border-b border-border" />
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex h-10 items-center gap-3 px-2.5">
          <span className="h-2.5 w-48 animate-pulse rounded-xs bg-emphasis" />
          <span className="ms-auto h-2 w-20 animate-pulse rounded-xs bg-muted" />
        </div>
      ))}
    </div>
  );
}

/** SPEC "Empty state" inside the table's card: tile, Title/Section and the cause. */
function EmptyRows({ title, body }: EmptyCopy) {
  return (
    <div className={frame}>
      <EmptyState icon={Inbox} title={title} description={body} />
    </div>
  );
}

/** Frame 83 "Error": what failed, that nothing is lost, and Try again. */
function RecentWorkError({ onRetry, className }: { onRetry: () => void; className?: string }) {
  return (
    <LoadErrorCard title="Recent work could not load" onRetry={onRetry} healthLink={false} className={className}>
      Your files and queries are safe. Try again in a moment.
    </LoadErrorCard>
  );
}
