/**
 * History tab (frame 44b): every access change in the policy store, read from
 * the audit record: what LakeSpace's pages recorded, and the store's own record
 * of changes made in SQL or another client. Reading it needs a role that may
 * read Audit.
 */
import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AlertCircle, History } from "lucide-react";
import { AuditEventSheet, type AuditItem } from "@/features/monitoring/audit-trail";
import { DateRangeFilter, presetRange, type PeriodValue } from "@/features/monitoring/components/date-range-filter";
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
  FilterPopover,
  InitialsAvatar,
  Segmented,
  LakeEmpty,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from "@/features/monitoring/components/lake-kit";
import { ApiError, api } from "@/lib/api-client";

type ChangeKind = "Created" | "Changed" | "Removed";

/**
 * What each action did, in words, and its change kind (the server's
 * ``change_kind`` filter uses the same rule: CREATE is Created; DELETE, DROP,
 * REVOKE and DETACH are Removed; the rest Changed).
 */
const ACTIONS: Record<string, { kind: ChangeKind; text: string }> = {
  CREATE_MASK: { kind: "Created", text: "Created a column mask" },
  CREATE_ROW_CONDITION: { kind: "Created", text: "Created a row filter" },
  CHANGE_MASK: { kind: "Changed", text: "Changed a column mask" },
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
  ALTER_ROLE: { kind: "Changed", text: "Changed the role" },
  GRANT_PRIVILEGE: { kind: "Changed", text: "Granted a privilege" },
  ALTER_GRANT: { kind: "Changed", text: "Changed a grant" },
  REVOKE_PRIVILEGE: { kind: "Removed", text: "Revoked a privilege" },
  CREATE_POLICY: { kind: "Created", text: "Created a data policy" },
  DROP_POLICY: { kind: "Removed", text: "Dropped a data policy" },
  ATTACH_POLICY: { kind: "Changed", text: "Applied a data policy to a table" },
  DETACH_POLICY: { kind: "Removed", text: "Removed a data policy from a table" },
  GRANT_IMPERSONATION: { kind: "Changed", text: "Let a role act as a person" },
  REVOKE_IMPERSONATION: { kind: "Removed", text: "Stopped a role acting as a person" },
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
  const [pageSize, setPageSize] = useState(6);
  const [search, setSearch] = useState("");

  const [period, setPeriod] = useState<PeriodValue | null>(() => presetRange("month30"));
  const [users, setUsers] = useState<string[]>([]);
  const [kind, setKind] = useState("");
  const [openEvent, setOpenEvent] = useState<AuditItem | null>(null);
  // Access changes of every kind: the server selects them, not one event type.
  const params = new URLSearchParams({rule_changes_only: "true", limit: String(pageSize),
    offset: String((page - 1) * pageSize)});
  if (period) {
    params.set("date_from", period.from.toISOString());
    params.set("date_to", period.to.toISOString());
  }
  if (kind) params.set("change_kind", kind);
  if (search.trim()) params.set("change_search", search.trim());
  users.forEach(user => params.append("users", user));
  const history = useQuery({
    queryKey: ["access-control", "history", params.toString()],
    queryFn: () => api.get<{items: AuditItem[]; total: number;
      people?: {user_name: string; count: number}[]}>(`/monitoring/audit?${params}`),
    placeholderData: keepPreviousData,
    // A refusal is an answer; only a failure of the audit trail is retried.
    retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 3,
  });
  const shown = history.data?.items ?? [];
  const forbidden = history.error instanceof ApiError && history.error.status === 403;
  const total = history.data?.total ?? 0;
  return (
    <>
      <Toolbar>
        <ToolbarSearch
          value={search}
          onChange={value => {setSearch(value); setPage(1)}}
          placeholder="Search rules or people"
        />
        <Segmented label="Change" value={kind} onChange={value => {setKind(value); setPage(1)}}
          items={["", "Created", "Changed", "Removed"].map(value => ({value, label: value || "All"}))} />
        <DateRangeFilter value={period} onChange={value => {setPeriod(value); setPage(1)}} />
        <FilterPopover label="Changed by" avatar value={users} onChange={value => {setUsers(value); setPage(1)}}
          options={(history.data?.people ?? []).map(person => ({value: person.user_name, count: person.count}))} />
        <ToolbarSpacer />
        <span className="type-caption text-muted-foreground">
          {total} {total === 1 ? "change" : "changes"}
        </span>
      </Toolbar>
      <TableCard>
        {history.isPending ? (
          <SkeletonRows rows={5} label="Loading access history" />
        ) : forbidden ? (
          <LakeEmpty
            icon={AlertCircle}
            title="Your role cannot read the history"
            description="Access changes come from Audit. Switch to a role that may read Audit, such as SECURITYADMIN."
          />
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
                : "Grants, roles, row filters and masks changed in this period appear here, whether made on this page or in SQL."
            }
          />
        ) : (
          <>
            <Table className="min-w-[720px] table-fixed">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-[130px] ps-2.5">When</TableHead>
                  <TableHead className="w-[150px]">Changed by</TableHead>
                  <TableHead>Rule</TableHead>
                  <TableHead className="w-[110px]">Change</TableHead>
                  <TableHead className="w-[360px]">What changed</TableHead>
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
                          {item.object_label || item.object_name || "—"}
                        </span>
                      </TableCell>
                      <TableCell>
                        <StatusBadge tone={KIND_TONE[change.kind]}>
                          {change.kind}
                        </StatusBadge>
                      </TableCell>
                      <TableCell className="truncate">{item.change_summary || change.text}</TableCell>
                      <TableCell className="pe-2.5">
                        <button className="type-body text-lake hover:underline" onClick={() => setOpenEvent(item)}>View</button>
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
              pageSizes={[6, 25, 50]}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value);
                setPage(1);
              }}
            />
          </>
        )}
      </TableCard>
      <AuditEventSheet event={openEvent} onClose={() => setOpenEvent(null)} />
    </>
  );
}
