import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Layers,
  RefreshCw,
  Settings2,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  StateBadge,
  StatusBadge,
  type StatusTone,
} from "@/components/ui/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { MonitoringHeader } from "../components/monitoring-header";
import {
  Callout,
  IconTile,
  InlineStat,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
  TableCard,
} from "../components/lake-kit";
import {
  DialogTitleRow,
  PropertyList,
  SqlBox,
} from "../components/lake-overlays";
import {
  autopilot,
  type Collection,
  type Mode,
  type Overview,
  type Policy,
  type RecordItem,
} from "./api";

const views = [
  ["overview", "Overview"],
  ["families", "Families"],
  ["incidents", "Regressions"],
  ["opportunities", "Opportunities"],
  ["experiments", "Experiments"],
  ["jobs", "Activity"],
] as const;
const human = (value?: string | null) =>
  value ? value.split("_").join(" ").toLowerCase() : "Unavailable";
const ms = (value?: number | null) =>
  value == null
    ? "Unavailable"
    : `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ms`;
const pct = (value?: number | null) =>
  value == null ? "Unavailable" : `${(value * 100).toFixed(1)}%`;
/**
 * Autopilot states the shared tone map does not know. Evidence that is
 * `unavailable` is a gap to fill, not a failure, so it stays amber here.
 */
const AUTOPILOT_TONES: Record<string, StatusTone> = {
  APPROVED: "success",
  BLOCKED: "warning",
  INCONCLUSIVE: "warning",
  READY_APPROVAL: "warning",
  expired: "warning",
  unavailable: "warning",
  REGRESSED: "danger",
  unauthorized: "danger",
};
function Status({ value }: { value?: string }) {
  if (!value) return <StatusBadge tone="neutral">Unavailable</StatusBadge>;
  return <StateBadge status={value} tone={AUTOPILOT_TONES[value]} />;
}
function useScope() {
  const user = useAuthStore((state) => state.auth.user);
  return {
    key: [
      "monitoring",
      "autopilot",
      user?.username,
      user?.activeRole,
      user?.securityContextVersion,
    ],
    admin: user?.activeRole === "ACCOUNTADMIN",
  };
}

/** A titled card (RULES 5: r12, 1 px border); the body sets its own layout. */
function Panel({
  title,
  className,
  children,
}: {
  title: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5">
      <h3 className="type-title-section text-foreground">{title}</h3>
      <div className={cn("flex min-w-0 flex-col type-body text-foreground", className)}>
        {children}
      </div>
    </section>
  );
}

export function QueryAutopilot({ embedded = false }: { embedded?: boolean } = {}) {
  const scope = useScope();
  const [view, setView] = useState("overview");
  const [settings, setSettings] = useState(false);
  const overview = useQuery({
    queryKey: [...scope.key, "overview"],
    queryFn: ({ signal }) => autopilot.overview(signal),
    refetchInterval: 30000,
    retry: false,
  });
  const actions = (
    <>
      <Button
        variant="outline"
        size="icon"
        aria-label="Refresh Autopilot"
        onClick={() => void overview.refetch()}
        disabled={overview.isFetching}
      >
        <RefreshCw />
      </Button>
      {scope.admin && (
        <Button variant="outline" onClick={() => setSettings(true)}>
          <Settings2 />
          Policies
        </Button>
      )}
    </>
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {embedded ? null : (
        <MonitoringHeader
          title="Query Autopilot"
          description="Observe workload changes, test improvements and review governed actions."
          actions={actions}
        />
      )}
      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading workload observations" />
      ) : overview.isError ? (
        <EmptyState
          variant="error"
          icon={AlertTriangle}
          title="Autopilot is unavailable"
          description={overview.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void overview.refetch()}>
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <Callout tone="info">
            Autopilot studies the queries that run through LakeSpace and suggests
            changes. Nothing is applied until someone with the right role reviews
            and applies it.
          </Callout>
          <Tabs value={view} onValueChange={setView} className="gap-4">
            <SectionHeading
              title="Workload"
              description={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <Status value={overview.data.policy.mode} />
                  <span>Policy version {overview.data.policy.version}</span>
                  <span>
                    {overview.data.collection.enabled
                      ? "Collection on"
                      : "Collection paused"}
                  </span>
                </span>
              }
              right={embedded ? actions : undefined}
            />
            <div className="min-w-0 overflow-x-auto no-scrollbar">
              <TabsList
                indicatorVariant="pill"
                aria-label="Autopilot views"
                className="w-max"
              >
                {views.map(([id, label]) => {
                  const count =
                    id === "overview" ? undefined : overview.data.counts[id];
                  return (
                    <TabsTrigger key={id} value={id} aria-label={label}>
                      {label}
                      {count !== undefined ? (
                        <span className="type-caption font-normal text-muted-foreground tabular-nums">
                          {count.toLocaleString()}
                        </span>
                      ) : null}
                    </TabsTrigger>
                  );
                })}
              </TabsList>
            </div>
            <TabsContent value="overview" className="mt-0">
              <OverviewPanel data={overview.data} onView={setView} />
            </TabsContent>
            {views
              .filter(([id]) => id !== "overview")
              .map(([id, label]) => (
                <TabsContent key={id} value={id} className="mt-0">
                  <RecordList collection={id as Collection} label={label} />
                </TabsContent>
              ))}
          </Tabs>
          <Dialog open={settings} onOpenChange={setSettings}>
            <DialogContent className="max-h-full overflow-y-auto">
              <DialogTitleRow
                tile={<IconTile icon={Settings2} tone="slate" />}
                title="Autopilot policies"
                description="Changes invalidate approvals bound to the previous policy."
              />
              <PolicyForm
                policy={overview.data.policy}
                onSaved={() => {
                  setSettings(false);
                  void overview.refetch();
                }}
              />
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}
function OverviewPanel({
  data,
  onView,
}: {
  data: Overview;
  onView: (view: string) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <StatsStrip
        items={[
          ["families", "Observed families"],
          ["incidents", "Detected regressions"],
          ["opportunities", "Proposed improvements"],
          ["experiments", "Experiments"],
        ].map(([key, label]) => ({
          label,
          value: data.counts[key]?.toLocaleString() ?? "—",
        }))}
      />
      <Panel title="Workload evidence" className="gap-3">
        <p className="text-ink-secondary">
          Latency includes the LakeSpace query lifecycle. Engine time is available
          only when a query profile supplies it. Regressions compare 30-minute
          windows with up to 14 days of history. At least 100 historical
          executions across three complete windows and 20 recent executions are
          required.
        </p>
        <PropertyList
          keyWidth={180}
          items={[
            {
              label: "Queued on this backend",
              value: `${data.collection.queued.toLocaleString()} / ${data.collection.capacity.toLocaleString()}`,
            },
            {
              label: "Persisted on this backend",
              value: data.collection.persisted.toLocaleString(),
            },
            {
              label: "Dropped observations",
              value: data.collection.dropped.toLocaleString(),
            },
          ]}
        />
        <div>
          <Button variant="outline" onClick={() => onView("families")}>
            Inspect families
            <ArrowRight />
          </Button>
        </div>
      </Panel>
      <p className="type-caption text-muted-foreground">
        Replay requires an enrolled snapshot and explicit sample retention.
        Samples expire after {data.policy.payload_hours} hours. Approvals and
        outcomes remain in Activity.
      </p>
    </div>
  );
}
/** Opportunity card (frame 51c advice card): tile, name, scope, state, stats, Review. */
function OpportunityCard({
  row,
  onOpen,
}: {
  row: RecordItem;
  onOpen: () => void;
}) {
  const tone = AUTOPILOT_TONES[row.state ?? ""];
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
      <div className="flex items-center gap-2.5">
        <IconTile
          icon={Layers}
          tone={tone === "warning" ? "amber" : tone === "danger" ? "rose" : tone === "success" ? "green" : "lake"}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <button
            type="button"
            onClick={onOpen}
            className="w-fit max-w-full truncate rounded-xs text-start type-body-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {human(row.kind ?? row.detector ?? row.state)}
            <span className="sr-only"> {row.id}</span>
          </button>
          <span className="truncate type-caption text-muted-foreground">
            {[
              row.targets?.length ? row.targets.join(", ") : null,
              row.scope
                ? `${row.scope.principal} as ${row.scope.active_role ?? "an unknown role"}`
                : row.id.slice(0, 16),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        <Status value={row.state} />
      </div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
        <InlineStat className="w-40" label="Historical P95" value={row.baseline ? ms(row.baseline.historical_p95) : "—"} />
        <InlineStat className="w-40" label="Current P95" value={row.baseline ? ms(row.baseline.current_p95) : "—"} />
        <InlineStat
          className="w-40"
          label="Expected gain (estimate)"
          value={row.priority ? pct(row.priority.estimated_gain) : "—"}
        />
        <div className="flex-1" />
        <Button variant="outline" size="sm" onClick={onOpen}>
          Review change
        </Button>
      </div>
    </div>
  );
}
function RecordList({
  collection,
  label,
}: {
  collection: Collection;
  label: string;
}) {
  const scope = useScope();
  const [cursors, setCursors] = useState([""]);
  const [selected, setSelected] = useState<string | null>(null);
  const cursor = cursors[cursors.length - 1] ?? "";
  const query = useQuery({
    queryKey: [...scope.key, collection, cursor],
    queryFn: ({ signal }) => autopilot.list(collection, cursor, signal),
    refetchInterval: 30000,
    retry: false,
  });
  if (selected)
    return (
      <RecordDetail
        key={`${collection}:${selected}`}
        collection={collection}
        id={selected}
        onClose={() => setSelected(null)}
      />
    );
  if (query.isPending)
    return <SkeletonRows rows={4} label={`Loading ${label.toLowerCase()}`} />;
  if (query.isError)
    return (
      <EmptyState
        variant="error"
        icon={AlertTriangle}
        title={`Unable to load ${label.toLowerCase()}`}
        description={query.error.message}
        action={
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            Retry
          </Button>
        }
      />
    );
  if (!query.data.items.length)
    return (
      <EmptyState
        icon={Activity}
        title={`No ${label.toLowerCase()} yet`}
        description={
          collection === "families"
            ? "Run queries through LakeSpace to collect workload evidence."
            : "Records appear when sufficient evidence is collected and scheduled work runs."
        }
      />
    );
  const pager = (
    <div className="flex h-9 items-center justify-end gap-2 border-t border-border ps-3 pe-2.5">
      <span className="me-auto type-caption text-muted-foreground tabular-nums">
        Page {cursors.length}
      </span>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="Previous"
        disabled={cursors.length === 1}
        onClick={() => setCursors((v) => v.slice(0, -1))}
      >
        <ChevronLeft />
      </Button>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="Next"
        disabled={!query.data.next_cursor}
        onClick={() => setCursors((v) => [...v, query.data.next_cursor!])}
      >
        <ChevronRight />
      </Button>
    </div>
  );
  if (collection === "opportunities")
    return (
      <div className="flex flex-col gap-2.5">
        {query.data.items.map((row) => (
          <OpportunityCard key={row.id} row={row} onOpen={() => setSelected(row.id)} />
        ))}
        {cursors.length > 1 || query.data.next_cursor ? (
          <TableCard>{pager}</TableCard>
        ) : null}
      </div>
    );
  return (
    <TableCard>
      <div className="overflow-x-auto">
        <Table className="min-w-[640px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="ps-2.5">Workload or operation</TableHead>
              <TableHead className="w-[130px]">Status</TableHead>
              <TableHead className="w-[120px] text-right">Historical P95</TableHead>
              <TableHead className="w-[120px] text-right">Current P95</TableHead>
              <TableHead className="w-[90px] pe-2.5 text-right">Priority</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.data.items.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="max-w-0 ps-2.5">
                  <button
                    type="button"
                    className="block max-w-full truncate rounded-xs text-start type-mono text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setSelected(row.id)}
                  >
                    {row.canonical ??
                      human(row.kind ?? row.detector ?? row.state)}
                    <span className="sr-only"> {row.id}</span>
                  </button>
                  <div className="truncate type-caption text-muted-foreground">
                    {row.scope
                      ? `${row.scope.principal} · ${row.scope.active_role ?? "Active role unavailable"} · ${row.scope.database}`
                      : row.id.slice(0, 16)}
                  </div>
                </TableCell>
                <TableCell>
                  <Status
                    value={
                      row.state ??
                      (row.classified === false ? "unclassified" : "observing")
                    }
                  />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {ms(row.baseline?.historical_p95)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {ms(row.baseline?.current_p95)}
                </TableCell>
                <TableCell className="pe-2.5 text-right tabular-nums">
                  {row.priority?.score ?? "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {pager}
    </TableCard>
  );
}
function RecordDetail({
  collection,
  id,
  onClose,
}: {
  collection: Collection;
  id: string;
  onClose: () => void;
}) {
  const scope = useScope();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...scope.key, collection, id],
    queryFn: ({ signal }) => autopilot.detail(collection, id, signal),
    refetchInterval: 15000,
    retry: false,
  });
  const [operationKey, setOperationKey] = useState(() => crypto.randomUUID());
  const mutation = useMutation({
    mutationFn: (operation: string) =>
      autopilot.mutate(id, operation, query.data?.version ?? 0, operationKey),
    onSuccess: () => {
      setOperationKey(crypto.randomUUID());
      toast.success("Operation recorded");
      void client.invalidateQueries({ queryKey: scope.key });
    },
  });
  const row = query.data;
  const approvalExpired =
    row?.state === "APPROVED" &&
    (!row.approval_expires_at ||
      Date.parse(row.approval_expires_at) <= Date.now());
  return (
    <section className="flex flex-col gap-4" aria-label="Autopilot record detail">
      <div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          <ArrowLeft />
          Back to list
        </Button>
      </div>
      {query.isPending ? (
        <SkeletonRows rows={3} label="Loading record" />
      ) : query.isError ? (
        <EmptyState
          variant="error"
          title="Unable to load record"
          description={query.error.message}
          action={<Button onClick={() => void query.refetch()}>Retry</Button>}
        />
      ) : (
        row && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="type-title-section text-foreground">
                {human(row.kind ?? row.detector ?? collection)}
              </h2>
              <Status value={row.state ?? row.availability ?? "observing"} />
            </div>
            {row.canonical && (
              <SqlBox sql={row.canonical} />
            )}
            {row.reason && (
              <Callout tone="warning" role="status">
                {human(row.reason)}
              </Callout>
            )}
            {row.baseline && (
              <Panel title={"Latency baseline"} className="gap-1.5">
                  <p>
                    {row.baseline.historical_count} historical executions ·{" "}
                    {row.baseline.current_count} current executions
                  </p>
                  <p>
                    Historical P95: {ms(row.baseline.historical_p95)} · Current
                    P95: {ms(row.baseline.current_p95)}
                  </p>
                  <p>
                    Historical variation envelope:{" "}
                    {ms(row.baseline.upper_envelope)}
                  </p>
                  <p>
                    {row.baseline.eligible
                      ? "Sample requirements met"
                      : human(row.baseline.reason)}
                    {row.baseline.seasonal ? " · Weekday and hour matched" : ""}
                  </p>
                </Panel>
            )}
            {row.diagnosis?.map((diagnosis, i) => (
              <Panel key={i} title={human(diagnosis.category)} className="gap-1.5">
                  <p>{diagnosis.explanation}</p>
                  <p>Deterministic confidence: {pct(diagnosis.confidence)}</p>
                  {diagnosis.counterevidence.length > 0 && (
                    <p>
                      Counterevidence: {diagnosis.counterevidence.join(", ")}
                    </p>
                  )}
                </Panel>
            ))}
            {!!row.next_steps?.length && (
              <Panel title={"Next steps"}>
                  <ul className="list-disc space-y-1.5 ps-5">
                    {row.next_steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ul>
                </Panel>
            )}
            {row.priority && (
              <Panel title={"Priority contributions"}>
                  <dl className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                    {Object.entries(row.priority.contributions).map(
                      ([key, value]) => (
                        <div className="flex justify-between gap-4" key={key}>
                          <dt>{human(key)}</dt>
                          <dd className="tabular-nums">{value.toFixed(1)}</dd>
                        </div>
                      ),
                    )}
                  </dl>
                  <p className="mt-3 type-caption text-muted-foreground">
                    Expected gain is an estimate:{" "}
                    {pct(row.priority.estimated_gain)}. Source:{" "}
                    {human(row.priority.estimate_source)} (
                    {row.priority.historical_outcomes} recorded outcomes).
                  </p>
                </Panel>
            )}
            {row.targets && (
              <Panel title={"Proposed change"} className="gap-1.5">
                  <p>
                    {human(row.kind)} on {row.targets.join(", ")}
                  </p>
                  <p>
                    Candidate version {row.version} · Policy version{" "}
                    {row.policy_version}
                  </p>
                  {row.parameters &&
                    Object.entries(row.parameters).map(([key, value]) => (
                      <p key={key}>
                        {human(key)}: {String(value)}
                      </p>
                    ))}
                  {row.approved_by && (
                    <p>
                      Approved by {row.approved_by}; valid until{" "}
                      {row.approval_expires_at
                        ? new Date(row.approval_expires_at).toLocaleString()
                        : "unavailable"}
                      .
                    </p>
                  )}
                  {approvalExpired && (
                    <p role="status">
                      Approval expired. Run a new experiment before requesting
                      approval.
                    </p>
                  )}
                  {scope.admin && collection === "opportunities" && (
                    <div className="flex flex-wrap gap-2 pt-2">
                      {(["PROPOSED", "BLOCKED", "INCONCLUSIVE"].includes(
                        row.state ?? "",
                      ) ||
                        approvalExpired) && (
                        <Button
                          disabled={mutation.isPending}
                          onClick={() => mutation.mutate("experiment")}
                        >
                          Run sandbox experiment
                        </Button>
                      )}
                      {row.state === "READY_APPROVAL" && (
                        <Button
                          disabled={mutation.isPending}
                          onClick={() => mutation.mutate("approve")}
                        >
                          Approve this version
                        </Button>
                      )}
                      {["READY_AUTO", "APPROVED"].includes(row.state ?? "") && (
                        <Button
                          disabled={mutation.isPending || approvalExpired}
                          onClick={() => mutation.mutate("apply")}
                        >
                          Apply validated change
                        </Button>
                      )}
                      {[
                        "PROPOSED",
                        "READY_APPROVAL",
                        "APPROVED",
                        "READY_AUTO",
                        "BLOCKED",
                        "INCONCLUSIVE",
                      ].includes(row.state ?? "") && (
                        <Button
                          variant="outline"
                          disabled={mutation.isPending}
                          onClick={() => mutation.mutate("reject")}
                        >
                          Reject
                        </Button>
                      )}
                    </div>
                  )}
                  {mutation.isError && (
                    <p role="alert" className="text-status-danger">
                      {mutation.error.message}
                    </p>
                  )}
                </Panel>
            )}
            {row.result && (
              <Panel title={"Measured experiment"} className="gap-1.5">
                  <p>
                    Correctness: {human(row.result.correctness)} ·{" "}
                    {row.result.repetitions} measured repetitions
                  </p>
                  <p>
                    Mean latency: {ms(row.result.before.mean_ms)} →{" "}
                    {ms(row.result.after.mean_ms)}
                  </p>
                  <p>
                    Standard deviation: {ms(row.result.before.stddev_ms)} →{" "}
                    {ms(row.result.after.stddev_ms)}
                  </p>
                  <p>Measured improvement: {pct(row.result.improvement)}</p>
                  <p>
                    Control mean: {ms(row.result.controls.before.mean_ms)} →{" "}
                    {ms(row.result.controls.after.mean_ms)}
                  </p>
                  {row.result.reason && <p>{human(row.result.reason)}</p>}
                </Panel>
            )}
            {row.plans && (
              <Panel title="Plan comparison" className="grid gap-4 sm:grid-cols-2">
                  {row.plan_diff && (
                    <p className="type-caption text-muted-foreground sm:col-span-2">
                      {row.plan_diff.length} operator positions changed. Costs
                      and row counts below are planner estimates.
                    </p>
                  )}
                  {(["before", "after"] as const).map((phase) => (
                    <div key={phase}>
                      <h4 className="mb-2 type-body-medium">
                        {phase === "before" ? "Before" : "After"}
                      </h4>
                      {row.plans?.[phase]?.operators?.length ? (
                        <ol className="space-y-1.5 type-caption">
                          {row.plans[phase]!.operators!.map((operator) => (
                            <li key={operator.ordinal}>
                              <span className="type-mono text-foreground">{operator.operator}</span>
                              {row.plan_diff?.some(
                                (change) => change.ordinal === operator.ordinal,
                              ) && (
                                <Badge variant="outline" className="ms-1.5">
                                  Changed
                                </Badge>
                              )}
                              {Object.entries(operator.attributes ?? {}).map(
                                ([name, value]) => (
                                  <span key={name} className="ms-2 break-all">
                                    {name}: {value}
                                  </span>
                                ),
                              )}
                              {Object.entries(operator.estimates).map(
                                ([name, value]) => (
                                  <span
                                    key={name}
                                    className="ms-2 text-muted-foreground"
                                  >
                                    {name}: {value.toLocaleString()}
                                  </span>
                                ),
                              )}
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <p className="type-caption text-muted-foreground">
                          Plan evidence unavailable
                        </p>
                      )}
                    </div>
                  ))}
                </Panel>
            )}
            {row.family_id && row.cohort_id && (
              <EvidenceList family={row.family_id} cohort={row.cohort_id} />
            )}
            {collection === "families" &&
              scope.admin &&
              row.scope?.active_role && <EnrollmentForm row={row} />}
          </>
        )
      )}
    </section>
  );
}
function EvidenceList({ family, cohort }: { family: string; cohort: string }) {
  const scope = useScope();
  const query = useQuery({
    queryKey: [...scope.key, "evidence", family, cohort],
    queryFn: ({ signal }) =>
      autopilot.related("evidence", family, cohort, signal),
    retry: false,
  });
  return (
    <Panel title={"Evidence availability"}>
        {query.isPending ? (
          <SkeletonRows rows={2} label="Loading evidence" />
        ) : query.isError ? (
          <EmptyState
            variant="error"
            title="Unable to load evidence"
            description={query.error.message}
          />
        ) : !query.data.items.length ? (
          <EmptyState
            title="No evidence captured"
            description="No scoped evidence has been captured for this workload."
          />
        ) : (
          <ul className="flex flex-col gap-2.5">
            {query.data.items.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div>
                  {human(item.kind)}
                  <p className="type-caption text-muted-foreground">
                    {item.reason
                      ? human(item.reason)
                      : item.expires_at
                        ? `Expires ${new Date(item.expires_at).toLocaleString()}`
                        : "No expiry"}
                  </p>
                </div>
                <Status value={item.availability} />
              </li>
            ))}
          </ul>
        )}
      </Panel>
  );
}
function PolicyForm({
  policy,
  onSaved,
}: {
  policy: Policy;
  onSaved: () => void;
}) {
  const [mode, setMode] = useState(policy.mode);
  const [enabled, setEnabled] = useState(policy.collection_enabled);
  const mutation = useMutation({
    mutationFn: () =>
      autopilot.policy({ ...policy, mode, collection_enabled: enabled }),
    onSuccess: onSaved,
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="autopilot-mode">Operating mode</Label>
        <Select value={mode} onValueChange={(value) => setMode(value as Mode)}>
          <SelectTrigger id="autopilot-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="OBSERVE">Observe</SelectItem>
            <SelectItem value="GOVERNED">Governed</SelectItem>
            <SelectItem value="AUTONOMOUS">Autonomous</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <p className="type-body text-ink-secondary">
        Observe records workload only. Governed and Autonomous allow validated,
        enrolled basic statistics maintenance. Higher-risk changes require
        approval in every mode.
      </p>
      <div className="flex items-center gap-2">
        <Checkbox
          id="autopilot-collection"
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(checked === true)}
        />
        <Label htmlFor="autopilot-collection" className="font-normal">
          Collect workload observations
        </Label>
      </div>
      {mutation.isError && (
        <p role="alert" className="type-body text-status-danger">
          {mutation.error.message}
        </p>
      )}
      <Button type="submit" disabled={mutation.isPending}>
        {mutation.isPending ? "Saving…" : "Save policy"}
      </Button>
    </form>
  );
}
function EnrollmentForm({ row }: { row: RecordItem }) {
  const [open, setOpen] = useState(false);
  const [sandbox, setSandbox] = useState("");
  const [snapshot, setSnapshot] = useState("");
  const [created, setCreated] = useState("");
  const [principal, setPrincipal] = useState("");
  const [role, setRole] = useState("");
  const [group, setGroup] = useState("");
  const [mapping, setMapping] = useState(
    (row.tables ?? []).map((table) => `${table}=`).join("\n"),
  );
  const [control, setControl] = useState("");
  const [optIn, setOptIn] = useState(false);
  const [autoStats, setAutoStats] = useState(false);
  const [frozen, setFrozen] = useState(false);
  const [id] = useState(() => crypto.randomUUID());
  const mutation = useMutation({
    mutationFn: () => {
      const pairs = mapping
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=").map((s) => s.trim()));
      if (pairs.some((parts) => parts.length !== 2 || !parts[0] || !parts[1]))
        throw new Error("Map each source table to a snapshot table with =.");
      return autopilot.enroll(id, {
        id,
        version: 1,
        scope: row.scope,
        sandbox_database: sandbox,
        table_mapping: Object.fromEntries(pairs),
        snapshot_id: snapshot,
        snapshot_created_at: new Date(created).toISOString(),
        snapshot_frozen: frozen,
        execution_principal: principal,
        execution_role: role,
        budget: { resource_group: group },
        replay_opt_in: optIn,
        statistics_auto: autoStats,
        native_feedback_auto: false,
        control_families: control ? [control] : [],
        enabled: true,
      });
    },
    onSuccess: () => {
      toast.success("Snapshot enrollment saved");
      setOpen(false);
    },
  });
  return (
    <Panel title={"Snapshot enrollment"}>
        {!open ? (
          <Button variant="outline" onClick={() => setOpen(true)}>
            Enroll this workload
          </Button>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              mutation.mutate();
            }}
          >
            <p className="type-body text-ink-secondary">
              Register an existing immutable snapshot. The execution identity
              must already have access and a bounded resource group.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {[
                ["Snapshot database", sandbox, setSandbox],
                ["Snapshot provenance", snapshot, setSnapshot],
                ["Execution principal", principal, setPrincipal],
                ["Execution role", role, setRole],
                ["Resource group", group, setGroup],
                ["Control family ID", control, setControl],
              ].map(([label, value, setter]) => (
                <div key={String(label)} className="space-y-2">
                  <Label htmlFor={`enroll-${String(label)}`}>
                    {String(label)}
                  </Label>
                  <Input
                    required
                    id={`enroll-${String(label)}`}
                    value={String(value)}
                    onChange={(event) =>
                      (setter as (value: string) => void)(event.target.value)
                    }
                  />
                </div>
              ))}
              <div className="space-y-2">
                <Label htmlFor="snapshot-date">Snapshot captured at</Label>
                <Input
                  required
                  id="snapshot-date"
                  type="datetime-local"
                  value={created}
                  onChange={(event) => setCreated(event.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="table-mapping">
                Source table = snapshot table (one pair per line)
              </Label>
              <Textarea
                required
                id="table-mapping"
                value={mapping}
                onChange={(event) => setMapping(event.target.value)}
              />
            </div>
            {(
              [
                [
                  "enroll-frozen",
                  "This snapshot will remain immutable during experiments.",
                  frozen,
                  setFrozen,
                  true,
                ],
                [
                  "enroll-replay",
                  "Retain encrypted replay samples for up to 24 hours.",
                  optIn,
                  setOptIn,
                  false,
                ],
                [
                  "enroll-statistics",
                  "Allow validated basic statistics maintenance on these tables.",
                  autoStats,
                  setAutoStats,
                  false,
                ],
              ] as const
            ).map(([fieldId, text, checked, setChecked, required]) => (
              <div key={fieldId} className="flex items-center gap-2">
                <Checkbox
                  id={fieldId}
                  required={required}
                  checked={checked}
                  onCheckedChange={(value) => setChecked(value === true)}
                />
                <Label htmlFor={fieldId} className="font-normal">
                  {text}
                </Label>
              </div>
            ))}
            {mutation.isError && (
              <p role="alert" className="type-body text-status-danger">
                {mutation.error.message}
              </p>
            )}
            <div className="flex gap-2">
              <Button disabled={mutation.isPending} type="submit">
                Save enrollment
              </Button>
              <Button
                variant="outline"
                type="button"
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Panel>
  );
}
