import { RuleDialog } from "./rule-dialog";
import {
  phoneTapIconClass,
  useOwnPhoneHeader,
} from "@/components/layout/phone-header";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  PhoneCallout,
  PhoneKpiGrid,
  PhoneMonitorHeader,
  PhoneRow,
  PhoneSectionLabel,
  checkedAgo,
} from "../components/phone-monitor";
import { useAuthStore } from "@/stores/auth-store";
import { deletedRules, restoreRule, type RuleRevision } from "./api";
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertCircle, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { RefreshBanner } from "@/components/ui/loading-overlay";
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
  Callout,
  type CalloutTone,
  LakeCard,
  LakeEmpty,
  LakePage,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
  TableCard,
} from "../components/lake-kit";
import {
  OVERALL_LABEL,
  OVERALL_TONE,
  fetchAlerts,
  fetchReadiness,
  firingAlerts,
  sortAlerts,
  type Alert,
  type AlertsResponse,
  type FindingStatus,
} from "./api";

const FINDING_CALLOUT: Record<FindingStatus, CalloutTone> = {
  PASS: "success",
  NEEDS_CHANGE: "warning",
  BLOCKED: "danger",
  REVIEW: "info",
};

const FINDING_LABEL: Record<FindingStatus, string> = {
  PASS: "Pass",
  NEEDS_CHANGE: "Needs change",
  BLOCKED: "Blocked",
  REVIEW: "Review",
};

function alertState(alert: Alert): {
  tone: "danger" | "warning" | "success" | "neutral" | "info";
  label: string;
} {
  if (alert.status === "unknown") return { tone: "neutral", label: "No data" };
  if (alert.status === "ok") return { tone: "success", label: "OK" };
  if (alert.severity === "critical")
    return { tone: "danger", label: "Critical" };
  if (alert.severity === "warning")
    return { tone: "warning", label: "Warning" };
  return { tone: "info", label: "Info" };
}

function formatNow(value: Alert["value"]) {
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

function AlertTable({
  alerts,
  edit,
}: {
  alerts: Alert[];
  edit?: (rule: RuleRevision) => void;
}) {
  return (
    <TableCard>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="ps-2.5">Rule</TableHead>
            <TableHead className="hidden w-[240px] md:table-cell">
              Signal
            </TableHead>
            <TableHead className="hidden w-[120px] sm:table-cell">
              Threshold
            </TableHead>
            <TableHead className="w-[100px] text-right">Now</TableHead>
            <TableHead className="w-[120px] pe-2.5">State</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {alerts.map((alert) => {
            const state = alertState(alert);
            return (
              <TableRow key={alert.id}>
                <TableCell className="ps-2.5">
                  {alert.rule && edit ? (
                    <button
                      className="type-body-medium text-left hover:underline"
                      onClick={() => edit(alert.rule!)}
                    >
                      {alert.title}
                    </button>
                  ) : (
                    <span
                      className="block truncate type-body-medium"
                      title={alert.description}
                    >
                      {alert.title}
                    </span>
                  )}
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  <span className="block truncate type-mono text-ink-secondary">
                    {alert.detail}
                  </span>
                </TableCell>
                <TableCell className="hidden truncate sm:table-cell">
                  {alert.threshold}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatNow(alert.value)}
                </TableCell>
                <TableCell className="pe-2.5">
                  <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableCard>
  );
}

function lowerFirst(value: string) {
  return value ? value[0].toLowerCase() + value.slice(1) : value;
}

/** P10: the Health section of the compact Monitor tab. */
function PhoneHealth({
  alerts,
  summary,
  loading,
  failed,
  checkedAt,
  role,
  refreshing,
  refresh,
  edit,
}: {
  alerts: Alert[];
  summary: AlertsResponse["summary"] | undefined;
  loading: boolean;
  failed: boolean;
  checkedAt: string | undefined;
  role: string;
  refreshing: boolean;
  refresh: () => void;
  edit?: (rule: RuleRevision) => void;
}) {
  const critical = summary?.counts.critical ?? 0;
  const warnings = summary?.counts.warning ?? 0;
  const unknown = alerts.filter((alert) => alert.status === "unknown");
  const firing = summary?.firing ?? 0;
  // P10 lists rules without data right after the firing ones.
  const rows = [
    ...alerts.filter((alert) => alert.status !== "ok"),
    ...alerts.filter((alert) => alert.status === "ok"),
  ];
  return (
    <div className="flex flex-col gap-3">
      <PhoneMonitorHeader
        active="Health"
        subtitle={[role, checkedAgo(checkedAt)].filter(Boolean).join(" · ")}
        actions={
          <button
            type="button"
            aria-label="Refresh"
            onClick={refresh}
            disabled={refreshing}
            className={phoneTapIconClass}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn(refreshing && "animate-spin")}
            />
          </button>
        }
      />
      {loading ? (
        <SkeletonRows rows={4} label="Loading alert rules" />
      ) : failed ? (
        <PhoneCallout tone="danger">
          Could not load alert rules. The cluster may still be serving queries.
        </PhoneCallout>
      ) : (
        <>
          {summary && firing > 0 ? (
            <PhoneCallout
              tone={summary.overall === "critical" ? "danger" : "warning"}
            >
              {OVERALL_LABEL[summary.overall]}: {firing}{" "}
              {firing === 1 ? "rule is" : "rules are"} over their threshold.
            </PhoneCallout>
          ) : null}
          <PhoneKpiGrid
            label="Alert totals"
            items={[
              {
                label: "Critical",
                value: critical,
                ...(critical > 0
                  ? { delta: `${critical} open`, deltaTone: "danger" as const }
                  : { note: "none open" }),
              },
              {
                label: "Warnings",
                value: warnings,
                ...(warnings > 0
                  ? { delta: "needs a look", deltaTone: "warning" as const }
                  : { note: "none open" }),
              },
              {
                label: "No data",
                value: summary?.unknown ?? unknown.length,
                note:
                  unknown.length === 1
                    ? lowerFirst(unknown[0].title)
                    : unknown.length
                      ? `${unknown.length} rules`
                      : "every rule reports",
              },
              {
                label: "Rules",
                value: alerts.length,
                note: firing ? `${firing} firing` : "none firing",
              },
            ]}
          />
          <PhoneSectionLabel label="Alert rules" count={alerts.length} />
          <ul aria-label="Alert rules" className="flex flex-col">
            {rows.map((alert) => {
              const state = alertState(alert);
              return (
                <PhoneRow
                  key={alert.id}
                  title={alert.title}
                  sub={[
                    alert.detail || alert.description,
                    lowerFirst(alert.threshold),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  value={formatNow(alert.value)}
                  end={
                    <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                  }
                  onOpen={
                    alert.rule && edit ? () => edit(alert.rule!) : undefined
                  }
                />
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

export function MonitoringHealth() {
  useOwnPhoneHeader();
  // One layout at a time, so content is never in the page twice.
  const compact = useIsMobile();
  const identity = useAuthStore((state) => state.auth.user);
  const scope = [
    identity?.username,
    identity?.activeRole,
    identity?.securityContextVersion,
  ];
  const manager = ["OPS_ADMIN", "ACCOUNTADMIN", "SECURITYADMIN"].includes(
    identity?.activeRole ?? "",
  );
  const [editing, setEditing] = useState<RuleRevision | "new" | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const removed = useQuery({
    queryKey: ["deleted-alert-rules", ...scope],
    queryFn: deletedRules,
    enabled: manager && showDeleted,
  });
  const restore = useMutation({
    mutationFn: restoreRule,
    onSuccess: () => {
      void removed.refetch();
      void alertsQuery.refetch();
    },
  });
  const alertsQuery = useQuery({
    queryKey: ["monitoring-alerts", ...scope],
    queryFn: fetchAlerts,
    refetchInterval: 30_000,
  });
  const readinessQuery = useQuery({
    queryKey: ["monitoring-readiness", ...scope],
    queryFn: fetchReadiness,
  });

  const alerts = useMemo(
    () => sortAlerts(alertsQuery.data?.alerts ?? []),
    [alertsQuery.data],
  );
  const findings = readinessQuery.data?.findings ?? [];
  const checked = checkedAgo(readinessQuery.data?.metadata.generated_at);

  const summary = alertsQuery.data?.summary;
  const firing = useMemo(() => firingAlerts(alerts), [alerts]);
  // Each section shows its own first load; the banner is only for a refresh
  // over data already on screen.
  const isFirstLoad = alertsQuery.isLoading || readinessQuery.isLoading;
  const isFetching = alertsQuery.isFetching || readinessQuery.isFetching;

  const refetchAll = () => {
    void alertsQuery.refetch();
    void readinessQuery.refetch();
  };

  return (
    <LakePage
      title="Production Health"
      description="Alert rules and the production readiness audit."
      badge={
        summary ? (
          <StatusBadge
            tone={OVERALL_TONE[summary.overall]}
            aria-label="Overall health"
          >
            {OVERALL_LABEL[summary.overall]}
          </StatusBadge>
        ) : null
      }
      actions={
        <Button variant="outline" onClick={refetchAll} disabled={isFetching}>
          <RefreshCw className={cn(isFetching && "animate-spin")} />
          Refresh
        </Button>
      }
      headerClassName="max-sm:hidden"
      bodyClassName="relative max-sm:gap-3 max-sm:pt-3!"
    >
      {isFetching && !isFirstLoad ? <RefreshBanner label="Refreshing" /> : null}

      {compact ? (
        <PhoneHealth
          alerts={alerts}
          summary={summary}
          loading={alertsQuery.isLoading}
          failed={alertsQuery.isError}
          checkedAt={readinessQuery.data?.metadata.generated_at}
          role={identity?.activeRole ?? ""}
          refreshing={isFetching}
          refresh={refetchAll}
          edit={manager ? setEditing : undefined}
        />
      ) : (
        <>
          {alertsQuery.isLoading ? (
            <TableCard>
              <SkeletonRows rows={4} label="Loading alert rules" />
            </TableCard>
          ) : alertsQuery.isError ? (
            <TableCard>
              <LakeEmpty
                icon={AlertCircle}
                title="Could not load alert rules"
                description="The engine did not answer the alert probes. The cluster may still be serving queries."
                action={
                  <Button
                    variant="outline"
                    onClick={() => void alertsQuery.refetch()}
                  >
                    Retry
                  </Button>
                }
              />
            </TableCard>
          ) : (
            <>
              <StatsStrip
                items={[
                  {
                    label: "Critical",
                    value: summary?.counts.critical ?? 0,
                    tone:
                      (summary?.counts.critical ?? 0) > 0
                        ? "danger"
                        : undefined,
                  },
                  {
                    label: "Warnings",
                    value: summary?.counts.warning ?? 0,
                    tone:
                      (summary?.counts.warning ?? 0) > 0
                        ? "warning"
                        : undefined,
                  },
                  { label: "No data", value: summary?.unknown ?? 0 },
                  { label: "Rules", value: alerts.length },
                ]}
              />
              <section aria-label="Alert rules" className="flex flex-col gap-3">
                <SectionHeading
                  title="Alert rules"
                  count={alerts.length}
                  right={
                    <>
                      <span className="sr-only">{firing.length} firing</span>
                      {manager && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setShowDeleted(!showDeleted)}
                          >
                            Deleted rules
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setEditing("new")}
                          >
                            Create rule
                          </Button>
                        </>
                      )}
                    </>
                  }
                />
                {alerts.length > 0 ? (
                  <AlertTable
                    alerts={alerts}
                    edit={manager ? setEditing : undefined}
                  />
                ) : (
                  <TableCard>
                    <LakeEmpty
                      title="No alert rules"
                      description="The engine reported no alert rules."
                    />
                  </TableCard>
                )}
              </section>
            </>
          )}
        </>
      )}

      <section
        aria-label="Production readiness audit"
        className="flex flex-col gap-3"
      >
        <SectionHeading
          title="Readiness audit"
          description={
            checked ? `Read only. C${checked.slice(1)}.` : "Read only."
          }
        />
        {readinessQuery.isLoading ? (
          <SkeletonRows rows={3} height={40} label="Loading readiness audit" />
        ) : readinessQuery.isError ? (
          <Callout
            tone="danger"
            title="Could not load the readiness audit"
            action={
              <Button
                variant="outline"
                onClick={() => void readinessQuery.refetch()}
              >
                Retry
              </Button>
            }
          >
            The engine did not answer the readiness probes. The cluster may
            still be serving queries.
          </Callout>
        ) : findings.length === 0 ? (
          <p className="type-caption text-muted-foreground">
            The audit returned no findings.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {findings
              .filter((finding) => finding.status !== "REVIEW")
              .map((finding, index) => (
                <Callout
                  key={`${finding.category}-${finding.name}-${index}`}
                  tone={FINDING_CALLOUT[finding.status]}
                  role="group"
                >
                  <span className="sr-only">
                    {FINDING_LABEL[finding.status]}: {finding.name}.{" "}
                  </span>
                  {finding.detail || finding.name}
                </Callout>
              ))}
            {/* Review gates are one card of plain rows, not a wall of tinted
                callouts: they are to-dos outside LakeSpace, not alarms. */}
            {findings.some((finding) => finding.status === "REVIEW") && (
              <LakeCard
                title="Check these separately"
                description="LakeSpace cannot prove these from inside the engine."
                className="gap-2"
              >
                <ul className="flex flex-col">
                  {findings
                    .filter((finding) => finding.status === "REVIEW")
                    .map((finding, index) => (
                      <li
                        key={`${finding.category}-${finding.name}-${index}`}
                        className="flex min-h-[34px] items-center gap-2 border-t border-divider py-2 type-body text-ink-secondary"
                      >
                        <span className="sr-only">
                          {FINDING_LABEL[finding.status]}: {finding.name}.{" "}
                        </span>
                        {finding.detail || finding.name}
                      </li>
                    ))}
                </ul>
              </LakeCard>
            )}
          </div>
        )}
      </section>
      {manager && editing && (
        <RuleDialog
          rule={editing === "new" ? undefined : editing}
          close={() => setEditing(null)}
          saved={() => {
            void alertsQuery.refetch();
            if (showDeleted) void removed.refetch();
          }}
        />
      )}
      {manager && showDeleted && (
        <section aria-label="Deleted rules">
          <SectionHeading title="Deleted rules" />
          {removed.data?.length === 0 && <p>No deleted rules.</p>}
          {removed.data?.map((rule) => (
            <div
              className="flex items-center justify-between"
              key={rule.rule_id}
            >
              {rule.previous_definition?.name}
              <Button
                size="sm"
                variant="outline"
                disabled={restore.isPending}
                onClick={() => restore.mutate(rule)}
              >
                Restore rule
              </Button>
            </div>
          ))}
          {(restore.error || removed.error) && (
            <p role="alert">{(restore.error || removed.error)?.message}</p>
          )}
        </section>
      )}
    </LakePage>
  );
}
