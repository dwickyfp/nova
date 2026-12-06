import { api } from "@/lib/api-client";

export type AlertStatus = "firing" | "ok" | "unknown";
export type AlertSeverity = "critical" | "warning" | "info";

export type Alert = {
  rule?: RuleRevision | null;
  id: string;
  title: string;
  category: string;
  severity: AlertSeverity;
  status: AlertStatus;
  value: number | string | null;
  threshold: string;
  description: string;
  detail: string;
};

export type AlertSummary = {
  overall: "critical" | "warning" | "degraded" | "healthy" | "unavailable";
  firing: number;
  unknown: number;
  counts: Record<string, number>;
};

export type AlertsResponse = {
  summary: AlertSummary;
  alerts: Alert[];
};

export type FindingStatus = "PASS" | "NEEDS_CHANGE" | "BLOCKED" | "REVIEW";

export type Finding = {
  category: string;
  name: string;
  status: FindingStatus;
  detail: string;
  node?: string;
};

export type ReadinessResponse = {
  metadata: {
    cluster_id: string | null;
    version: string | null;
    generated_at: string;
    engine_reachable: boolean;
  };
  findings: Finding[];
  counts: Record<string, number>;
  result: string;
};

export function fetchAlerts() {
  return api.get<AlertsResponse>("/monitoring/alerts");
}

export function fetchReadiness() {
  return api.get<ReadinessResponse>("/monitoring/readiness");
}

/** Severity rank for sorting: critical first, then warning, then info. */
export const SEVERITY_RANK: Record<AlertSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

/**
 * Sort alerts so the ones an operator must look at first are first: firing
 * before ok, critical before warning, then by category for stability. Unknown
 * (unproven) sits between firing and ok — it is not a pass.
 */
export function sortAlerts(alerts: Alert[]): Alert[] {
  // Frame 54: firing rules lead, most severe first; the rest keep the order
  // the API returns them in.
  const firing = alerts
    .map((alert, index) => ({ alert, index }))
    .filter(({ alert }) => alert.status === "firing")
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.alert.severity] - SEVERITY_RANK[b.alert.severity] ||
        a.index - b.index,
    )
    .map(({ alert }) => alert);
  return [...firing, ...alerts.filter((alert) => alert.status !== "firing")];
}

/** Only firing alerts; used by the summary strip. */
export function firingAlerts(alerts: Alert[]): Alert[] {
  return alerts.filter((alert) => alert.status === "firing");
}

export const OVERALL_TONE: Record<
  AlertSummary["overall"],
  "success" | "warning" | "danger" | "neutral"
> = {
  healthy: "success",
  warning: "warning",
  critical: "danger",
  degraded: "warning",
  unavailable: "neutral",
};

export const OVERALL_LABEL: Record<AlertSummary["overall"], string> = {
  healthy: "Healthy",
  warning: "Warning",
  critical: "Critical",
  degraded: "Degraded",
  unavailable: "Unavailable",
};

export const FINDING_TONE: Record<
  FindingStatus,
  "success" | "warning" | "danger" | "neutral"
> = {
  PASS: "success",
  NEEDS_CHANGE: "warning",
  BLOCKED: "danger",
  REVIEW: "neutral",
};

export type RuleDefinition = {
  name: string;
  signal:
    | "be.disk_used_pct"
    | "query.latency_p95_ms"
    | "query.error_ratio"
    | "job.compaction_failures";
  direction: "above" | "below";
  duration_minutes?: number;
  threshold: number;
  severity: "warning" | "critical";
};
export type RuleRevision = {
  rule_id: string;
  revision: number;
  definition: RuleDefinition | null;
  previous_definition: RuleDefinition | null;
};
export function saveRule(
  id: string,
  revision: number,
  definition: RuleDefinition,
) {
  return api.put<RuleRevision>(`/monitoring/alerts/rules/${id}`, {
    revision,
    definition,
  });
}
export function deleteRule(rule: RuleRevision) {
  return api.delete<RuleRevision>(
    `/monitoring/alerts/rules/${rule.rule_id}?revision=${rule.revision}`,
  );
}
export function restoreRule(rule: RuleRevision) {
  return api.post<RuleRevision>(
    `/monitoring/alerts/rules/${rule.rule_id}/restore?revision=${rule.revision}`,
  );
}
export function deletedRules() {
  return api.get<RuleRevision[]>("/monitoring/alerts/rules?deleted=true");
}

export function previewRule(definition: RuleDefinition) {
  return api.post<{
    samples: number;
    warnings: number;
    longest_minutes: number;
    value: number | null;
  }>("/monitoring/alerts/rules/preview", definition);
}
