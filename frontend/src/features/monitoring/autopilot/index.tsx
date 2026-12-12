import { useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ChartColumn,
  Check,
  ChevronLeft,
  ChevronRight,
  Layers,
  ListTree,
  Play,
  RefreshCw,
  Route,
  Send,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  Table as TableIcon,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { ApiError } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog";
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
  LakeEmpty,
  SectionHeading,
  Segmented,
  SkeletonRows,
  StatsStrip,
  TableCard,
  type Tone,
} from "../components/lake-kit";
import {
  DialogTitleRow,
  PropertyList,
  SqlBox,
} from "../components/lake-overlays";
import {
  autopilot,
  GROUP_STATES,
  groupCounts,
  groupOf,
  type Collection,
  type Group,
  type Mode,
  type Overview,
  type Policy,
  type RecordItem,
} from "./api";

/** The workload views below the suggestions. Opportunities are the suggestions themselves. */
const views = [
  ["overview", "Overview"],
  ["families", "Families"],
  ["incidents", "Regressions"],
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
    admin: user?.activeRole?.toUpperCase() === "ACCOUNTADMIN",
    role: user?.activeRole,
    username: user?.username,
  };
}

/* ------------------------------------------------------------ suggestions */

type Operation = "experiment" | "approve" | "reject" | "apply";
/** States the backend lets an administrator dismiss (reject). */
const DISMISSABLE = new Set([
  "PROPOSED",
  "READY_APPROVAL",
  "APPROVED",
  "READY_AUTO",
  "BLOCKED",
  "INCONCLUSIVE",
]);

/** Plain status label and tone for a suggestion (RULES 4: dot plus label). */
const SUGGESTION_STATUS: Record<string, [StatusTone, string]> = {
  PROPOSED: ["info", "Not tested yet"],
  VALIDATING: ["info", "Testing"],
  INCONCLUSIVE: ["warning", "Test inconclusive"],
  BLOCKED: ["warning", "Blocked"],
  READY_APPROVAL: ["info", "Needs review"],
  READY_AUTO: ["success", "Ready to apply"],
  APPROVED: ["success", "Approved"],
  REJECTED: ["neutral", "Dismissed"],
  APPLYING: ["info", "Applying"],
  APPLIED: ["success", "Applied"],
  VERIFYING: ["info", "Checking the result"],
  SUCCESS: ["success", "Faster after the change"],
  NO_IMPROVEMENT: ["neutral", "No improvement"],
  REGRESSED: ["danger", "Slower after the change"],
  ROLLED_BACK: ["neutral", "Rolled back"],
  FAILED: ["danger", "Failed"],
};
function SuggestionStatus({ state }: { state?: string }) {
  const [tone, label] = SUGGESTION_STATUS[state ?? ""] ?? [
    "neutral",
    state ? human(state) : "Unavailable",
  ];
  return (
    <StatusBadge tone={tone} className="shrink-0">
      {label}
    </StatusBadge>
  );
}

/** Icon tiles tell kinds of change apart, not states (RULES 4). */
const KIND: Record<string, { icon: LucideIcon; tone: Tone; title: (t: string) => string }> = {
  STATISTICS: { icon: ChartColumn, tone: "teal", title: (t) => `Refresh statistics on ${t}` },
  HISTOGRAM: { icon: ChartColumn, tone: "teal", title: (t) => `Collect a histogram on ${t}` },
  MATERIALIZED_VIEW: { icon: Layers, tone: "lake", title: (t) => `Add a materialized view over ${t}` },
  REFRESH_POLICY: { icon: Layers, tone: "lake", title: (t) => `Change how often ${t} refreshes` },
  PLAN_BASELINE: { icon: Route, tone: "slate", title: (t) => `Keep the current plan for queries on ${t}` },
  NATIVE_FEEDBACK: { icon: Route, tone: "slate", title: (t) => `Let the engine learn from queries on ${t}` },
  RESOURCE_GROUP: { icon: Route, tone: "slate", title: (t) => `Move queries on ${t} to another resource group` },
  ADD_INDEX: { icon: ListTree, tone: "slate", title: (t) => `Add an index on ${t}` },
  PARTITION: { icon: SlidersHorizontal, tone: "green", title: (t) => `Partition ${t}` },
  SORT_KEY: { icon: SlidersHorizontal, tone: "green", title: (t) => `Change the sort order of ${t}` },
  BUCKETING: { icon: SlidersHorizontal, tone: "green", title: (t) => `Change how ${t} is bucketed` },
  TABLE_OPTIMIZE: { icon: SlidersHorizontal, tone: "green", title: (t) => `Compact or cluster ${t}` },
  APPLICATION_SQL: { icon: TableIcon, tone: "amber", title: (t) => `Change the query that reads ${t}` },
  DESTRUCTIVE: { icon: ShieldAlert, tone: "rose", title: (t) => `Remove ${t}` },
  SECURITY_POLICY: { icon: ShieldAlert, tone: "rose", title: (t) => `Change the access policy on ${t}` },
};
function targetsText(row: RecordItem) {
  const targets = row.targets ?? [];
  if (!targets.length) return "its tables";
  return targets.length === 1
    ? targets[0]
    : `${targets[0]} and ${targets.length - 1} more`;
}
function suggestionTitle(row: RecordItem) {
  const kind = KIND[row.kind ?? ""];
  if (kind) return kind.title(targetsText(row));
  const name = human(row.kind ?? row.detector ?? "change");
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} on ${targetsText(row)}`;
}
function suggestionScope(row: RecordItem) {
  if (!row.scope) return null;
  return `${row.scope.database} · runs as ${row.scope.principal}, ${row.scope.active_role ?? "role unavailable"}`;
}
const shortDate = (value?: string) =>
  value
    ? new Date(value).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "—";

/** Backend refusals in plain words; anything unknown keeps the server's message. */
const PLAIN_ERRORS: Record<string, string> = {
  candidate_version_changed:
    "This suggestion changed after you opened it. Close this and review it again.",
  candidate_not_ready_to_apply:
    "This suggestion is no longer ready to apply. Close this and review it again.",
  candidate_not_ready_for_approval:
    "This suggestion is no longer waiting for approval. Close this and review it again.",
  candidate_not_ready_for_experiment:
    "This suggestion can't be tested in its current state.",
  approval_evidence_or_policy_changed:
    "The evidence or the policy changed after approval. Run a new sandbox experiment first.",
  idempotency_key_reused_with_different_request:
    "Another request is already recorded for this action. Close this and try again.",
  candidate_not_found: "This suggestion no longer exists.",
};
function plainError(error: Error) {
  const code = error.message.trim();
  if (PLAIN_ERRORS[code]) return PLAIN_ERRORS[code];
  if (/^Transition \w+ to \w+ is not allowed$/.test(code))
    return "This suggestion's state changed. Close this and review it again.";
  if (error instanceof ApiError && error.status === 403)
    return "Activate ACCOUNTADMIN to change Autopilot suggestions.";
  return code;
}

/**
 * Confirm before applying or dismissing (RULES 9a). One idempotency key per
 * dialog, so a retry after an uncertain outcome cannot record a second action.
 */
function ConfirmOperation({
  row,
  operation,
  onClose,
  onDone,
}: {
  row: RecordItem;
  operation: "apply" | "reject";
  onClose: () => void;
  onDone?: () => void;
}) {
  const scope = useScope();
  const client = useQueryClient();
  const [key] = useState(() => crypto.randomUUID());
  const mutation = useMutation({
    mutationFn: () => autopilot.mutate(row.id, operation, row.version ?? 0, key),
    onSuccess: () => {
      toast.success(
        operation === "apply"
          ? "Apply started. The result shows on the suggestion under Applied."
          : "Suggestion dismissed",
      );
      void client.invalidateQueries({ queryKey: scope.key });
      onClose();
      onDone?.();
    },
  });
  const apply = operation === "apply";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
    >
      <DialogContent placement="top" className="top-[180px] sm:max-w-[440px]">
        <DialogTitleRow
          tile={<IconTile icon={apply ? Play : X} tone={apply ? "lake" : "slate"} />}
          title={apply ? "Apply this change?" : "Dismiss this suggestion?"}
          description={suggestionTitle(row)}
        />
        <p className="type-body text-ink-secondary">
          {apply
            ? `Autopilot makes the tested change on ${targetsText(row)}. Afterwards it measures the same queries again and shows the result under Applied.`
            : "It moves to Dismissed and Autopilot stops offering it. Nothing changes in your data. A dismissed suggestion can't be reopened."}
        </p>
        {mutation.isError ? (
          <Callout tone="danger">{plainError(mutation.error)}</Callout>
        ) : null}
        <p className="type-caption text-muted-foreground">
          Recorded in Audit as you{scope.role ? `, ${scope.role}` : ""}.
        </p>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {apply
              ? mutation.isPending
                ? "Applying…"
                : "Apply change"
              : mutation.isPending
                ? "Dismissing…"
                : "Dismiss suggestion"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Frame 51c stats are 160 wide; at Compact two share a row. */
/** RULES §5b: a touch pointer gets a 44 px target on the card actions. */
const TOUCH = "pointer-coarse:h-11 pointer-coarse:px-3";
const STAT = "w-auto min-w-0 sm:w-40";

/**
 * Send a suggestion to the person it runs as (frame 51c "Send to"). One
 * idempotency key per dialog, so a retry cannot record a second send.
 */
function ConfirmSend({
  row,
  recipient,
  onClose,
}: {
  row: RecordItem;
  recipient: string;
  onClose: () => void;
}) {
  const scope = useScope();
  const client = useQueryClient();
  const [key] = useState(() => crypto.randomUUID());
  const mutation = useMutation({
    mutationFn: () => autopilot.send(row.id, row.version ?? 0, key),
    onSuccess: () => {
      toast.success(`Sent to ${recipient}`);
      void client.invalidateQueries({ queryKey: scope.key });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
    >
      <DialogContent placement="top" className="top-[180px] sm:max-w-[440px]">
        <DialogTitleRow
          tile={<IconTile icon={Send} tone="lake" />}
          title={`Send to ${recipient}?`}
          description={suggestionTitle(row)}
        />
        <p className="type-body text-ink-secondary">
          {recipient} runs the query this suggestion would change. They see it
          in their notifications. Nothing changes in your data.
        </p>
        {mutation.isError ? (
          <Callout tone="danger">{plainError(mutation.error)}</Callout>
        ) : null}
        <p className="type-caption text-muted-foreground">
          Recorded in Audit as you{scope.role ? `, ${scope.role}` : ""}.
        </p>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? "Sending…" : `Send to ${recipient}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "1,284" runs; "14 d" is the baseline window the counts and times come from. */
function runsLabel(row: RecordItem) {
  return row.family?.baseline_window === "seasonal"
    ? "Runs · same hour, weekly"
    : "Runs · 14 d";
}

/**
 * The three stats: measured figures from the suggestion's query family (runs,
 * median time) and the sandbox gain when an experiment measured one. Without
 * a family record the card keeps what the suggestion itself holds.
 */
function SuggestionStats({ row }: { row: RecordItem }) {
  const family = row.family;
  const gain = row.experiment_result?.improvement;
  const evidence = row.evidence_ids?.length ?? 0;
  if (!family)
    return (
      <>
        <InlineStat
          className={STAT}
          label="Tables affected"
          value={row.targets?.length ? row.targets.length.toLocaleString() : "—"}
        />
        <InlineStat
          className={STAT}
          label="Evidence"
          value={evidence === 1 ? "1 record" : `${evidence.toLocaleString()} records`}
        />
        <InlineStat className={STAT} label="Proposed" value={shortDate(row.proposed_at)} />
      </>
    );
  return (
    <>
      <InlineStat
        className={STAT}
        label={runsLabel(row)}
        value={family.runs == null ? "—" : family.runs.toLocaleString()}
      />
      <InlineStat
        className={STAT}
        label="Median time"
        value={family.median_ms == null ? "—" : ms(family.median_ms)}
      />
      {gain != null ? (
        <InlineStat
          className={STAT}
          label="Measured gain"
          value={
            gain >= 0
              ? `${Math.round(gain * 100)}% faster`
              : `${Math.round(-gain * 100)}% slower`
          }
        />
      ) : (
        <InlineStat
          className={STAT}
          label="Last run"
          value={shortDate(family.last_observed_at ?? undefined)}
        />
      )}
    </>
  );
}

/** Suggestion card (frame 51c `advice`): tile, title, scope, status, SQL, three stats, actions. */
function SuggestionCard({
  row,
  primary,
  admin,
  username,
  onOpen,
  onDismiss,
  onSend,
}: {
  row: RecordItem;
  primary: boolean;
  admin: boolean;
  username?: string;
  onOpen: () => void;
  onDismiss: () => void;
  onSend: (recipient: string) => void;
}) {
  const kind = KIND[row.kind ?? ""] ?? { icon: Layers, tone: "slate" as Tone };
  const why =
    row.reason && ["BLOCKED", "INCONCLUSIVE", "FAILED", "REGRESSED", "NO_IMPROVEMENT"].includes(row.state ?? "")
      ? human(row.reason)
      : null;
  const open = groupOf(row.state) === "open";
  const owner = row.scope?.principal;
  const canSend = admin && open && !!owner && owner !== username;
  return (
    <article
      aria-label={suggestionTitle(row)}
      className={cn(
        "flex min-w-0 flex-col gap-2.5 rounded-xl border bg-surface px-4 py-3.5",
        primary ? "border-ring" : "border-border",
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <IconTile icon={kind.icon} tone={kind.tone} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="line-clamp-2 type-body-medium text-foreground sm:truncate">
            {suggestionTitle(row)}
          </h3>
          <p className="truncate type-caption text-muted-foreground">
            {suggestionScope(row) ?? row.id.slice(0, 16)}
          </p>
        </div>
        <SuggestionStatus state={row.state} />
      </div>
      {why ? (
        <p className="type-caption text-ink-secondary">
          Why: {why.charAt(0).toUpperCase()}
          {why.slice(1)}
        </p>
      ) : null}
      {row.family?.canonical ? (
        <SqlBox sql={row.family.canonical} maxLines={6} />
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
        <div className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-2 max-sm:w-full sm:flex sm:flex-wrap">
          <SuggestionStats row={row} />
        </div>
        <div className="hidden flex-1 sm:block" />
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-end">
          {admin && DISMISSABLE.has(row.state ?? "") ? (
            <Button variant="ghost" size="sm" className={TOUCH} onClick={onDismiss}>
              Dismiss
            </Button>
          ) : null}
          {row.sent ? (
            <span className="inline-flex items-center gap-1.5 px-1 type-caption text-muted-foreground">
              <Check aria-hidden="true" className="size-3.5" />
              Sent to {row.sent.recipient}
            </span>
          ) : canSend ? (
            <Button variant="outline" size="sm" className={TOUCH} onClick={() => owner && onSend(owner)}>
              Send to {owner}
            </Button>
          ) : null}
          <Button variant={primary ? "default" : "outline"} size="sm" className={TOUCH} onClick={onOpen}>
            {open ? "Review change" : "View details"}
          </Button>
        </div>
      </div>
    </article>
  );
}

const EMPTY: Record<Group, [string, string]> = {
  open: [
    "No suggestions right now",
    "Autopilot suggests a change once it has seen enough runs of a query. New suggestions appear here.",
  ],
  applied: ["Nothing applied yet", "Changes someone applies appear here with their result."],
  dismissed: ["Nothing dismissed", "Suggestions someone dismisses appear here."],
};

/**
 * The suggestions in one group (Open, Applied or Dismissed). The server
 * filters by state and counts each group, so the counts cover every page.
 */
function Suggestions({
  overview,
  onOpen,
}: {
  overview: UseQueryResult<Overview, Error>;
  onOpen: (id: string) => void;
}) {
  const scope = useScope();
  const [group, setGroup] = useState<Group>("open");
  const [dismiss, setDismiss] = useState<RecordItem | null>(null);
  const [send, setSend] = useState<{ row: RecordItem; recipient: string } | null>(null);
  const query = useInfiniteQuery({
    queryKey: [...scope.key, "suggestions", group],
    queryFn: ({ pageParam, signal }) =>
      autopilot.list("opportunities", pageParam, signal, 25, GROUP_STATES[group]),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: 30000,
    retry: false,
  });
  const shown = query.data?.pages.flatMap((page) => page.items) ?? [];
  const states = overview.data?.opportunity_states;
  const counts = states ? groupCounts(states) : null;
  const [emptyTitle, emptyText] = EMPTY[group];
  return (
    <section aria-label="Suggestions" className="flex min-w-0 flex-col gap-3">
      <SectionHeading
        title="Suggestions"
        count={counts ? counts.open : undefined}
        right={
          <Segmented
            label="Show suggestions"
            value={group}
            onChange={setGroup}
            items={[
              { value: "open", label: "Open", count: counts?.open },
              { value: "applied", label: "Applied", count: counts?.applied },
              { value: "dismissed", label: "Dismissed", count: counts?.dismissed },
            ]}
          />
        }
      />
      {query.isPending ? (
        <div className="rounded-xl border border-border bg-surface">
          <SkeletonRows rows={3} height={96} label="Loading suggestions" />
        </div>
      ) : query.isError ? (
        <Callout
          tone="danger"
          title="Suggestions didn't load"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          }
        >
          {plainError(query.error)}
        </Callout>
      ) : !shown.length ? (
        <LakeEmpty icon={Activity} title={emptyTitle} description={emptyText} />
      ) : (
        <div className="flex min-w-0 flex-col gap-2.5">
          {shown.map((row, index) => (
            <SuggestionCard
              key={row.id}
              row={row}
              primary={group === "open" && index === 0}
              admin={scope.admin}
              username={scope.username}
              onOpen={() => onOpen(row.id)}
              onDismiss={() => setDismiss(row)}
              onSend={(recipient) => setSend({ row, recipient })}
            />
          ))}
        </div>
      )}
      {query.hasNextPage ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? "Loading…" : "Show more suggestions"}
          </Button>
        </div>
      ) : null}
      {dismiss ? (
        <ConfirmOperation
          row={dismiss}
          operation="reject"
          onClose={() => setDismiss(null)}
        />
      ) : null}
      {send ? (
        <ConfirmSend
          row={send.row}
          recipient={send.recipient}
          onClose={() => setSend(null)}
        />
      ) : null}
    </section>
  );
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

export function QueryAutopilot({
  embedded = false,
  suggestion,
}: {
  embedded?: boolean;
  /** A suggestion to open first, e.g. from a notification. */
  suggestion?: string;
} = {}) {
  const scope = useScope();
  const [selected, setSelected] = useState<string | null>(suggestion ?? null);
  const [settings, setSettings] = useState(false);
  const overview = useQuery({
    queryKey: [...scope.key, "overview"],
    queryFn: ({ signal }) => autopilot.overview(signal),
    refetchInterval: 30000,
    retry: false,
  });
  const client = useQueryClient();
  const actions = (
    <>
      <Button
        variant="outline"
        size="icon"
        aria-label="Refresh Autopilot"
        onClick={() => void client.invalidateQueries({ queryKey: scope.key })}
        disabled={overview.isFetching}
      >
        <RefreshCw />
      </Button>
      {scope.admin && overview.data ? (
        <Button variant="outline" onClick={() => setSettings(true)}>
          <Settings2 />
          Policies
        </Button>
      ) : null}
    </>
  );
  const days = overview.data?.policy.observations_days;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {embedded ? null : (
        <MonitoringHeader
          title="Query Autopilot"
          description="Suggested changes from recent queries, with their evidence and results."
          actions={actions}
        />
      )}
      {selected ? (
        <RecordDetail
          key={selected}
          collection="opportunities"
          id={selected}
          backLabel="Back to suggestions"
          onClose={() => setSelected(null)}
        />
      ) : (
        <>
          <Callout tone="info">
            Autopilot studies{" "}
            {days ? `the last ${days} days of queries` : "recent queries"} and
            suggests changes. Nothing is applied until someone with the right
            role reviews and applies it.
          </Callout>
          <Suggestions overview={overview} onOpen={setSelected} />
          <Workload
            overview={overview}
            actions={embedded ? actions : undefined}
          />
        </>
      )}
      {overview.data ? (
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
      ) : null}
    </div>
  );
}

/** The workload figures and records the page showed before the suggestions led it. */
function Workload({
  overview,
  actions,
}: {
  overview: UseQueryResult<Overview, Error>;
  actions?: React.ReactNode;
}) {
  const [view, setView] = useState("overview");
  if (overview.isPending)
    return <SkeletonRows rows={4} label="Loading workload observations" />;
  if (overview.isError)
    return (
      <section aria-label="Workload" className="flex min-w-0 flex-col gap-3">
        <SectionHeading title="Workload" right={actions} />
        <Callout
          tone="danger"
          title="Autopilot is unavailable"
          action={
            <Button variant="outline" size="sm" onClick={() => void overview.refetch()}>
              Try again
            </Button>
          }
        >
          {plainError(overview.error)}
        </Callout>
      </section>
    );
  const data = overview.data;
  return (
    <section aria-label="Workload" className="flex min-w-0 flex-col gap-3 pt-2">
      <Tabs value={view} onValueChange={setView} className="gap-4">
        <SectionHeading
          title="Workload"
          description={
            <span className="inline-flex flex-wrap items-center gap-2">
              <Status value={data.policy.mode} />
              <span>Policy version {data.policy.version}</span>
              <span>
                {data.collection.enabled ? "Collection on" : "Collection paused"}
              </span>
            </span>
          }
          right={actions}
        />
        <div className="min-w-0 overflow-x-auto no-scrollbar">
          <TabsList indicatorVariant="pill" aria-label="Autopilot views" className="w-max">
            {views.map(([id, label]) => {
              const count = id === "overview" ? undefined : data.counts[id];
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
          <OverviewPanel data={data} onView={setView} />
        </TabsContent>
        {views
          .filter(([id]) => id !== "overview")
          .map(([id, label]) => (
            <TabsContent key={id} value={id} className="mt-0">
              <RecordList collection={id as Collection} label={label} />
            </TabsContent>
          ))}
      </Tabs>
    </section>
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
          ["opportunities", "Suggestions"],
          ["experiments", "Experiments"],
        ].map(([key, label]) => ({
          label,
          value: data.counts[key]?.toLocaleString() ?? "—",
        }))}
      />
      <Panel title="Workload evidence" className="gap-3">
        <p className="text-ink-secondary">
          Autopilot compares each query shape in 30-minute windows with up to 14
          days of history. It needs 100 past runs and 20 recent runs before it
          flags a slowdown.
        </p>
        <PropertyList
          keyWidth={180}
          items={[
            {
              label: "Waiting to be saved",
              value: `${data.collection.queued.toLocaleString()} / ${data.collection.capacity.toLocaleString()}`,
            },
            {
              label: "Saved",
              value: data.collection.persisted.toLocaleString(),
            },
            {
              label: "Runs not recorded",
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
        Replaying a query needs a saved sample. Samples expire after{" "}
        {data.policy.payload_hours} hours. Approvals and outcomes stay in
        Activity.
      </p>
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
      <Callout
        tone="danger"
        title={`${label} didn't load`}
        action={
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            Try again
          </Button>
        }
      >
        {plainError(query.error)}
      </Callout>
    );
  if (!query.data.items.length)
    return (
      <LakeEmpty
        icon={Activity}
        title={`No ${label.toLowerCase()} yet`}
        description={
          collection === "families"
            ? "Run queries through LakeSpace to collect workload evidence."
            : "Records appear when Autopilot has enough evidence and its scheduled work runs."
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
  backLabel = "Back to list",
}: {
  collection: Collection;
  id: string;
  onClose: () => void;
  backLabel?: string;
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
    mutationFn: (operation: Operation) =>
      autopilot.mutate(id, operation, query.data?.version ?? 0, operationKey),
    onSuccess: () => {
      setOperationKey(crypto.randomUUID());
      toast.success("Operation recorded");
      void client.invalidateQueries({ queryKey: scope.key });
    },
  });
  const [confirm, setConfirm] = useState<"apply" | "reject" | null>(null);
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
          {backLabel}
        </Button>
      </div>
      {query.isPending ? (
        <SkeletonRows rows={3} label="Loading record" />
      ) : query.isError ? (
        <Callout
          tone="danger"
          title="This record didn't load"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          }
        >
          {plainError(query.error)}
        </Callout>
      ) : (
        row && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="type-title-section text-foreground">
                {collection === "opportunities"
                  ? suggestionTitle(row)
                  : human(row.kind ?? row.detector ?? collection)}
              </h2>
              {collection === "opportunities" ? (
                <SuggestionStatus state={row.state} />
              ) : (
                <Status value={row.state ?? row.availability ?? "observing"} />
              )}
            </div>
            {(row.canonical ?? row.family?.canonical) && (
              <SqlBox sql={(row.canonical ?? row.family?.canonical)!} />
            )}
            {row.family ? (
              <StatsStrip
                items={[
                  {
                    label: runsLabel(row),
                    value: row.family.runs == null ? "—" : row.family.runs.toLocaleString(),
                  },
                  {
                    label: "Median time",
                    value: row.family.median_ms == null ? "—" : ms(row.family.median_ms),
                  },
                  {
                    label: "p95 time",
                    value: row.family.p95_ms == null ? "—" : ms(row.family.p95_ms),
                  },
                  {
                    label: "Last run",
                    value: shortDate(row.family.last_observed_at ?? undefined),
                  },
                ]}
              />
            ) : null}
            {row.sent ? (
              <p className="type-caption text-muted-foreground">
                Sent to {row.sent.recipient} by {row.sent.sent_by} on {shortDate(row.sent.sent_at)}.
              </p>
            ) : null}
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
                          variant={approvalExpired ? "outline" : "default"}
                          disabled={mutation.isPending || approvalExpired}
                          onClick={() => setConfirm("apply")}
                        >
                          Apply validated change
                        </Button>
                      )}
                      {DISMISSABLE.has(row.state ?? "") && (
                        <Button
                          variant="outline"
                          disabled={mutation.isPending}
                          onClick={() => setConfirm("reject")}
                        >
                          Dismiss
                        </Button>
                      )}
                    </div>
                  )}
                  {mutation.isError && (
                    <p role="alert" className="text-status-danger">
                      {plainError(mutation.error)}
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
            {confirm && (
              <ConfirmOperation
                row={row}
                operation={confirm}
                onClose={() => setConfirm(null)}
              />
            )}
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
          <Callout tone="danger" title="Evidence didn't load">
            {plainError(query.error)}
          </Callout>
        ) : !query.data.items.length ? (
          <LakeEmpty
            title="No evidence captured"
            description="No evidence has been captured for this workload yet."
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
        budget: {},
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
              must already have access to it.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {[
                ["Snapshot database", sandbox, setSandbox],
                ["Snapshot provenance", snapshot, setSnapshot],
                ["Execution principal", principal, setPrincipal],
                ["Execution role", role, setRole],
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
