import { useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, Circle, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/api-client";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuthStore } from "@/stores/auth-store";
import {
  intelligenceApi,
  type Decision,
  type Evidence,
  type Investigation,
  type News,
  type Outcome,
} from "@/features/intelligence/lifecycle-api";
import { DecisionShares } from "@/features/intelligence/decision-governance";
import { formatValue, INCIDENT_STATUS, isCurrency } from "./news/format";
import { newspaperApi, type Incident, type IncidentStatus } from "./news/newspaper-api";
import { MonitorPanel } from "@/features/intelligence/monitor-panel";
import { ContextInspector } from "@/features/intelligence/context-inspector";

type Props = {
  item?: string;
  onOpen: (id?: string) => void;
  onFollowUp: (prompt: string) => void;
};
const number = (value: number | undefined | null) =>
  value == null
    ? "Unavailable"
    : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
        value,
      );

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const status = error instanceof ApiError ? error.status : 0;
  return (
    <EmptyState
      variant="error"
      title={
        status === 409
          ? "Evidence needs revalidation"
          : status === 403 || status === 404
            ? "This item is unavailable with your current access"
            : "Unable to load intelligence"
      }
      description={
        error instanceof Error
          ? error.message
          : "Try again when the service is available."
      }
      action={
        <Button variant="outline" onClick={retry}>
          Retry
        </Button>
      }
    />
  );
}

export function EvidenceList({ evidence }: { evidence: Evidence[] }) {
  return (
    <details className="rounded-md border p-3">
      <summary className="cursor-pointer text-sm font-medium focus-visible:outline focus-visible:outline-ring">
        Evidence ({evidence.length})
      </summary>
      <ul className="mt-3 space-y-3">
        {Array.from(
          new Map(evidence.map((item) => [item.id, item])).values(),
        ).map((item) => (
          <li key={item.id} className="break-words text-xs">
            <p className="font-medium">
              {item.source_type} · {item.method}
            </p>
            <p className="text-muted-foreground">
              Observed {new Date(item.observed_at).toLocaleString()}
              {item.semantic
                ? ` · Semantic version ${item.semantic.version}`
                : ""}
            </p>
            <p className="mt-1 break-all text-muted-foreground">
              Reference: {item.source_id}
            </p>
            <p className="break-all text-muted-foreground">
              Integrity: {item.digest}
            </p>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function StudioIntelligence(props: Props) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  return (
    <IntelligenceView
      key={`${epoch}:${props.item || ""}`}
      {...props}
      epoch={epoch}
    />
  );
}

type Filter = "open" | "resolved" | "dismissed";

const filterOf = (news: News): Filter =>
  news.status === "resolved" ? "resolved" : news.status === "dismissed" ? "dismissed" : "open";

/** The alert's own lifecycle, matching the incident track's labels and tones. */
const NEWS_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  open: { label: "Open", tone: "warning" },
  triaged: INCIDENT_STATUS.TRIAGED,
  investigating: INCIDENT_STATUS.INVESTIGATING,
  decision_pending: INCIDENT_STATUS.DECISION_PENDING,
  acting: INCIDENT_STATUS.ACTION_IN_PROGRESS,
  observing: INCIDENT_STATUS.OBSERVING,
  resolved: INCIDENT_STATUS.RESOLVED,
  dismissed: { label: "Dismissed", tone: "neutral" },
};
/** Where each alert status sits on the six-step track; open waits at triage. */
const NEWS_STEP: Record<string, number> = {
  open: 0,
  triaged: 0,
  investigating: 1,
  decision_pending: 2,
  acting: 3,
  observing: 4,
  resolved: 5,
};

const statusName = (status: string) => {
  const text = status.split("_").join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

type Measured = { before: number; after: number; change: number; unit?: string | null };

/** A measured figure with its unit: "11.8%", "Rp 28.9 M", "452". */
const figure = (value: number, unit?: string | null) => formatValue(value, unit ?? null, true);

/** The change as the alert reads it: points for a rate, an amount for money, a percentage otherwise. */
function changeText(item: Measured) {
  const sign = item.change > 0 ? "+" : item.change < 0 ? "−" : "";
  if (item.unit === "%") {
    return `${sign}${new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(Math.abs(item.change))} pts`;
  }
  const relative = item.before ? item.change / Math.abs(item.before) : null;
  if (isCurrency(item.unit) || relative == null || !Number.isFinite(relative)) return `${sign}${figure(Math.abs(item.change), item.unit)}`;
  return `${sign}${new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(Math.abs(relative) * 100)}%`;
}

const when = (value: string) =>
  new Date(value).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * SPEC News N5 "Monitor alerts desk": what the monitors caught, as a list
 * beside the open alert with its state, measures, timeline and next steps.
 */
function IntelligenceView({ item, onOpen, onFollowUp, epoch }: Props & { epoch: number }) {
  const client = useQueryClient();
  const [showMonitors, setShowMonitors] = useState(false);
  const [filter, setFilter] = useState<Filter>("open");
  const key = ["intelligence", epoch, "news"];
  const listing = useInfiniteQuery({
    queryKey: key,
    initialPageParam: "",
    queryFn: ({ pageParam }) => intelligenceApi.page<News>("news", pageParam),
    getNextPageParam: (page) => page.next_after || undefined,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const rows = listing.data?.pages.flatMap((page) => page.items) || [];
  const counts = { open: 0, resolved: 0, dismissed: 0 };
  for (const row of rows) counts[filterOf(row)] += 1;
  const shown = rows.filter((row) => filterOf(row) === filter);
  const selected = item ?? shown[0]?.id;
  const detail = useQuery({
    queryKey: [...key, selected],
    queryFn: () => intelligenceApi.get<News>("news", selected!),
    enabled: !!selected,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  // An alert joins an incident once the newsroom groups its signal; the
  // incident then carries the work's six-step state (N5).
  const incidents = useQuery({
    queryKey: ["intelligence", epoch, "incidents"],
    queryFn: ({ signal }) => newspaperApi.incidents(signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const incidentOf = (id: string) =>
    incidents.data?.find((incident) =>
      incident.signals.some((signal) => signal.source.type === "MONITOR_NEWS_ITEM" && signal.source.id === id),
    );
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["intelligence", epoch] });
  };
  return (
    <div data-slot="alerts-desk" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-16 shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-2.5 sm:px-6">
        {item ? (
          <Button variant="ghost" size="icon-sm" aria-label="Back to the alerts" className="md:hidden" onClick={() => onOpen()}>
            <ArrowLeft aria-hidden="true" />
          </Button>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="type-display-small text-foreground">Monitor alerts</h1>
          <p className="type-caption text-muted-foreground">What the monitors caught, and what is being done about it</p>
        </div>
        <div role="group" aria-label="Alerts to show" className="flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
          {(["open", "resolved", "dismissed"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => {
                setFilter(value);
                if (item) onOpen();
              }}
              className={cn(
                "flex h-[22px] items-center gap-[5px] rounded-[5px] px-2 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                filter === value
                  ? "bg-surface type-caption-medium text-foreground shadow-(--shadow-surface)"
                  : "type-caption text-ink-secondary hover:text-foreground",
              )}
            >
              {statusName(value)}
              <span className="type-caption text-muted-foreground tabular-nums">{counts[value]}</span>
            </button>
          ))}
        </div>
        <Button variant="outline" size="sm" aria-expanded={showMonitors} onClick={() => setShowMonitors((value) => !value)}>
          <Settings aria-hidden="true" />
          {showMonitors ? "Close monitors" : "Manage monitors"}
        </Button>
      </header>
      {showMonitors ? (
        <div className="max-h-[50%] shrink-0 overflow-y-auto border-b border-border p-4 sm:px-6">
          <MonitorPanel onNews={onOpen} />
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 w-full shrink-0 flex-col overflow-y-auto border-border md:w-[380px] md:border-e",
            item && "max-md:hidden",
          )}
        >
          {listing.isError ? (
            <div className="p-4">
              <Failure error={listing.error} retry={() => void listing.refetch()} />
            </div>
          ) : listing.isFetching && !listing.isFetchingNextPage && !rows.length ? (
            <LoadingLines className="m-4" />
          ) : shown.length ? (
            <ul aria-label="Alerts">
              {shown.map((row) => {
                const incident = row.status === "dismissed" ? undefined : incidentOf(row.id);
                const state = incident && incident.status !== "OPEN" ? INCIDENT_STATUS[incident.status] : null;
                return (
                <li key={row.id}>
                  <button
                    type="button"
                    aria-current={row.id === selected ? "true" : undefined}
                    className={cn(
                      "flex w-full flex-col gap-1.5 border-b border-divider px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                      row.id === selected ? "bg-selected" : "hover:bg-subtle",
                    )}
                    onClick={() => onOpen(row.id)}
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 break-words type-body-medium text-foreground">{row.title}</span>
                      {state ? (
                        <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                      ) : (
                        <StatusBadge tone={NEWS_STATUS[row.status]?.tone ?? "neutral"}>
                          {NEWS_STATUS[row.status]?.label ?? statusName(row.status)}
                        </StatusBadge>
                      )}
                    </span>
                    <span className="truncate type-mono text-muted-foreground">{row.monitor_id}</span>
                    <span className="flex flex-wrap items-center gap-3.5">
                      {(
                        [
                          ["Baseline", figure(row.before, row.unit), "text-ink-secondary"],
                          ["Observed", figure(row.after, row.unit), "text-foreground"],
                          ["Change", changeText(row), row.severity === "critical" || row.severity === "warning" ? "text-status-danger" : "text-ink-secondary"],
                        ] as const
                      ).map(([label, value, tone]) => (
                        <span key={label} className="flex items-center gap-1">
                          <span className="type-caption text-muted-foreground">{label}</span>
                          <span className={cn("type-caption-medium tabular-nums", tone)}>{value}</span>
                        </span>
                      ))}
                    </span>
                  </button>
                </li>
                );
              })}
            </ul>
          ) : (
            <div className="p-4">
              <EmptyState
                title={filter === "open" ? "No material changes to review" : `No ${filter} alerts`}
                description={
                  filter === "open"
                    ? "News appears after an enabled monitor finds a change above its materiality threshold."
                    : "Alerts move here when someone closes them with a reason."
                }
              />
            </div>
          )}
          {listing.hasNextPage ? (
            <div className="p-4">
              <Button variant="outline" size="sm" disabled={listing.isFetchingNextPage} onClick={() => void listing.fetchNextPage()}>
                {listing.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            </div>
          ) : null}
        </div>
        <div className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pt-[18px] pb-8 sm:px-6", !item && "max-md:hidden")}>
          {!selected ? null : detail.isFetching && !detail.data ? (
            <LoadingLines />
          ) : detail.isError ? (
            <Failure error={detail.error} retry={() => void detail.refetch()} />
          ) : detail.data ? (
            <NewsDetail
              key={detail.data.id}
              news={detail.data}
              incident={incidentOf(detail.data.id)}
              onFollowUp={onFollowUp}
              refresh={refresh}
              epoch={epoch}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The incident lifecycle after it is opened; dismissal leaves the track. */
const INCIDENT_TRACK: IncidentStatus[] = ["TRIAGED", "INVESTIGATING", "DECISION_PENDING", "ACTION_IN_PROGRESS", "OBSERVING", "RESOLVED"];

function NewsDetail({
  news,
  incident,
  onFollowUp,
  refresh,
  epoch,
}: {
  news: News;
  incident?: Incident;
  onFollowUp: Props["onFollowUp"];
  refresh: () => void;
  epoch: number;
}) {
  const [closing, setClosing] = useState<"resolve" | "dismiss" | "reopen" | null>(null);
  const [statusNote, setStatusNote] = useState("");
  const statusChange = useMutation({
    mutationFn: (operation: string) =>
      api.post(`/intelligence/news/${news.id}/operations`, {
        operation_id: crypto.randomUUID(),
        expected_revision: news.revision,
        operation,
        note: statusNote,
      }),
    onSuccess: () => {
      setClosing(null);
      setStatusNote("");
      refresh();
    },
  });
  const [investigation, setInvestigation] = useState<Investigation | null>(null);
  const stored = useQuery({
    queryKey: ["intelligence", epoch, "investigation", news.investigation_id],
    queryFn: () => intelligenceApi.get<Investigation>("investigations", news.investigation_id!),
    enabled: !!news.investigation_id,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const investigate = useMutation({
    mutationFn: () => intelligenceApi.investigate(news.id),
    onSuccess: (value) => {
      setInvestigation(value);
      refresh();
    },
  });
  const value = investigation || stored.data;
  const closed = news.status === "resolved" || news.status === "dismissed";
  const track = INCIDENT_TRACK.map((status) => INCIDENT_STATUS[status].label);
  // A linked incident carries the shared lifecycle; otherwise the alert's own status.
  const step = incident
    ? INCIDENT_TRACK.indexOf(incident.status)
    : Math.max(NEWS_STEP[news.status] ?? 0, value && news.status === "open" ? 1 : 0);
  const measures: (Measured & { label: string })[] = news.measures?.length
    ? news.measures
    : [{ label: news.title, before: news.before, after: news.after, change: news.change, unit: news.unit }];
  const facts = [
    `Fired ${when(news.created_at)}`,
    news.owner ? `owner ${news.owner}` : `monitor ${news.monitor_id}`,
    news.story_id ? "linked to a News story" : `detection confidence ${news.confidence.label}`,
  ];
  const operationName = { resolve: "Mark resolved", dismiss: "Dismiss", reopen: "Reopen" } as const;
  return (
    <article aria-label={news.title} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="break-words type-display-small text-foreground">{news.title}</h2>
          <p className="type-caption text-muted-foreground">
            {facts.join(" · ")}
          </p>
        </div>
        {closed ? (
          <Button variant="outline" size="sm" onClick={() => setClosing("reopen")}>
            Reopen
          </Button>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={() => setClosing("dismiss")}>
              Dismiss
            </Button>
            <Button variant="outline" size="sm" onClick={() => setClosing("resolve")}>
              <Check aria-hidden="true" />
              Mark resolved
            </Button>
          </>
        )}
        <Button size="sm" disabled={investigate.isPending} onClick={() => investigate.mutate()}>
          {investigate.isPending ? "Investigating…" : value ? "Investigate again" : "Investigate"}
          <ArrowUpRight aria-hidden="true" />
        </Button>
      </div>
      {closing ? (
        <form
          className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-subtle p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (statusNote.trim()) statusChange.mutate(closing);
          }}
        >
          <div className="flex min-w-[220px] flex-1 flex-col gap-1">
            <Label htmlFor={`news-note-${news.id}`}>Reason</Label>
            <Input
              id={`news-note-${news.id}`}
              autoFocus
              value={statusNote}
              onChange={(event) => setStatusNote(event.target.value)}
              maxLength={2000}
            />
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={() => setClosing(null)}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={statusChange.isPending || !statusNote.trim()}>
            {operationName[closing]}
          </Button>
          {statusChange.isError ? <Failure error={statusChange.error} retry={refresh} /> : null}
        </form>
      ) : null}
      {news.status === "dismissed" ? (
        <p className="type-caption text-muted-foreground">Dismissed. Reopen it to pick the work back up.</p>
      ) : (
        <ol aria-label="Incident state" className="flex">
          {track.map((name, index) => {
            const done = index < step;
            const on = index === step;
            return (
              <li key={name} aria-current={on ? "step" : undefined} className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="flex h-3.5 items-center">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-3 shrink-0 rounded-full",
                      done ? "bg-lake" : on ? "border-2 border-lake bg-surface" : "bg-emphasis",
                    )}
                  />
                  {index < track.length - 1 ? (
                    <span aria-hidden="true" className={cn("h-0.5 flex-1", done ? "bg-lake" : "bg-border")} />
                  ) : null}
                </span>
                <span className={cn(on ? "type-caption-medium text-foreground" : done ? "type-caption text-ink-secondary" : "type-caption text-muted-foreground")}>
                  {name}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      <p className="type-body-prose text-foreground">{news.summary}</p>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full min-w-[420px]">
          <thead>
            <tr className="h-8 border-b border-border bg-subtle">
              <th scope="col" className="px-3 text-left type-caption-medium text-ink-secondary">Measure</th>
              {["Baseline", "Observed", "Change"].map((label) => (
                <th key={label} scope="col" className="w-[120px] px-3 text-right type-caption-medium text-ink-secondary">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {measures.map((measure, index) => (
              <tr key={index} className="h-9 border-b border-divider last:border-b-0">
                <th scope="row" className="px-3 text-left type-body-medium text-foreground">{measure.label}</th>
                <td className="px-3 text-right type-body text-ink-secondary tabular-nums">{figure(measure.before, measure.unit)}</td>
                <td className="px-3 text-right type-body text-foreground tabular-nums">{figure(measure.after, measure.unit)}</td>
                <td className="px-3 text-right type-body text-foreground tabular-nums">{changeText(measure)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="type-caption text-muted-foreground">
        Window {when(news.window.start)} to {when(news.window.end)}
      </p>
      {investigate.isError ? <Failure error={investigate.error} retry={() => investigate.mutate()} /> : null}
      {stored.isFetching ? (
        <LoadingLines />
      ) : stored.isError ? (
        <Failure error={stored.error} retry={() => void stored.refetch()} />
      ) : value ? (
        <div className="flex gap-5 max-lg:flex-col">
          <section aria-labelledby={`timeline-${news.id}`} className="flex min-w-0 flex-1 flex-col">
            <h3 id={`timeline-${news.id}`} className="pb-2.5 type-title-section text-foreground">
              Business and system timeline
            </h3>
            <ol className="flex flex-col">
              {value.timeline.map((event, index) => (
                <li key={index} className="flex items-start gap-2.5 pb-2.5">
                  <time className="w-11 shrink-0 type-caption text-muted-foreground">
                    {new Date(event.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}
                  </time>
                  <span aria-hidden="true" className="flex h-3.5 w-2 shrink-0 items-center">
                    <span className={cn("size-2 rounded-full", event.kind.includes("business") ? "bg-disabled" : "bg-status-warning")} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="type-caption-medium text-foreground">
                      {event.label || statusName(event.kind)}
                      {event.before != null ? ` · ${number(event.before)} → ${number(event.after)}` : ""}
                    </span>
                    <span className="type-caption text-muted-foreground">
                      {event.causal_status ? statusName(event.causal_status) : statusName(event.kind)}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          </section>
          <section
            aria-labelledby={`drivers-${news.id}`}
            className="flex w-[330px] shrink-0 flex-col gap-2.5 self-start rounded-lg border border-border bg-surface px-3.5 py-3 max-lg:w-full"
          >
            <h3 id={`drivers-${news.id}`} className="type-title-section text-foreground">
              Ranked contributions and hypotheses
            </h3>
            {value.hypotheses.length ? (
              value.hypotheses.map((hypothesis) => (
                <div key={hypothesis.id} className="flex items-start gap-2">
                  <Circle aria-hidden="true" className="mt-px size-[13px] shrink-0 text-disabled" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <p className="type-caption-medium text-foreground">
                      {hypothesis.label}
                      {hypothesis.contribution != null ? ` · ${number(hypothesis.contribution)}` : ""}
                    </p>
                    <p className="type-caption text-muted-foreground">
                      {statusName(hypothesis.causal_status)}. {hypothesis.next_test}
                    </p>
                  </div>
                </div>
              ))
            ) : (
              <p className="type-caption text-muted-foreground">The available evidence does not identify a driver.</p>
            )}
            {value.decompositions.map((part) => (
              <p key={part.dimension} className="type-caption text-muted-foreground">
                {part.dimension}: residual {part.residual} · {part.reconciled ? "Reconciled" : "Incomplete reconciliation"}.
                Each dimension is a separate comparison.
              </p>
            ))}
          </section>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            onFollowUp(
              `Investigate News ${news.id}: ${news.title}. Use its governed evidence and distinguish contribution, association, and causal evidence.`,
            )
          }
        >
          Continue in Studio
        </Button>
      </div>
      <EvidenceList evidence={value ? value.evidence : news.evidence} />
    </article>
  );
}

export function DecisionDetail({
  decision,
  refresh,
  epoch,
  onOutcome,
  missionId,
}: {
  decision: Decision;
  refresh: () => void;
  epoch: number;
  onOutcome?: (outcome: Outcome) => void;
  missionId?: string;
}) {
  const client = useQueryClient();
  const policy = useQuery({
    queryKey: [
      "intelligence",
      epoch,
      "policy",
      decision.id,
      decision.revision,
      missionId,
    ],
    queryFn: () =>
      missionId
        ? intelligenceApi.policy(decision.id, missionId)
        : intelligenceApi.policy(decision.id),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const permissions =
    !policy.isFetching && !policy.isError ? policy.data : undefined;
  const operation = useMutation({
    mutationFn: ({ action, option }: { action: string; option?: string }) =>
      missionId
        ? intelligenceApi.operate(decision, action, option, missionId)
        : intelligenceApi.operate(decision, action, option),
    onSuccess: refresh,
  });
  const outcome = useMutation({
    mutationFn: () =>
      missionId
        ? intelligenceApi.outcome(decision.id, missionId)
        : intelligenceApi.outcome(decision.id),
    onSuccess: (value) => {
      onOutcome?.(value);
      client.invalidateQueries({
        queryKey: ["intelligence", epoch, "lineage", decision.id],
      });
    },
  });
  const context = useMutation({
    mutationFn: () =>
      api.post<{ root_id: string }>(
        `/intelligence/decisions/${encodeURIComponent(decision.id)}/context`,
      ),
  });
  const lineage = useQuery({
    queryKey: [
      "intelligence",
      epoch,
      "lineage",
      decision.id,
      decision.revision,
      missionId,
    ],
    queryFn: () =>
      missionId
        ? intelligenceApi.lineage(decision.id, missionId)
        : intelligenceApi.lineage(decision.id),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const outcomeResult =
    !lineage.isFetching && !lineage.isError
      ? (outcome.data ?? lineage.data?.outcomes?.[0])
      : undefined;
  return (
    <article className="space-y-5">
      <div className="space-y-2">
        <h2 className="break-words text-xl font-medium">{decision.title}</h2>
        <StatusBadge>{decision.status.split("_").join(" ")}</StatusBadge>
        <p className="text-xs text-muted-foreground">
          Revision {decision.revision} · Outcome window{" "}
          {new Date(decision.outcome_window.start).toLocaleDateString()} –{" "}
          {new Date(decision.outcome_window.end).toLocaleDateString()}
        </p>
      </div>
      {decision.policy && (
        <div className="space-y-1 rounded-md border p-3">
          <StatusBadge
            tone={
              decision.policy.decision === "DENY"
                ? "danger"
                : decision.policy.decision === "ALLOW"
                  ? "success"
                  : "warning"
            }
          >
            {decision.policy.decision.split("_").join(" ")}
          </StatusBadge>
          <p className="text-sm">{decision.policy.reason}</p>
          <p className="text-xs text-muted-foreground">
            Policy revision {decision.policy.policy_revision}
          </p>
        </div>
      )}
      {permissions?.can_edit && (
        <DecisionShares decisionId={decision.id} epoch={epoch} />
      )}
      {policy.isError && (
        <Failure error={policy.error} retry={() => void policy.refetch()} />
      )}
      {permissions && decision.policy && !permissions.current && (
        <p role="status" className="text-sm text-destructive">
          Policy changed. The owner must select an option again before this
          decision can be approved.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {decision.currency
          ? `Monetary estimates use ${decision.currency}. `
          : ""}
        Approval records a recommendation for review.
      </p>
      <h3 className="font-medium">Options and assumptions</h3>
      <div className="space-y-3">
        {decision.options.map((option) => (
          <section key={option.id} className="space-y-3 rounded-md border p-4">
            <div className="flex flex-wrap justify-between gap-2">
              <h4 className="font-medium">{option.description}</h4>
              <StatusBadge>
                {option.id === decision.selected_option_id
                  ? "Selected"
                  : option.feasible
                    ? `${option.risk} risk`
                    : "Infeasible"}
              </StatusBadge>
            </div>
            <dl className="grid gap-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">Predicted result</dt>
                <dd className="tabular-nums">{number(option.prediction)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Sensitivity range</dt>
                <dd className="tabular-nums">
                  {number(option.lower_bound)} – {number(option.upper_bound)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Action cost</dt>
                <dd className="tabular-nums">{number(option.cost)}</dd>
              </div>
            </dl>
            {(Object.keys(option.effects ?? {}).length > 0 ||
              option.incremental_gross_profit != null) && (
              <div className="space-y-2">
                <h5 className="text-sm font-medium">
                  Additional scenario results
                </h5>
                <dl className="grid gap-3 text-sm sm:grid-cols-2">
                  {Object.entries({
                    ...(option.incremental_gross_profit != null
                      ? {
                          incremental_gross_profit:
                            option.incremental_gross_profit,
                        }
                      : {}),
                    ...option.effects,
                  })
                    .sort(([left], [right]) => left.localeCompare(right))
                    .map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="text-muted-foreground">
                          {label.split("_").join(" ")}
                        </dt>
                        <dd className="break-words tabular-nums">
                          {typeof value === "number"
                            ? number(value)
                            : String(value)}
                        </dd>
                      </div>
                    ))}
                </dl>
              </div>
            )}
            <details>
              <summary className="cursor-pointer text-sm focus-visible:outline focus-visible:outline-ring">
                Assumptions
              </summary>
              <dl className="mt-2 grid gap-2 text-xs sm:grid-cols-2">
                {Object.entries(option.assumptions).map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-muted-foreground">
                      {label.split("_").join(" ")}
                    </dt>
                    <dd className="break-words">{String(value)}</dd>
                  </div>
                ))}
              </dl>
            </details>
            <p className="text-xs text-muted-foreground">
              Method: {option.method}. These estimates are conditional on the
              stated assumptions.
            </p>
            {permissions?.can_edit &&
              !["cancelled", "superseded", "evaluated"].includes(
                decision.status,
              ) && (
                <Button
                  variant="outline"
                  disabled={!option.feasible || operation.isPending}
                  onClick={() =>
                    operation.mutate({ action: "select", option: option.id })
                  }
                >
                  Select option
                </Button>
              )}
          </section>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {decision.status === "awaiting_approval" &&
          permissions?.can_review &&
          permissions.current && (
            <>
              <Button
                disabled={operation.isPending}
                onClick={() => operation.mutate({ action: "approve" })}
              >
                Approve this revision
              </Button>
              <Button
                variant="outline"
                disabled={operation.isPending}
                onClick={() => operation.mutate({ action: "deny" })}
              >
                Deny
              </Button>
            </>
          )}
        {permissions?.can_edit &&
          ["approved", "selected", "observing", "evaluated"].includes(
            decision.status,
          ) && (
            <Button
              variant="outline"
              disabled={outcome.isPending}
              onClick={() => outcome.mutate()}
            >
              {outcome.isPending ? "Evaluating…" : "Evaluate outcome"}
            </Button>
          )}
        {permissions?.can_edit &&
          !["cancelled", "superseded", "evaluated"].includes(
            decision.status,
          ) && (
            <Button
              variant="outline"
              disabled={operation.isPending}
              onClick={() => operation.mutate({ action: "cancel" })}
            >
              Cancel decision
            </Button>
          )}
      </div>
      {operation.isError && <Failure error={operation.error} retry={refresh} />}
      {outcome.isError && (
        <Failure error={outcome.error} retry={() => outcome.mutate()} />
      )}
      {outcomeResult && (
        <section className="space-y-3 rounded-md border p-4">
          <h3 className="font-medium">
            Outcome: {outcomeResult.status.split("_").join(" ")}
          </h3>
          <p className="text-sm">
            Observed: {number(outcomeResult.actual)} · Completeness:{" "}
            {Math.round(outcomeResult.completeness * 100)}% · Attribution:{" "}
            {outcomeResult.attribution.split("_").join(" ")}
          </p>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            {Object.entries(outcomeResult.dimensions).map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">
                  {label.split("_").join(" ")}
                </dt>
                <dd>{value == null ? "Unavailable" : String(value)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <section className="space-y-3">
        <h3 className="font-medium">Lineage</h3>
        {permissions?.can_edit && (
          <Button
            variant="outline"
            disabled={context.isPending}
            onClick={() => context.mutate()}
          >
            {context.isPending
              ? "Preparing decision context…"
              : "Inspect decision context"}
          </Button>
        )}
        {context.isError && (
          <Failure error={context.error} retry={() => context.mutate()} />
        )}
        {context.data &&
          !context.isPending &&
          !context.isError &&
          !lineage.isFetching &&
          !lineage.isError && (
            <ContextInspector
              key={context.data.root_id}
              semantic={decision.semantic}
              initialNodeId={context.data.root_id}
            />
          )}
        {lineage.isFetching ? (
          <LoadingLines rows={2} />
        ) : lineage.isError ? (
          <Failure error={lineage.error} retry={() => void lineage.refetch()} />
        ) : (
          lineage.data && (
            <>
              <p className="text-sm">
                {lineage.data.news.title} → Investigation → Decision revision{" "}
                {decision.revision}
              </p>
              {lineage.data.events?.map((event) => (
                <p key={event.id} className="text-xs text-muted-foreground">
                  {event.event} · Revision {event.decision_revision} ·{" "}
                  {event.actor}
                </p>
              ))}
              <EvidenceList evidence={lineage.data.evidence} />
            </>
          )
        )}
      </section>
    </article>
  );
}
