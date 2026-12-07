import { useRef, useState } from "react";
import {
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleStop,
  CircleX,
  ChartLine,
  LoaderCircle,
  Search,
  ShieldCheck,
  Terminal,
  UserCog,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import hljs from "highlight.js/lib/core";
import sqlLanguage from "highlight.js/lib/languages/sql";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import type { TableBlock, ToolCallView, ToolCallStatus } from "./types";
import { AstroResultGrid } from "./astro-result-grid";
import { formatSeconds, useTicker } from "./thinking-block";
import { useIsMobile } from "@/hooks/use-mobile";
import { PhoneToolCard } from "./phone-tool-card";

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  queued: "Queued",
  pending: "Awaiting approval",
  approved: "Approved",
  denied: "Denied",
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** What each step is called for the person; internal names never show. */
export const TOOL_LABEL: Record<string, string> = {
  query_execute: "Run query",
  semantic_query: "Query data",
  list_semantic_views: "List business views",
  search_knowledge: "Check guidance",
  load_skill: "Read a guide",
  catalog_search: "Look up the data catalog",
  validate_sql: "Check the SQL",
  inspect_query_error: "Read the query error",
  verify_query_repair: "Check the fixed query",
  inspect_agent_configuration: "Read agent settings",
  call_ui_operation: "Apply action",
  invoke_client_capability: "Update this page",
  data_to_chart: "Draw a chart",
  query_mutate: "Change data",
  compute_metrics: "Calculate",
  ml_execute: "Run a model",
  ai_search: "Search records",
  semantic_view_query: "Query a business view",
  feature_lookup: "Look up features",
  inspect_role_access: "Check role access",
  grant_role_access: "Grant role access",
  provision_user: "Create a user",
  create_semantic_view: "Create a business view",
  create_agent: "Create an agent",
  web_search: "Search the web",
  ontology_resolve: "Look up business terms",
  ontology_explain: "Explain a business term",
  knowledge_propose: "Suggest a definition change",
  ontology_status: "Check definition updates",
  knowledge_withdraw: "Withdraw a definition suggestion",
};

if (!hljs.getLanguage("sql")) hljs.registerLanguage("sql", sqlLanguage);

/** The tile icon for each kind of step (A3). */
export const TOOL_ICON: Record<string, LucideIcon> = {
  query_execute: Terminal,
  semantic_query: Terminal,
  semantic_view_query: Terminal,
  query_mutate: Terminal,
  validate_sql: ShieldCheck,
  verify_query_repair: ShieldCheck,
  catalog_search: Search,
  search_knowledge: Search,
  ai_search: Search,
  web_search: Search,
  data_to_chart: ChartLine,
  inspect_role_access: UserCog,
  grant_role_access: UserCog,
  provision_user: UserCog,
};

export type ToolCallDecision = {
  toolCallId: string;
  decision: "approve" | "deny";
  secureInput?: { password: string };
  uploadFile?: File;
  /** A3b: "Always allow read-only queries in this conversation" was ticked. */
  alwaysAllowReadOnly?: boolean;
  /** P9: "Allow for this chat", for the sources this read-only call reads. */
  forChat?: boolean;
};

export type ToolCallCardProps = {
  toolCall: ToolCallView;
  /** Present once the card has a server-side id to decide against. */
  toolCallId?: string;
  onDecide?: (decision: ToolCallDecision) => void;
  /** Disables the controls while a decision is in flight. */
  busy?: boolean;
  /** The panel's clock for this call (ms since epoch); absent on a restored card. */
  startedAt?: number;
  endedAt?: number;
  /** The latest progress line of a running call. */
  progress?: string;
  /** The rows this call returned, shown as Output when the card is opened. */
  output?: TableBlock;
  /** The active role and where the call runs ("default_catalog.sales_db"). */
  role?: string | null;
  runsOn?: string | null;
  /** Stops the turn this call belongs to. */
  onStop?: () => void;
  /** Astro ran this failed call again (A3b), with the new call's reason when it gave one. */
  retried?: { purpose?: string };
};

/** The query tools whose card names the table and the role it runs as. */
const QUERY_TOOLS = new Set(["query_execute", "query_mutate", "semantic_query", "semantic_view_query"]);

/** The first table a statement reads, e.g. "sales_db.orders". */
export function sqlTarget(sql: string): string | null {
  const match = sql.match(/\b(?:FROM|INTO|UPDATE|TABLE)\s+([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*){0,2})/i);
  return match?.[1] ?? null;
}

/** "sales_db.orders · as ANALYST": what a call touches and as whom (RULES §10d). */
export function toolTarget(toolCall: ToolCallView, role?: string | null): string | null {
  if (QUERY_TOOLS.has(toolCall.tool_name)) {
    const table = sqlTarget(toolCall.sql_preview);
    if (!table) return toolCall.sql_preview.trim().split("\n")[0]?.slice(0, 80) || toolCall.purpose || null;
    const extra =
      toolCall.status === "pending"
        ? toolCall.purpose
        : toolCall.status === "failed"
          ? null
          : role
            ? `as ${role}`
            : null;
    return [table, extra].filter(Boolean).join(" · ");
  }
  return toolCall.result_summary || toolCall.purpose || null;
}

const SCALE: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };
/** The share done from "Scanning 1.2M of 3.1M rows", or null when the line has no "x of y". */
export function progressShare(text: string | undefined): number | null {
  const match = text?.match(/([\d.,]+)\s*([KMB])?\s+of\s+([\d.,]+)\s*([KMB])?/i);
  if (!match) return null;
  const value = (n: string, unit?: string) => Number(n.replace(/,/g, "")) * (unit ? SCALE[unit.toUpperCase()] : 1);
  const done = value(match[1], match[2]);
  const total = value(match[3], match[4]);
  return total > 0 ? Math.min(1, Math.max(0, done / total)) : null;
}

/**
 * One step of a run. A phone draws the P8 card and asks for approval in the
 * P9 sheet; a step that needs a password or a file keeps the full card.
 */
export function ToolCallCard(props: ToolCallCardProps) {
  const phone = useIsMobile();
  const secureInput =
    props.toolCall.tool_name === "provision_user" || props.toolCall.tool_name === "call_ui_operation";
  return phone && !secureInput ? <PhoneToolCard {...props} /> : <WorkStepCard {...props} />;
}

function WorkStepCard({
  toolCall,
  toolCallId,
  onDecide,
  busy,
  startedAt,
  endedAt,
  progress,
  output,
  role,
  runsOn,
  onStop,
  retried,
}: ToolCallCardProps) {
  const [showDetails, setShowDetails] = useState(false);
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const running = toolCall.status === "running" || toolCall.status === "approved";
  const now = useTicker(running && startedAt !== undefined);
  const needsPassword = toolCall.tool_name === "provision_user";
  const needsFile =
    toolCall.tool_name === "call_ui_operation" &&
    (/^POST \/api\/v1\/stages\/[^/\n]+\/files\n/.test(toolCall.sql_preview) ||
      /^POST \/api\/v1\/explorer\/databases\/[^/\n]+\/stages\/[^/\n]+\/files\n/.test(
        toolCall.sql_preview,
      ));
  const isDecidable =
    toolCall.status === "pending" && Boolean(onDecide && toolCallId);
  const detailsVisible = toolCall.status === "pending" || showDetails;
  const title =
    toolCall.classification === "session_change"
      ? "Change role"
      : TOOL_LABEL[toolCall.tool_name] ?? toolCall.display_name ?? "Work step";

  const decide = (decision: "approve" | "deny") => {
    if (!toolCallId) return;
    const passwordField = passwordRef.current;
    const fileField = fileRef.current;
    if (
      decision === "approve" &&
      needsPassword &&
      !passwordField?.reportValidity()
    ) {
      return;
    }
    if (decision === "approve" && needsFile && !fileField?.reportValidity()) {
      return;
    }
    const uploadFile = fileField?.files?.[0];
    if (
      decision === "approve" &&
      needsFile &&
      uploadFile &&
      uploadFile.size > 256 * 1024 * 1024
    ) {
      fileField.setCustomValidity("Choose a file smaller than 256 MB");
      fileField.reportValidity();
      return;
    }
    onDecide?.({
      toolCallId,
      decision,
      ...(decision === "approve" && needsPassword && passwordField
        ? { secureInput: { password: passwordField.value } }
        : {}),
      ...(decision === "approve" && needsFile && uploadFile
        ? { uploadFile }
        : {}),
      ...(decision === "approve" && alwaysAllow && toolCall.classification === "read_only"
        ? { alwaysAllowReadOnly: true }
        : {}),
    });
    if (passwordField) passwordField.value = "";
    if (fileField) fileField.value = "";
  };

  const head = STATUS_HEAD[toolCall.status];
  const ToolIcon =
    toolCall.classification === "session_change" ? UserCog : TOOL_ICON[toolCall.tool_name] ?? Wrench;
  const quiet = toolCall.status === "denied" || toolCall.status === "cancelled";
  const looksLikeSql = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|GRANT|REVOKE|USE|SHOW|EXPLAIN|TRUNCATE)\b/i.test(
    toolCall.sql_preview,
  );
  const target = toolTarget(toolCall, role);
  const elapsed =
    startedAt !== undefined ? formatSeconds((endedAt ?? now) - startedAt) : null;
  const time = running && elapsed ? elapsed.replace(/\.\d s$/, " s") : elapsed;
  const share = running ? progressShare(progress) : null;
  const rows = output?.rows.length ?? 0;
  const outputMeta = output
    ? [`${rows} row${rows === 1 ? "" : "s"}`, elapsed].filter(Boolean).join(" · ")
    : null;
  const runsAs = role
    ? `Runs as ${role}${runsOn ? ` on ${runsOn}` : ""}.`
    : "Runs as your active role.";

  return (
    // A3: one card per call. Radius 10; amber edge while it waits for
    // approval, red when it failed.
    <div
      data-slot="tool-call-card"
      data-classification={toolCall.classification}
      data-status={toolCall.status}
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border bg-surface",
        toolCall.status === "pending"
          ? "border-status-warning"
          : toolCall.status === "failed"
            ? "border-status-danger"
            : "border-border",
      )}
    >
      <div className="flex min-h-[38px] min-w-0 items-center gap-2 ps-2 pe-2.5">
        <span
          aria-hidden="true"
          className="grid size-[22px] shrink-0 place-items-center rounded-sm bg-subtle text-ink-secondary"
        >
          <ToolIcon className="size-3" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className={cn(
              "truncate type-body-medium",
              quiet ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {title}
          </span>
          {target ? (
            <span className="truncate type-caption text-muted-foreground">
              {target}
            </span>
          ) : null}
        </div>
        {head.badge ? (
          <StatusBadge tone={head.badge}>{STATUS_LABEL[toolCall.status]}</StatusBadge>
        ) : (
          <span className="flex shrink-0 items-center gap-1.5 type-caption text-muted-foreground tabular-nums">
            {head.icon ? (
              <head.icon
                aria-hidden="true"
                className={cn(
                  "size-[13px] shrink-0",
                  head.tone,
                  running && "animate-spin motion-reduce:animate-none",
                )}
              />
            ) : null}
            <span>{time ?? STATUS_LABEL[toolCall.status]}</span>
            {time ? <span className="sr-only">{STATUS_LABEL[toolCall.status]}</span> : null}
          </span>
        )}
        {running && onStop ? (
          <button
            type="button"
            aria-label={`Stop ${title}`}
            onClick={onStop}
            className="grid size-[22px] shrink-0 place-items-center rounded-sm border border-border hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:size-11"
          >
            <span aria-hidden="true" className="size-2 rounded-[2px] bg-ink-secondary" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`${detailsVisible ? "Hide" : "Show"} ${title} details`}
          aria-expanded={detailsVisible}
          disabled={toolCall.status === "pending"}
          onClick={() => setShowDetails((value) => !value)}
          className="-me-1 grid size-[22px] shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:hover:bg-transparent max-sm:size-11"
        >
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3 transition-transform motion-reduce:transition-none",
              detailsVisible && "rotate-180",
            )}
          />
        </button>
      </div>

      {running && progress ? (
        <div className="flex flex-col gap-1.5 pe-2.5 pb-2.5 ps-[38px]">
          <div
            role="progressbar"
            aria-label={`${title} progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={share === null ? undefined : Math.round(share * 100)}
            className="h-1 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={cn("h-full rounded-full bg-lake", share === null && "w-1/3 animate-pulse motion-reduce:animate-none")}
              style={share === null ? undefined : { width: `${share * 100}%` }}
            />
          </div>
          <p className="type-caption text-muted-foreground">{progress}</p>
        </div>
      ) : null}

      {detailsVisible ? (
        <>
          <div className="flex h-[22px] items-center gap-1.5 border-t border-border px-2.5">
            <span className="flex-1 type-caption-medium text-muted-foreground">Input</span>
            {looksLikeSql ? (
              <span className="type-caption text-muted-foreground">SQL</span>
            ) : null}
          </div>
          <pre className="max-h-48 overflow-auto bg-subtle px-3 py-1.5 font-mono text-[11px] leading-[18px] whitespace-pre-wrap break-words text-foreground">
            {looksLikeSql ? (
              <code
                className="hljs font-mono"
                // highlight.js escapes the preview; only its own spans are added.
                dangerouslySetInnerHTML={{
                  __html: hljs.highlight(toolCall.sql_preview, { language: "sql" }).value,
                }}
              />
            ) : (
              toolCall.sql_preview
            )}
          </pre>
          {output ? (
            <>
              <div className="flex h-[22px] items-center gap-1.5 border-t border-border px-2.5">
                <span className="flex-1 type-caption-medium text-muted-foreground">Output</span>
                <span className="type-caption text-muted-foreground tabular-nums">{outputMeta}</span>
              </div>
              <AstroResultGrid columns={output.columns} rows={output.rows.slice(0, 20)} label={`${title} output`} />
            </>
          ) : toolCall.result_summary && !running && toolCall.status !== "pending" ? (
            <>
              <div className="flex h-[22px] items-center border-t border-border px-2.5">
                <span className="type-caption-medium text-muted-foreground">Output</span>
              </div>
              <p className="px-2.5 pb-2 type-caption text-ink-secondary">{toolCall.result_summary}</p>
            </>
          ) : null}
        </>
      ) : null}

      {toolCall.error || (retried && toolCall.status === "failed") ? (
        <div className="flex flex-col gap-1 border-t border-border bg-status-danger-bg px-2.5 py-2">
          {toolCall.error ? (
            <p role="alert" className="type-caption text-status-danger">
              {toolCall.error}
            </p>
          ) : null}
          {retried ? (
            <p className="type-caption text-ink-secondary">
              {retried.purpose
                ? `Astro retried with ${retried.purpose.replace(/\.$/, "")}.`
                : "Astro retried this step."}
            </p>
          ) : null}
        </div>
      ) : null}

      {isDecidable ? (
        <div className="flex flex-col gap-2.5 border-t border-border p-2.5">
          <p className="type-caption text-ink-secondary">
            {toolCall.classification === "read_only"
              ? `Read-only. ${runsAs}`
              : toolCall.classification === "session_change"
                ? "This statement changes your active role and requires approval."
                : "This statement changes data. It always asks before it runs."}
          </p>
          {toolCall.classification === "read_only" ? (
            <label className="flex min-h-4 items-center gap-2 type-caption text-ink-secondary max-sm:min-h-11">
              <Checkbox
                checked={alwaysAllow}
                disabled={busy}
                onCheckedChange={(value) => setAlwaysAllow(value === true)}
              />
              Always allow read-only queries in this conversation
            </label>
          ) : null}
          {needsPassword ? (
            <label className="flex flex-col gap-1.5 type-caption text-ink-secondary">
              Password for the new user
              <Input
                ref={passwordRef}
                type="password"
                name="astro-new-user-password"
                autoComplete="new-password"
                required
                disabled={busy}
              />
            </label>
          ) : null}
          {needsFile ? (
            <label className="flex flex-col gap-1.5 type-caption text-ink-secondary">
              File to upload
              <Input
                ref={fileRef}
                type="file"
                required
                disabled={busy}
                onChange={(event) => event.currentTarget.setCustomValidity("")}
              />
            </label>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="max-sm:h-11"
              disabled={busy}
              onClick={() => decide("deny")}
            >
              Deny
            </Button>
            <Button
              type="button"
              size="sm"
              className="max-sm:h-11"
              disabled={busy}
              onClick={() => decide("approve")}
            >
              Allow
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The head's right side per status (A3, A8 tool call states). */
const STATUS_HEAD: Record<
  ToolCallStatus,
  { icon?: LucideIcon; tone?: string; badge?: "warning" | "neutral" }
> = {
  queued: { icon: CircleDashed, tone: "text-disabled" },
  pending: { badge: "warning" },
  denied: { badge: "neutral" },
  approved: { icon: LoaderCircle, tone: "text-lake" },
  running: { icon: LoaderCircle, tone: "text-lake" },
  done: { icon: CircleCheck, tone: "text-status-success" },
  failed: { icon: CircleX, tone: "text-status-danger" },
  cancelled: { icon: CircleStop, tone: "text-muted-foreground" },
};
