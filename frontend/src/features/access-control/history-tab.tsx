/**
 * History tab (frame 44b): every access change LakeSpace made through Ranger,
 * read from the Audit trail's security admin events.
 */
import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AlertCircle, History } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  InitialsAvatar,
  LakeEmpty,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from "@/features/monitoring/components/lake-kit";
import { api } from "@/lib/api-client";

type AuditItem = {
  log_id: string;
  event_time: string;
  user_name: string;
  object_type: string;
  object_name: string;
  action: string;
  status: string;
};

type ChangeKind = "Created" | "Changed" | "Removed";

/** What each security admin action did, in words, and its change kind. */
const ACTIONS: Record<string, { kind: ChangeKind; text: string }> = {
  CREATE_ROLE: { kind: "Created", text: "Created the role" },
  DROP_ROLE: { kind: "Removed", text: "Dropped the role" },
  GRANT_ROLE: { kind: "Changed", text: "Granted the role to a person" },
  REVOKE_ROLE: { kind: "Removed", text: "Revoked the role from a person" },
  GRANT_ROLE_TO_ROLE: { kind: "Changed", text: "Nested a role" },
  REVOKE_ROLE_FROM_ROLE: { kind: "Removed", text: "Removed a nested role" },
  GRANT_ACCESS: { kind: "Changed", text: "Allowed a role to use a table" },
  REVOKE_ACCESS: { kind: "Removed", text: "Took table access away" },
  PUT_DATA_SCOPE: { kind: "Changed", text: "Set which rows a role sees" },
  PUT_MASK: { kind: "Changed", text: "Set how a column is hidden" },
};

const KIND_TONE: Record<ChangeKind, "success" | "info" | "danger"> = {
  Created: "success",
  Changed: "info",
  Removed: "danger",
};

function describe(item: AuditItem) {
  return (
    ACTIONS[item.action] ?? {
      kind: "Changed" as ChangeKind,
      text: item.action.replace(/_/g, " ").toLowerCase(),
    }
  );
}

function when(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "—";
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
}

export function AccessHistoryTab() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [search, setSearch] = useState("");

  const history = useQuery({
    queryKey: ["access-control", "history", page, pageSize],
    queryFn: () =>
      api.get<{ items: AuditItem[]; total: number }>(
        `/monitoring/audit?${new URLSearchParams({
          event_type: "security_admin",
          limit: String(pageSize),
          offset: String((page - 1) * pageSize),
        }).toString()}`,
      ),
    placeholderData: keepPreviousData,
  });

  const items = history.data?.items ?? [];
  const total = history.data?.total ?? 0;
  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return items;
    return items.filter((item) =>
      [item.user_name, item.object_name, item.object_type, describe(item).text]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [items, search]);

  return (
    <>
      <Toolbar>
        <ToolbarSearch
          value={search}
          onChange={setSearch}
          placeholder="Search rules or people"
        />
        <ToolbarSpacer />
        <span className="type-caption text-muted-foreground">
          {search.trim()
            ? `${shown.length} of ${items.length} on this page`
            : `${total} ${total === 1 ? "change" : "changes"}`}
        </span>
      </Toolbar>
      <TableCard>
        {history.isPending ? (
          <SkeletonRows rows={5} label="Loading access history" />
        ) : history.isError ? (
          <LakeEmpty
            icon={AlertCircle}
            title="Could not load the history"
            description="The audit trail did not respond. Retry in a moment."
            action={
              <Button variant="outline" onClick={() => void history.refetch()}>
                Retry
              </Button>
            }
          />
        ) : shown.length === 0 ? (
          <LakeEmpty
            icon={History}
            title={search.trim() ? "No changes match" : "No access changes yet"}
            description={
              search.trim()
                ? "Clear the search to see every change."
                : "Rules and role changes made in LakeSpace appear here."
            }
          />
        ) : (
          <>
            <Table className="min-w-[720px] table-fixed">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-[130px] ps-2.5">When</TableHead>
                  <TableHead className="w-[150px]">Changed by</TableHead>
                  <TableHead>Rule or role</TableHead>
                  <TableHead className="w-[110px]">Change</TableHead>
                  <TableHead className="w-[300px]">What changed</TableHead>
                  <TableHead className="w-[64px] pe-2.5">
                    <span className="sr-only">Open in Audit</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((item) => {
                  const change = describe(item);
                  return (
                    <TableRow key={item.log_id}>
                      <TableCell className="ps-2.5">
                        <span className="type-mono text-ink-secondary">
                          {when(item.event_time)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="flex min-w-0 items-center gap-2">
                          {item.user_name ? (
                            <InitialsAvatar name={item.user_name} />
                          ) : null}
                          <span className="truncate">
                            {item.user_name || "—"}
                          </span>
                        </span>
                      </TableCell>
                      <TableCell className="truncate">
                        <span className="type-mono text-foreground">
                          {item.object_name || "—"}
                        </span>
                      </TableCell>
                      <TableCell>
                        <StatusBadge tone={KIND_TONE[change.kind]}>
                          {change.kind}
                        </StatusBadge>
                      </TableCell>
                      <TableCell className="truncate">{change.text}</TableCell>
                      <TableCell className="pe-2.5">
                        <Link
                          to="/monitoring/audit"
                          className="type-body text-lake hover:underline"
                        >
                          View
                        </Link>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={total}
              pageSizes={[10, 25, 50]}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value);
                setPage(1);
              }}
            />
          </>
        )}
      </TableCard>
    </>
  );
}
