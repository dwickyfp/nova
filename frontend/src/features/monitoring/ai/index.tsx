import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Cpu,
  RefreshCw,
} from "lucide-react";
import {
  Line,
  LineChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { UsageExportDialog } from "./export-dialog";
import { Download } from "lucide-react";
import {
  phoneTapIconClass,
  useOwnPhoneHeader,
} from "@/components/layout/phone-header";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  PhoneCallout,
  PhoneCard,
  PhoneKpiGrid,
  PhoneMonitorHeader,
} from "../components/phone-monitor";
import { ApiError } from "@/lib/api-client";
import { readModeToken } from "@/lib/read-token";
import { useAuthStore } from "@/stores/auth-store";
import { useTheme } from "@/context/theme-provider";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { MetricCard } from "@/components/ui/metric-card";
import { cn } from "@/lib/utils";
import {
  Callout,
  InitialsAvatar,
  LakePage,
  SectionHeading,
  SkeletonRows,
  TableCard,
  Toolbar,
  ToolbarSpacer,
} from "../components/lake-kit";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StateBadge } from "@/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  dayLabel,
  fetchAIUsage,
  number,
  reportedTokens,
  sourceLabels,
  usageInsights,
  type AIUsage,
  type UsageFilters,
  type UsageGroup,
} from "./api";

const initialFilters: UsageFilters = {
  days: 7,
  source: "",
  model: "",
  user_name: "",
  offset: 0,
};

/** A card with a Title/Section header (RULES 5: r12, 1 px border, padding 14 16). */
function Panel({
  title,
  description,
  right,
  children,
  className,
}: {
  title: string;
  description?: string;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5",
        className,
      )}
    >
      <div className="flex flex-wrap items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="type-title-section text-foreground">{title}</h2>
          {description && (
            <p className="type-caption text-muted-foreground">{description}</p>
          )}
        </div>
        {right}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

function Filter({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <Select
        value={value || "__all__"}
        onValueChange={(next) => onChange(next === "__all__" ? "" : next)}
      >
        {/* 26 high: these sit in a header or toolbar row of 26 px buttons. */}
        <SelectTrigger
          aria-label={label}
          className="h-[26px] w-full min-w-0 [&>span]:truncate"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const compactNumber = (value: number) =>
  Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);

function TokenTrend({ data }: { data: AIUsage }) {
  const { resolvedTheme } = useTheme();
  const colors = {
    input: readModeToken("--chart-1", resolvedTheme, "currentColor"),
    output: readModeToken("--chart-2", resolvedTheme, "currentColor"),
    text: readModeToken("--muted-foreground", resolvedTheme, "currentColor"),
    border: readModeToken("--border", resolvedTheme, "currentColor"),
  };
  return (
    <Panel
      className="flex-1"
      title="Daily tokens"
      right={
        data.summary.reported_activities === 0 ? undefined : (
          <div className="flex items-center gap-3 type-caption text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-xs"
                style={{ background: colors.input }}
              />
              Input
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-xs"
                style={{ background: colors.output }}
              />
              Output
            </span>
          </div>
        )
      }
    >
      {data.summary.reported_activities === 0 ? (
        <EmptyState
          title="No reported tokens"
          description="These activities did not report token counts."
        />
      ) : (
        <div
          className="h-[170px] min-w-0 max-w-[600px]"
          role="img"
          aria-label="Daily reported input and output tokens. Exact values are available in the daily breakdown below."
        >
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart
              data={data.daily.map((day) => {
                const known = day.reported_activities || !day.activities;
                return {
                  ...day,
                  input: known ? day.input_tokens : null,
                  output: known ? day.output_tokens : null,
                };
              })}
              margin={{ left: 0, right: 4, top: 8, bottom: 0 }}
              accessibilityLayer
            >
              <CartesianGrid vertical={false} stroke={colors.border} />
              <XAxis
                dataKey="date"
                tickFormatter={dayLabel}
                tick={{ fill: colors.text, fontSize: 11 }}
                tickLine={false}
                axisLine={false}
                interval={Math.max(0, Math.ceil(data.daily.length / 4) - 1)}
                minTickGap={24}
              />
              <YAxis hide />
              <Tooltip
                labelFormatter={(label) => dayLabel(String(label))}
                formatter={(value, name) => [
                  number(Number(value)),
                  String(name),
                ]}
                contentStyle={{
                  background: "var(--popover)",
                  color: "var(--popover-foreground)",
                  borderColor: "var(--border)",
                  borderRadius: "10px",
                  fontSize: 11,
                }}
                cursor={{ stroke: colors.border }}
              />
              <Line
                dataKey="input"
                name="Input tokens"
                stroke={colors.input}
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
              <Line
                dataKey="output"
                name="Output tokens"
                stroke={colors.output}
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </Panel>
  );
}

function DailyBreakdown({ data }: { data: AIUsage }) {
  return (
    <details className="group mt-2">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 type-caption-medium text-ink-secondary outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-3 group-open:hidden" />
        <ChevronDown aria-hidden="true" className="hidden size-3 group-open:block" />
        Daily breakdown
      </summary>
      <Table aria-label="Daily token breakdown" className="mt-2">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Date (UTC)</TableHead>
            <TableHead className="text-right">Input</TableHead>
            <TableHead className="text-right">Output</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Activities</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.daily.map((day) => (
            <TableRow key={day.date}>
              <TableCell>{dayLabel(day.date)}</TableCell>
              <TableCell className="text-right tabular-nums">
                {day.reported_activities
                  ? number(day.input_tokens)
                  : day.activities
                    ? "Unavailable"
                    : "0"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {day.reported_activities
                  ? number(day.output_tokens)
                  : day.activities
                    ? "Unavailable"
                    : "0"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {reportedTokens(day)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {number(day.activities)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </details>
  );
}

/** Top 5 names as bars (frame 50 "By model"); each name filters the dashboard. */
function Ranking({
  title,
  rows,
  onSelect,
  label,
  className,
}: {
  title: string;
  rows: UsageGroup[];
  onSelect: (name: string) => void;
  label: string;
  className?: string;
}) {
  const ranked = rows
    .filter((row) => row.name && row.total_tokens > 0)
    .slice(0, 5);
  const max = ranked[0]?.total_tokens || 1;
  return (
    <Panel className={className} title={title}>
      {ranked.length === 0 ? (
        <EmptyState
          title="No attributed token usage"
          description="Nothing in this period reported tokens."
        />
      ) : (
        <ol className="flex flex-col gap-1">
          {ranked.map((row) => (
            <li key={row.name}>
              <button
                type="button"
                aria-label={`Filter by ${label} ${row.name}`}
                onClick={() => onSelect(row.name!)}
                className="flex w-full flex-col gap-1 rounded-md py-1.5 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-foreground",
                      label === "model" ? "type-mono" : "type-body",
                    )}
                  >
                    {row.name}
                  </span>
                  <span className="type-body text-foreground tabular-nums">
                    {compactNumber(row.total_tokens)}
                  </span>
                </span>
                <span className="h-1.5 w-full overflow-hidden rounded-[3px] bg-muted">
                  <span
                    className="block h-full rounded-[3px] bg-chart-1"
                    style={{
                      width: `${Math.max(2, (row.total_tokens / max) * 100)}%`,
                    }}
                  />
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

export function AIUsageDashboard({
  data,
  setFilter,
}: {
  data: AIUsage;
  setFilter: (key: keyof UsageFilters, value: string | number) => void;
}) {
  const { summary } = data;
  const measured = summary.reported_activities > 0;
  const change = data.token_change_percent;
  return (
    <>
      {data.partial && (
        <Callout tone="warning" title="Incomplete history">
          <span>No comparable previous token total</span>. Totals cover the
          available records only. Period comparison is disabled. A source may be
          unavailable or exceed {number(data.source_limit)} records; see data
          coverage below.
        </Callout>
      )}
      <section
        aria-label="Usage totals"
        className="grid min-w-0 gap-3 sm:grid-cols-3"
      >
        <MetricCard
          className="min-w-0 break-words"
          icon={Cpu}
          tone="primary"
          label="Tokens"
          value={
            measured
              ? compactNumber(summary.total_tokens)
              : reportedTokens(summary)
          }
          trend={
            change !== null && measured ? (
              <span className="type-caption text-status-success">
                {change > 0 ? "+" : ""}
                {change}%
                <span className="sr-only"> vs previous {data.days} days</span>
              </span>
            ) : undefined
          }
          hint={
            measured
              ? `Input ${compactNumber(summary.input_tokens)} · output ${compactNumber(summary.output_tokens)}`
              : "No comparable previous token total"
          }
        />
        <MetricCard
          className="min-w-0"
          icon={Activity}
          tone="success"
          label="Activities"
          value={number(summary.activities)}
          hint={`${number(summary.users)} ${summary.users === 1 ? "user" : "users"} · ${number(summary.models)} named ${summary.models === 1 ? "model" : "models"}`}
        />
        <MetricCard
          className="min-w-0"
          icon={CircleCheck}
          tone="success"
          label="Token coverage"
          value={
            summary.coverage_percent === null
              ? "No activity"
              : `${summary.coverage_percent}%`
          }
          hint={`${number(summary.reported_activities)} of ${number(summary.activities)} activities report a total`}
        />
      </section>
      <div className="flex min-w-0 flex-col items-start gap-4 @4xl/ai:flex-row">
        <TokenTrend data={data} />
        <Ranking
          className="w-full @4xl/ai:w-[360px] @4xl/ai:shrink-0"
          title="By model"
          rows={data.models}
          label="model"
          onSelect={(name) => setFilter("model", name)}
        />
      </div>
      <section className="flex min-w-0 flex-col gap-2.5">
        <SectionHeading title="By action" />
        {data.actions.length === 0 ? (
          <EmptyState
            title="No actions in this selection"
            description="Nothing ran in this period."
          />
        ) : (
          <TableCard className="overflow-x-auto">
            <Table aria-label="Token usage by action" className="min-w-[640px]">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="ps-2.5">Action</TableHead>
                  <TableHead className="text-right">Activities</TableHead>
                  <TableHead className="w-[120px] text-right">Input</TableHead>
                  <TableHead className="w-[120px] text-right">Output</TableHead>
                  <TableHead className="w-[120px] text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.actions.map((row) => (
                  <TableRow key={row.name}>
                    <TableCell className="ps-2.5 type-body-medium">
                      {row.name}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {number(row.activities)}
                    </TableCell>
                    {(
                      ["input_tokens", "output_tokens", "total_tokens"] as const
                    ).map((field) => (
                      <TableCell
                        key={field}
                        className="text-right tabular-nums"
                      >
                        {row.activities && !row.reported_activities
                          ? "Unavailable"
                          : compactNumber(row[field])}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableCard>
        )}
      </section>
      <div className="grid min-w-0 items-start gap-4 @4xl/ai:grid-cols-2">
        <Panel
          title="Usage summary"
          description="Calculated from the selected history."
        >
          <DailyBreakdown data={data} />
          <ul className="flex flex-col gap-2 type-body text-foreground">
            {usageInsights(data).map((text) => (
              <li key={text} className="break-words">
                {text}
              </li>
            ))}
          </ul>
          {summary.avg_tokens !== null && (
            <p className="mt-3 border-t border-divider pt-3 type-caption text-muted-foreground">
              Average: {number(summary.avg_tokens)} tokens per activity with a
              reported total.
            </p>
          )}
        </Panel>
        <Ranking
          title="Top users"
          rows={data.users}
          label="user"
          onSelect={(name) => setFilter("user_name", name)}
        />
      </div>
      <section className="flex min-w-0 flex-col gap-2.5">
        <SectionHeading
          title="Activity history"
          description="Most recent first. All timestamps use UTC. Unavailable token counts are excluded from totals."
        />
        <TableCard>
          <div className="overflow-x-auto">
            <Table aria-label="AI activity history" className="min-w-[760px]">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-[150px] ps-2.5">Time (UTC)</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead className="w-[150px]">User</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead className="w-[80px] text-right">Input</TableHead>
                  <TableHead className="w-[80px] text-right">Output</TableHead>
                  <TableHead className="w-[80px] text-right">Total</TableHead>
                  <TableHead className="w-[110px] pe-2.5">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.activities.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="ps-2.5 type-mono text-ink-secondary tabular-nums">
                      {new Date(row.at)
                        .toISOString()
                        .replace("T", " ")
                        .slice(0, 19)}
                    </TableCell>
                    <TableCell>{row.action}</TableCell>
                    <TableCell>
                      <span className="flex min-w-0 items-center gap-2">
                        <InitialsAvatar name={row.user_name || "?"} />
                        <span className="truncate">{row.user_name}</span>
                      </span>
                    </TableCell>
                    <TableCell
                      className={cn(
                        "truncate",
                        row.model
                          ? "type-mono text-ink-secondary"
                          : "text-muted-foreground",
                      )}
                    >
                      {row.model || "Unattributed"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {number(row.input_tokens)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {number(row.output_tokens)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {number(row.total_tokens)}
                    </TableCell>
                    <TableCell className="pe-2.5">
                      {row.status === "recorded" ? (
                        <StateBadge status={row.status} tone="success">
                          Saved turn
                        </StateBadge>
                      ) : (
                        <StateBadge status={row.status} />
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {data.activities.length === 0 && (
            <EmptyState
              title="No activities on this page"
              description="Go back a page or change the filters to see activity."
            />
          )}
          <div className="flex h-9 items-center gap-2 border-t border-border ps-3 pe-2.5">
            <p className="me-auto type-caption text-muted-foreground tabular-nums">
              {data.activities.length
                ? `Showing ${number(data.offset + 1)}–${number(Math.min(data.offset + data.activities.length, data.total))} of ${number(data.total)}`
                : `${number(data.total)} activities in this selection`}
            </p>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Previous"
              disabled={data.offset === 0}
              onClick={() =>
                setFilter("offset", Math.max(0, data.offset - data.limit))
              }
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Next"
              disabled={data.offset + data.limit >= data.total}
              onClick={() => setFilter("offset", data.offset + data.limit)}
            >
              <ChevronRight />
            </Button>
          </div>
        </TableCard>
      </section>
      <Panel
        title="Data coverage and definitions"
        description="Use this dashboard to monitor recorded activity. It is not a billing statement."
      >
        <div className="flex flex-col gap-2 type-body text-ink-secondary">
          <p>
            AI Functions appear as SQL statements. Their token usage and model
            are unavailable because the current SQL execution path does not save
            that metadata. Failed SQL can stop before a provider call.
          </p>
          <p>
            Assistant totals come from retained messages. Deleted history is no
            longer included. Model names reflect the saved turn and may not
            describe every nested call. AI Search embeddings, decision routing,
            and provider connection tests are not independently metered here.
          </p>
          <p>
            The current period includes today so far. Comparison ends at the
            same UTC time in the previous period. Missing usage is not
            estimated, and monetary cost is not calculated.
          </p>
        </div>
        <details className="group mt-3">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 type-caption-medium text-ink-secondary outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden="true" className="size-3 group-open:hidden" />
            <ChevronDown aria-hidden="true" className="hidden size-3 group-open:block" />
            Source availability
          </summary>
          <Table aria-label="AI usage source availability" className="mt-2">
            <TableHeader>
              <TableRow>
                <TableHead>Source</TableHead>
                <TableHead>Period</TableHead>
                <TableHead>History</TableHead>
                <TableHead className="text-right">Activities</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.coverage.map((row) => (
                <TableRow key={`${row.source}-${row.period}`}>
                  <TableCell>{sourceLabels[row.source]}</TableCell>
                  <TableCell>
                    {row.period === "current"
                      ? "This period"
                      : "Previous period"}
                  </TableCell>
                  <TableCell>
                    <StateBadge status={row.status} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.status === "unavailable"
                      ? "Unavailable"
                      : number(row.activities)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-2 type-caption text-muted-foreground">
            Up to {number(data.source_limit)} history records per source and
            period. Source counts are before dashboard filters.
          </p>
        </details>
      </Panel>
    </>
  );
}

function signedPercent(value: number) {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

/** P10b: the AI usage section of the compact Monitor tab. */
function PhoneAIUsage({
  data,
  role,
  problem,
}: {
  data: AIUsage | undefined;
  role: string;
  problem: string | null;
}) {
  const { resolvedTheme } = useTheme();
  const colors = {
    input: readModeToken("--chart-1", resolvedTheme, "currentColor"),
    output: readModeToken("--chart-2", resolvedTheme, "currentColor"),
    border: readModeToken("--border-subtle", resolvedTheme, "currentColor"),
  };
  const period = data
    ? data.days === 1
      ? "today"
      : `last ${data.days} days`
    : null;
  const summary = data?.summary;
  const previous = data?.previous_summary;
  const measured = (summary?.reported_activities ?? 0) > 0;
  const topAction = data?.actions[0];
  const models = (data?.models ?? []).filter((model) => model.name).slice(0, 3);
  const largest = Math.max(1, ...models.map((model) => model.total_tokens));
  const ticks = data
    ? [0, Math.floor((data.daily.length - 1) / 2), data.daily.length - 1]
    : [];
  return (
    <div className="flex flex-col gap-3">
      <PhoneMonitorHeader
        active="AI usage"
        subtitle={[role, period].filter(Boolean).join(" · ")}
        actions={
          data ? (
            <UsageExportDialog
              data={data}
              trigger={
                <button
                  type="button"
                  aria-label="Export token use"
                  className={phoneTapIconClass}
                >
                  <Download aria-hidden="true" />
                </button>
              }
            />
          ) : null
        }
      />
      {problem ? <PhoneCallout tone="danger">{problem}</PhoneCallout> : null}
      {summary && data ? (
        <>
          <PhoneKpiGrid
            label="Usage totals"
            items={[
              {
                label: "Tokens",
                value: measured ? compactNumber(summary.total_tokens) : "—",
                delta:
                  data.token_change_percent !== null && measured
                    ? signedPercent(data.token_change_percent)
                    : undefined,
                note: measured
                  ? `in ${compactNumber(summary.input_tokens)} · out ${compactNumber(summary.output_tokens)}`
                  : "no reported tokens",
              },
              {
                label: "Activities",
                value: number(summary.activities),
                delta: previous?.activities
                  ? signedPercent(
                      ((summary.activities - previous.activities) /
                        previous.activities) *
                        100,
                    )
                  : undefined,
                note: `${number(summary.users)} ${summary.users === 1 ? "user" : "users"}`,
              },
              {
                label: "Token coverage",
                value:
                  summary.coverage_percent === null
                    ? "—"
                    : `${summary.coverage_percent}%`,
                delta:
                  summary.coverage_percent !== null &&
                  previous?.coverage_percent != null
                    ? signedPercent(
                        summary.coverage_percent - previous.coverage_percent,
                      )
                    : undefined,
                note: "of activities",
              },
              {
                label: "Top action",
                value: topAction?.name ?? "—",
                note: topAction
                  ? `${compactNumber(topAction.total_tokens)} tokens`
                  : "no activity",
              },
            ]}
          />
          <PhoneCard title="Daily tokens" sub="Input and output">
            <div className="flex items-center gap-3 text-[12px] leading-4 text-ink-secondary">
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="size-2 rounded-[2px]"
                  style={{ background: colors.input }}
                />
                Input
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="size-2 rounded-[2px]"
                  style={{ background: colors.output }}
                />
                Output
              </span>
            </div>
            <div
              role="img"
              aria-label="Daily reported input and output tokens"
              className="flex flex-col gap-[3px]"
            >
              <div className="h-24 min-w-0">
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <LineChart
                    data={data.daily}
                    margin={{ left: 0, right: 0, top: 0, bottom: 0 }}
                  >
                    <CartesianGrid
                      vertical={false}
                      stroke={colors.border}
                      horizontalCoordinatesGenerator={() => [0.5, 32, 64, 95.5]}
                    />
                    <XAxis dataKey="date" hide />
                    <YAxis hide domain={[0, (top: number) => top * 1.1]} />
                    <Line
                      dataKey="input_tokens"
                      stroke={colors.input}
                      strokeWidth={1.5}
                      dot={false}
                      isAnimationActive={false}
                    />
                    <Line
                      dataKey="output_tokens"
                      stroke={colors.output}
                      strokeWidth={1.5}
                      dot={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
              <div
                aria-hidden="true"
                className="flex justify-between text-[11px] leading-4 text-muted-foreground"
              >
                {ticks.map((index) => (
                  <span key={index}>
                    {dayLabel(data.daily[index]?.date ?? "")}
                  </span>
                ))}
              </div>
            </div>
          </PhoneCard>
          {models.length ? (
            <PhoneCard title="By model">
              <ul className="flex flex-col gap-3">
                {models.map((model) => (
                  <li key={model.name} className="flex flex-col gap-1">
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate type-mono text-foreground">
                        {model.name}
                      </span>
                      <span className="text-[14px] leading-5 font-medium text-foreground tabular-nums">
                        {compactNumber(model.total_tokens)}
                      </span>
                    </span>
                    <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <span
                        className="block h-full rounded-full bg-chart-1"
                        style={{
                          width: `${(model.total_tokens / largest) * 100}%`,
                        }}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </PhoneCard>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function MonitoringAI() {
  useOwnPhoneHeader();
  const compact = useIsMobile();
  const [filters, setFilters] = useState<UsageFilters>(initialFilters);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const user = useAuthStore((state) => state.auth.user);
  const query = useQuery({
    queryKey: [
      "monitoring",
      "ai",
      user?.username,
      user?.activeRole,
      user?.securityContextVersion,
      filters,
    ],
    queryFn: ({ signal }) => fetchAIUsage(filters, signal),
    // The key is scoped to the signed-in identity. Before `/auth/me` answers
    // the user is null, and a fetch then would be repeated once it arrives.
    enabled: Boolean(user),
    staleTime: 30_000,
    refetchInterval: autoRefresh ? 60_000 : false,
    retry: false,
  });
  const data = query.data;
  const restricted =
    query.error instanceof ApiError && query.error.status === 403;
  const setFilter = (key: keyof UsageFilters, value: string | number) => {
    setFilters((current) => ({
      ...current,
      [key]: value,
      offset: key === "offset" ? Number(value) : 0,
    }));
  };
  const filtered = Boolean(
    filters.source || filters.model || filters.user_name,
  );
  return (
    <LakePage
      headerClassName="max-sm:hidden"
      bodyClassName="max-sm:gap-3 max-sm:pt-3!"
      title="AI Monitoring"
      description="Token use by model, action and person."
      actions={
        <>
          <Filter
            className="w-full sm:w-[140px]"
            label="Period"
            value={String(filters.days)}
            onChange={(value) => setFilter("days", Number(value))}
            options={[
              { value: "1", label: "Today" },
              { value: "7", label: "Last 7 days" },
              { value: "14", label: "Last 14 days" },
              { value: "30", label: "Last 30 days" },
            ]}
          />
          {data && <UsageExportDialog data={data} />}
        </>
      }
    >
      {compact ? (
        <PhoneAIUsage
          data={restricted ? undefined : data}
          role={user?.activeRole ?? ""}
          problem={
            restricted
              ? "Switch to an administrator role to view usage across users."
              : query.isError
                ? "Could not load AI usage. Retry in a moment."
                : null
          }
        />
      ) : (
        <div
          className="@container/ai flex min-w-0 flex-col gap-4"
          aria-busy={query.isFetching}
        >
          {/* Filters lead the page they filter. */}
          <Toolbar>
            <Filter
              className="w-[calc(50%-4px)] sm:w-[150px]"
              label="Source"
              value={filters.source}
              onChange={(value) => setFilter("source", value)}
              options={[
                { value: "__all__", label: "All sources" },
                ...Object.entries(sourceLabels).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
            <Filter
              className="w-[calc(50%-4px)] sm:w-[160px]"
              label="Model"
              value={filters.model}
              onChange={(value) => setFilter("model", value)}
              options={[
                { value: "__all__", label: "All models" },
                ...Array.from(
                  new Set([
                    ...(data?.filters.models ?? []),
                    ...(filters.model ? [filters.model] : []),
                  ]),
                ).map((value) => ({ value, label: value })),
              ]}
            />
            <Filter
              className="w-[calc(50%-4px)] sm:w-[140px]"
              label="User"
              value={filters.user_name}
              onChange={(value) => setFilter("user_name", value)}
              options={[
                { value: "__all__", label: "All users" },
                ...Array.from(
                  new Set([
                    ...(data?.filters.users ?? []),
                    ...(filters.user_name ? [filters.user_name] : []),
                  ]),
                ).map((value) => ({ value, label: value })),
              ]}
            />
            {filtered && (
              <Button
                variant="ghost"
                onClick={() =>
                  setFilters({ ...initialFilters, days: filters.days })
                }
              >
                Clear filters
              </Button>
            )}
            <ToolbarSpacer />
            <Button
              variant="outline"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn(query.isFetching && "animate-spin")}
              />
              {query.isFetching ? "Refreshing" : "Refresh"}
            </Button>

            <p className="type-caption text-muted-foreground">
              {data
                ? `${dayLabel(data.start)} to ${dayLabel(data.end)} · UTC · Updated ${new Date(data.end).toISOString().slice(11, 19)}`
                : "Dates and times use UTC"}
            </p>
            <Button
              variant="ghost"
              aria-pressed={autoRefresh}
              onClick={() => setAutoRefresh((value) => !value)}
            >
              Auto-refresh: {autoRefresh ? "on (60s)" : "off"}
            </Button>
          </Toolbar>
          {query.isPending && (
            <SkeletonRows rows={6} label="Loading AI usage history" />
          )}
          {query.isError && (
            <EmptyState
              variant="error"
              title={
                restricted
                  ? "Administrator access required"
                  : "Could not load AI usage"
              }
              description={
                restricted
                  ? "Switch to an administrator role to view usage across users."
                  : data
                    ? "The last refresh failed. The dashboard below shows the previous snapshot."
                    : "Usage history is temporarily unavailable. Retry to load the dashboard."
              }
              action={
                !restricted && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void query.refetch()}
                  >
                    Retry
                  </Button>
                )
              }
            />
          )}
          {data && !restricted && (
            <>
              {data.total === 0 && (
                <EmptyState
                  icon={Activity}
                  title={
                    data.partial
                      ? "No activity in the available records"
                      : "No AI activity in this selection"
                  }
                  description={
                    filtered
                      ? "Clear the filters or choose a longer period."
                      : "Astro chats and AI functions in SQL show here once they run."
                  }
                />
              )}
              {/* With nothing recorded, the one empty state above stands for the
                  whole page instead of a row of zero cards and empty panels. */}
              {(data.total > 0 || data.partial) && (
                <AIUsageDashboard data={data} setFilter={setFilter} />
              )}
            </>
          )}
        </div>
      )}
    </LakePage>
  );
}
