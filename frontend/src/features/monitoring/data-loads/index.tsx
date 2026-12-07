import { useEffect, useMemo, useState } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  CircleX,
  Copy,
  MessageSquare,
  RefreshCw,
  SearchX,
  UploadCloud,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { ASK_ASTRO_EVENT } from "@/features/assistant/assistant-provider";
import { cn } from "@/lib/utils";
import { formatDateTime, formatDuration, formatNumber } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { RefreshBanner } from "@/components/ui/loading-overlay";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { statusLabel, statusTone } from "@/components/ui/status-tone";
import { Sheet, SheetContent, SheetFooter } from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
} from "@/components/ui/table";
import {
  Callout,
  IconTile,
  LakeEmpty,
  LakePage,
  Segmented,
  SkeletonRows,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from "../components/lake-kit";
import {
  MonitoringTableHeader,
  MonitoringTableViewport,
  TableMessageRow,
} from "../components/expandable-row";
import { DrawerTitleRow, PropertyList } from "../components/lake-overlays";

type DataLoadItem = {
  label: string;
  db_name: string;
  table_name: string;
  load_type: string;
  state: string;
  progress: number;
  create_time: string;
  load_start_time: string | null;
  load_commit_time: string | null;
  load_finish_time: string | null;
  width_error?: { column: string; limit: number } | null;
  error_msg: string | null;
  sink_rows: number;
  scan_rows: number;
  /** Present on LakeSpace loads; StarRocks reports no rejected rows here. */
  rows_rejected?: number;
  first_rejected?: FirstRejected | null;
  load_log?: LoadLogEntry[];
  pipe_name?: string | null;
  stage_name?: string | null;
  user_name?: string | null;
  role_name?: string | null;
};

/** Where the first rejected row is and why; never the row's values. */
type FirstRejected = {
  file: string;
  row: number | null;
  column: string | null;
  reason: string | null;
};

/** One file a load read. */
type LoadLogEntry = {
  file: string;
  status: string;
  rows_loaded: number;
  rows_rejected: number;
  note: string | null;
};

type DataLoadsResponse = {
  items: DataLoadItem[];
  total: number;
};

const COMPACT = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** Seven data columns; a row opens the load drawer. */
const COLUMN_COUNT = 7;

type LoadStats = {
  total: number;
  finished: number;
  cancelled: number;
  loading: number;
  other: number;
};

/** `48s`, `1m 03s`, `1h 05m`: seconds stay two digits once minutes show. */
function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 60_000) return formatDuration(ms);
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours
    ? `${hours}h ${pad(minutes)}m`
    : `${minutes}m ${pad(total % 60)}s`;
}

/**
 * Elapsed time from creation to finish, or commit when it has not finished.
 * A load still running counts up to now.
 */
function loadDuration(item: DataLoadItem, now = Date.now()): string {
  const endTime = item.load_finish_time ?? item.load_commit_time;
  const end = endTime
    ? new Date(endTime).getTime()
    : item.state.toUpperCase() === "LOADING"
      ? now
      : null;
  if (end === null) return "—";
  return formatElapsed(end - new Date(item.create_time).getTime());
}

/** Rows below a million in full, larger counts compact: `18,204`, `30.8M`. */
function formatRows(rows: number): string {
  return rows < 1_000_000 ? formatNumber(rows) : COMPACT.format(rows);
}

/** StarRocks marks a load that stopped on an error as CANCELLED; LakeSpace
 * reports LOADED, PARTIALLY_LOADED (some rows rejected) or LOAD_FAILED. */
function loadStatus(state: string): { tone: StatusTone; label: string } {
  switch (state.toUpperCase()) {
    case "LOADING":
      return { tone: "info", label: "Loading" };
    case "LOADED":
      return { tone: "success", label: "Finished" };
    case "PARTIALLY_LOADED":
      return { tone: "warning", label: "Partially loaded" };
    case "CANCELLED":
    case "LOAD_FAILED":
      return { tone: "danger", label: "Failed" };
    default:
      return { tone: statusTone(state), label: statusLabel(state) };
  }
}

/** Whether a failed load can be queued again, and the retry itself. */
function useLoadRetry(load: DataLoadItem | null) {
  const client = useQueryClient();
  const epoch = useAuthStore((s) => s.securityEpoch);
  const identity = load
    ? { database: load.db_name, table: load.table_name, label: load.label }
    : null;
  const options = useQuery({
    queryKey: ["load-recovery", epoch, identity],
    enabled: Boolean(identity && load?.error_msg),
    queryFn: ({ signal }) =>
      api.request<{ can_retry: boolean }>(
        "/monitoring/loads/recovery?" + new URLSearchParams(identity!),
        { signal, securityEpoch: epoch },
      ),
    retry: false,
  });
  const retry = useMutation({
    mutationFn: () =>
      api.request("/monitoring/loads/retry", {
        method: "POST",
        body: JSON.stringify(identity),
        securityEpoch: epoch,
      }),
    onSuccess: async () => {
      toast.success("Pipe file queued for retry");
      await client.invalidateQueries({ queryKey: ["load-recovery", epoch] });
      await client.invalidateQueries({ queryKey: ["monitoring-loads"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return { canRetry: Boolean(options.data?.can_retry), retry };
}

function askAstroToFix(load: DataLoadItem) {
  window.dispatchEvent(
    new CustomEvent(ASK_ASTRO_EVENT, {
      detail: `The load ${load.label} into ${load.db_name}.${load.table_name} failed: ${load.error_msg ?? "no error was reported"} Explain the cause and propose a fix for me to review.`,
    }),
  );
}

/** The progress bar mirrors the status tone so the two never disagree. */
const PROGRESS_TONE_CLASS = {
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
  info: "bg-status-info",
  neutral: "bg-muted-foreground",
  primary: "bg-primary",
} as const;

export function MonitoringDataLoads() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [stateFilter, setStateFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [openLoad, setOpenLoad] = useState<DataLoadItem | null>(null);

  const loadsQuery = useQuery<DataLoadsResponse>({
    queryKey: ["monitoring-loads", page, pageSize, stateFilter],
    queryFn: () => {
      const params = new URLSearchParams({
        limit: String(pageSize),
        offset: String((page - 1) * pageSize),
      });
      if (stateFilter) params.set("state", stateFilter);
      return api.get<DataLoadsResponse>(
        `/monitoring/loads?${params.toString()}`,
      );
    },
    placeholderData: keepPreviousData,
  });
  const statsQuery = useQuery<LoadStats>({
    queryKey: ["monitoring-loads-stats"],
    queryFn: () => api.get<LoadStats>("/monitoring/loads/stats"),
    retry: false,
  });
  const stats = statsQuery.data;

  useEffect(() => {
    if (loadsQuery.error) {
      toast.error("Failed to load data loads", {
        description: loadsQuery.error.message,
      });
    }
  }, [loadsQuery.error]);

  const items = loadsQuery.data?.items ?? [];
  const filteredItems = useMemo(() => {
    const normalizedSearch = searchQuery.trim().toLowerCase();
    if (!normalizedSearch) return items;

    return items.filter((item) =>
      [
        item.label,
        item.db_name,
        item.table_name,
        item.load_type,
        item.state,
        item.error_msg ?? "",
        item.pipe_name ?? "",
      ].some((value) => value.toLowerCase().includes(normalizedSearch)),
    );
  }, [items, searchQuery]);

  const total = loadsQuery.data?.total ?? 0;
  const failedLoad = filteredItems.find((item) => item.error_msg);
  const hasFilters = Boolean(searchQuery || stateFilter);
  // Search runs over the page already loaded, so while it is active the
  // toolbar counts matches on this page.

  const handlePageChange = (newPage: number) => {
    setPage(newPage);
    setOpenLoad(null);
  };

  const handleFilterChange = (
    setter: (value: string) => void,
    value: string,
  ) => {
    setter(value);
    setPage(1);
    setOpenLoad(null);
  };

  return (
    <LakePage
      title="Data Loads"
      description="Stream, broker and stage loads with progress and errors."
      actions={
        <Button
          variant="outline"
          disabled={loadsQuery.isFetching}
          onClick={() => void loadsQuery.refetch()}
        >
          <RefreshCw className={cn(loadsQuery.isFetching && "animate-spin")} />
          Refresh
        </Button>
      }
    >
      <Toolbar>
        <ToolbarSearch
          value={searchQuery}
          onChange={(value) => {
            setSearchQuery(value);
            setOpenLoad(null);
          }}
          placeholder="Search label or table"
        />
        <Segmented
          label="Load state"
          items={[
            { value: "", label: "All", count: stats?.total },
            { value: "LOADING", label: "Loading", count: stats?.loading },
            { value: "FINISHED", label: "Finished", count: stats?.finished },
            { value: "CANCELLED", label: "Failed", count: stats?.cancelled },
          ]}
          value={stateFilter}
          onChange={(value) => handleFilterChange(setStateFilter, value)}
        />
        {searchQuery.trim() ? (
          <>
            <ToolbarSpacer />
            <span className="type-caption text-muted-foreground">
              {filteredItems.length} of {items.length} on this page
            </span>
          </>
        ) : null}
      </Toolbar>

      <MonitoringTableViewport>
        {loadsQuery.isFetching && !loadsQuery.isLoading ? (
          <RefreshBanner label="Loading data loads…" />
        ) : null}

        <Table>
          <MonitoringTableHeader expandable={false}>
            <TableHead className="ps-2.5">Label</TableHead>
            <TableHead className="hidden w-[180px] md:table-cell">
              Target
            </TableHead>
            <TableHead className="hidden w-[90px] lg:table-cell">
              Type
            </TableHead>
            <TableHead className="w-[110px]">Status</TableHead>
            <TableHead className="hidden w-[150px] sm:table-cell">
              Progress
            </TableHead>
            <TableHead className="hidden w-[90px] text-right lg:table-cell">
              Rows
            </TableHead>
            <TableHead className="w-[90px] pe-2.5 text-right">
              Duration
            </TableHead>
          </MonitoringTableHeader>
          <TableBody>
            {loadsQuery.isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={5} label="Loading data loads" />
              </TableMessageRow>
            ) : loadsQuery.isError ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={AlertTriangle}
                  title="Could not load data loads"
                  description="The monitoring API did not respond. Check the connection and retry."
                  action={
                    <Button
                      variant="outline"
                      onClick={() => void loadsQuery.refetch()}
                    >
                      Retry
                    </Button>
                  }
                />
              </TableMessageRow>
            ) : filteredItems.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={SearchX}
                  title={
                    hasFilters ? "No loads match these filters" : "No loads yet"
                  }
                  description={
                    hasFilters
                      ? "Clear the filters to widen the search."
                      : "Loads appear here as soon as data is loaded into a table."
                  }
                  action={
                    hasFilters ? (
                      <Button
                        variant="outline"
                        onClick={() => {
                          setSearchQuery("");
                          setStateFilter("");
                          setPage(1);
                        }}
                      >
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              </TableMessageRow>
            ) : (
              filteredItems.map((item) => {
                const rowKey = `${item.label}-${item.create_time}`;
                const progressPct = Math.round(
                  (typeof item.progress === "number" ? item.progress : 0) * 100,
                );
                const duration = loadDuration(item);
                const { tone, label: status } = loadStatus(item.state);

                return (
                  <TableRow
                    key={rowKey}
                    data-state={
                      (openLoad ?? failedLoad) === item ? "selected" : undefined
                    }
                    className="cursor-pointer"
                    onClick={() => setOpenLoad(item)}
                  >
                    <TableCell className="max-w-0 ps-2.5">
                      <button
                        type="button"
                        aria-label={`Open load ${item.label}`}
                        title={item.label}
                        onClick={(event) => {
                          event.stopPropagation();
                          setOpenLoad(item);
                        }}
                        className="block max-w-full truncate rounded-xs text-start type-mono outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {item.label}
                      </button>
                    </TableCell>
                    <TableCell className="hidden max-w-0 md:table-cell">
                      <span className="block truncate type-mono text-ink-secondary">
                        {item.db_name}.{item.table_name}
                      </span>
                    </TableCell>
                    <TableCell className="hidden capitalize lg:table-cell">
                      {item.load_type.toLowerCase()}
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={tone}>{status}</StatusBadge>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <div className="flex items-center gap-2">
                        <div
                          role="progressbar"
                          aria-label={`Progress of ${item.label}`}
                          aria-valuenow={progressPct}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-1 w-16 overflow-hidden rounded-full bg-muted"
                        >
                          <div
                            className={cn(
                              "h-full rounded-full",
                              PROGRESS_TONE_CLASS[tone],
                            )}
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <span className="type-caption tabular-nums text-muted-foreground">
                          {progressPct}%
                        </span>
                      </div>
                    </TableCell>
                    <TableCell
                      className="hidden text-right tabular-nums lg:table-cell"
                      title={formatNumber(item.sink_rows ?? 0)}
                    >
                      {formatRows(item.sink_rows ?? 0)}
                    </TableCell>
                    <TableCell className="pe-2.5 text-right tabular-nums">
                      {duration}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        {total > pageSize ? (
          <TableFooterBar
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={handlePageChange}
            onPageSizeChange={(value) => {
              setPageSize(value);
              setPage(1);
              setOpenLoad(null);
            }}
          />
        ) : null}
      </MonitoringTableViewport>

      {failedLoad ? <FailedLoadCard load={failedLoad} /> : null}
      <LoadSheet load={openLoad} onClose={() => setOpenLoad(null)} />
    </LakePage>
  );
}

/** Frame 52: the latest failed load under the table, with its next steps. */
function FailedLoadCard({ load }: { load: DataLoadItem }) {
  const { canRetry, retry } = useLoadRetry(load);
  return (
    <section
      aria-label={`${load.label} failed`}
      className="flex flex-col gap-2 rounded-xl bg-status-danger-bg p-4"
    >
      <h2 className="flex items-center gap-2 type-body-medium text-foreground">
        <CircleX aria-hidden="true" className="size-4 text-status-danger" />
        {load.label} stopped at row {formatNumber(load.sink_rows ?? 0)}
      </h2>
      <p className="type-body text-ink-secondary">{load.error_msg}</p>
      <div className="flex flex-wrap gap-2">
        {canRetry ? (
          <Button
            variant="outline"
            size="sm"
            disabled={retry.isPending}
            onClick={() => retry.mutate()}
          >
            <RefreshCw />
            Retry load
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={() => askAstroToFix(load)}>
          <MessageSquare />
          Fix with Astro
        </Button>
      </div>
    </section>
  );
}

/** Load detail drawer (frame 52a): what the load reported, and its error. */
function LoadSheet({
  load,
  onClose,
}: {
  load: DataLoadItem | null;
  onClose: () => void;
}) {
  const epoch = useAuthStore((s) => s.securityEpoch);
  const { canRetry, retry } = useLoadRetry(load);
  const widen = useMutation({
    mutationFn: async () => {
      if (!load?.width_error) throw new Error("No column width was reported.");
      const { column, limit } = load.width_error;
      const quote = (name: string) => {
        if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name))
          throw new Error(
            "Open the table in a worksheet to review this identifier.",
          );
        return "`" + name + "`";
      };
      if (!Number.isInteger(limit) || limit <= 0 || limit >= 65533)
        throw new Error("Review this column’s type in a worksheet.");
      const content =
        "-- Review the column type, nullability and defaults before running.\nALTER TABLE " +
        quote(load.db_name) +
        "." +
        quote(load.table_name) +
        " MODIFY COLUMN " +
        quote(column) +
        " VARCHAR(" +
        Math.min(65533, limit * 2) +
        ");";
      return api.request<{ entry: { id: string } }>("/workspaces/files", {
        method: "POST",
        securityEpoch: epoch,
        body: JSON.stringify({
          name: "Widen " + column + " " + crypto.randomUUID() + ".sql",
          content,
        }),
      });
    },
    onSuccess: ({ entry }) => {
      if (useAuthStore.getState().securityEpoch === epoch)
        window.location.assign(
          "/workspaces?file=" + encodeURIComponent(entry.id),
        );
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const copyLabel = () => {
    if (!load) return;
    void navigator.clipboard
      ?.writeText(load.label)
      .then(() => toast.success("Load label copied"))
      .catch(() => toast.error("Could not copy the load label"));
  };
  const status = load ? loadStatus(load.state) : null;
  const progressPct = load ? Math.round((load.progress ?? 0) * 100) : 0;
  return (
    <Sheet open={Boolean(load)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="sm:max-w-[480px]">
        {load ? (
          <>
            <DrawerTitleRow
              tile={
                <IconTile
                  icon={UploadCloud}
                  tone={load.error_msg ? "rose" : "lake"}
                />
              }
              eyebrow={`${load.load_type.charAt(0)}${load.load_type.slice(1).toLowerCase()} load · ${status?.label.toLowerCase()}`}
              title={<span className="type-mono">{load.label}</span>}
            />
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4">
              {load.error_msg ? (
                <Callout
                  tone="danger"
                  title={`Stopped after loading ${formatNumber(load.sink_rows ?? 0)} of ${formatNumber(load.scan_rows ?? 0)} rows read`}
                >
                  {load.error_msg}
                </Callout>
              ) : null}
              <PropertyList
                keyWidth={110}
                items={[
                  {
                    label: "Target",
                    value: `${load.db_name}.${load.table_name}`,
                    mono: true,
                  },
                  {
                    label: "Status",
                    value: (
                      <StatusBadge tone={status?.tone ?? "neutral"}>
                        {status?.label}
                      </StatusBadge>
                    ),
                  },
                  {
                    label: "Created",
                    value: formatDateTime(load.create_time, { seconds: true }),
                  },
                  {
                    label: "Started",
                    value: load.load_start_time
                      ? formatDateTime(load.load_start_time, { seconds: true })
                      : null,
                  },
                  {
                    label: "Committed",
                    value: load.load_commit_time
                      ? formatDateTime(load.load_commit_time, { seconds: true })
                      : null,
                  },
                  {
                    label: "Finished",
                    value: load.load_finish_time
                      ? formatDateTime(load.load_finish_time, { seconds: true })
                      : null,
                  },
                  { label: "Duration", value: loadDuration(load) },
                  { label: "Progress", value: `${progressPct}%` },
                  {
                    label: "Rows scanned",
                    value: formatNumber(load.scan_rows ?? 0),
                  },
                  {
                    label: "Rows loaded",
                    value: formatNumber(load.sink_rows ?? 0),
                  },
                  ...(load.rows_rejected != null
                    ? [
                        {
                          label: "Rows rejected",
                          value: formatNumber(load.rows_rejected),
                        },
                      ]
                    : []),
                  ...(load.pipe_name
                    ? [{ label: "Pipe", value: load.pipe_name, mono: true }]
                    : []),
                  ...(load.stage_name
                    ? [{ label: "Stage", value: load.stage_name, mono: true }]
                    : []),
                  ...(load.user_name
                    ? [{ label: "Loaded by", value: load.user_name }]
                    : []),
                  ...(load.role_name
                    ? [{ label: "Role", value: load.role_name, mono: true }]
                    : []),
                ]}
              />
              {load.first_rejected ? (
                <section className="space-y-2 border-t pt-3">
                  <h3 className="font-medium">First rejected row</h3>
                  <PropertyList
                    keyWidth={110}
                    items={[
                      {
                        label: "File",
                        value: load.first_rejected.file,
                        mono: true,
                      },
                      {
                        label: "Row",
                        value:
                          load.first_rejected.row == null
                            ? null
                            : formatNumber(load.first_rejected.row),
                      },
                      {
                        label: "Column",
                        value: load.first_rejected.column,
                        mono: true,
                      },
                      { label: "Reason", value: load.first_rejected.reason },
                    ]}
                  />
                  <p className="text-sm text-muted-foreground">
                    Load history keeps where a rejected row is and why, never
                    its values. Open the file in the stage to see the row.
                  </p>
                </section>
              ) : null}
              {load.load_log && load.load_log.length > 0 ? (
                <section className="space-y-2 border-t pt-3">
                  <h3 className="font-medium">Load log</h3>
                  <ul className="divide-y divide-border">
                    {load.load_log.map((entry) => (
                      <li
                        key={entry.file}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 type-caption"
                      >
                        <span
                          className="min-w-0 flex-1 truncate type-mono"
                          title={entry.file}
                        >
                          {entry.file}
                        </span>
                        <StatusBadge tone={loadStatus(entry.status).tone}>
                          {loadStatus(entry.status).label}
                        </StatusBadge>
                        <span className="tabular-nums text-muted-foreground">
                          {formatNumber(entry.rows_loaded)} loaded
                        </span>
                        <span className="tabular-nums text-muted-foreground">
                          {formatNumber(entry.rows_rejected)} rejected
                        </span>
                        {entry.note ? (
                          <span className="text-muted-foreground">
                            {entry.note}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {load.error_msg && (
                <section className="space-y-2 border-t pt-3">
                  <h3 className="font-medium">Recover</h3>
                  <p className="text-sm text-muted-foreground">
                    The cell value is unavailable in load history. Read the
                    source file with an authorized role to inspect it.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {load.width_error && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={widen.isPending}
                        onClick={() => widen.mutate()}
                      >
                        Widen column
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => askAstroToFix(load)}
                    >
                      <MessageSquare />
                      Fix with Astro
                    </Button>
                  </div>
                </section>
              )}
            </div>
            <SheetFooter className="justify-between">
              <Button variant="ghost" size="sm" onClick={copyLabel}>
                <Copy />
                Copy load label
              </Button>
              {load.error_msg && canRetry ? (
                <Button
                  disabled={retry.isPending}
                  onClick={() => retry.mutate()}
                >
                  <RefreshCw />
                  Retry load
                </Button>
              ) : null}
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
