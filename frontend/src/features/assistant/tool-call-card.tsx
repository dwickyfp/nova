import { useRef, useState } from "react";
import {
  ChevronDown,
  CircleCheck,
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
import { cn } from "@/lib/utils";
import type { ToolCallView, ToolCallStatus } from "./types";

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  pending: "Awaiting approval",
  approved: "Approved",
  denied: "Denied",
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** What each step is called for the person; internal names never show. */
const TOOL_LABEL: Record<string, string> = {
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
const TOOL_ICON: Record<string, LucideIcon> = {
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
};

export type ToolCallCardProps = {
  toolCall: ToolCallView;
  /** Present once the card has a server-side id to decide against. */
  toolCallId?: string;
  onDecide?: (decision: ToolCallDecision) => void;
  /** Disables the controls while a decision is in flight. */
  busy?: boolean;
};

export function ToolCallCard({
  toolCall,
  toolCallId,
  onDecide,
  busy,
}: ToolCallCardProps) {
  const [showDetails, setShowDetails] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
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
    TOOL_LABEL[toolCall.tool_name] ?? "Work step";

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
    });
    if (passwordField) passwordField.value = "";
    if (fileField) fileField.value = "";
  };

  const head = STATUS_HEAD[toolCall.status];
  const ToolIcon = TOOL_ICON[toolCall.tool_name] ?? Wrench;
  const quiet = toolCall.status === "denied" || toolCall.status === "cancelled";
  const looksLikeSql = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|GRANT|REVOKE|USE|SHOW|EXPLAIN|TRUNCATE)\b/i.test(
    toolCall.sql_preview,
  );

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
      <div className="flex min-h-[38px] min-w-0 items-center gap-2 ps-2 pe-1.5 py-[3px]">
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
          {toolCall.result_summary ? (
            <span className="truncate type-caption text-muted-foreground">
              {toolCall.result_summary}
            </span>
          ) : null}
        </div>
        {head.badge ? (
          <StatusBadge tone={head.badge}>{STATUS_LABEL[toolCall.status]}</StatusBadge>
        ) : (
          <span className="flex shrink-0 items-center gap-1 type-caption text-muted-foreground">
            {head.icon ? (
              <head.icon
                aria-hidden="true"
                className={cn(
                  "size-[13px] shrink-0",
                  head.tone,
                  toolCall.status === "running" && "animate-spin motion-reduce:animate-none",
                )}
              />
            ) : null}
            {STATUS_LABEL[toolCall.status]}
          </span>
        )}
        {toolCall.status !== "pending" ? (
          <button
            type="button"
            aria-label={`${detailsVisible ? "Hide" : "Show"} ${title} details`}
            aria-expanded={detailsVisible}
            onClick={() => setShowDetails((value) => !value)}
            className="grid size-[22px] shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:size-11"
          >
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3 transition-transform motion-reduce:transition-none",
                detailsVisible && "rotate-180",
              )}
            />
          </button>
        ) : null}
      </div>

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
        </>
      ) : null}

      {toolCall.error ? (
        <p
          role="alert"
          className="border-t border-border bg-status-danger-bg px-2.5 py-2 type-caption text-status-danger"
        >
          {toolCall.error}
        </p>
      ) : null}

      {isDecidable ? (
        <div className="flex flex-col gap-2.5 border-t border-border p-2.5">
          <p className="type-caption text-ink-secondary">
            {toolCall.classification === "read_only"
              ? "Read-only. Runs as your active role."
              : toolCall.classification === "session_change"
                ? "This statement changes your active role and requires approval."
                : "This statement changes data. It is never covered by an always-allow grant."}
          </p>
          {needsPassword ? (
            <label className="flex flex-col gap-1.5 type-caption text-ink-secondary">
              Password for the new user
              <Input
                ref={passwordRef}
                type="password"
                name="neva-new-user-password"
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
  pending: { badge: "warning" },
  denied: { badge: "neutral" },
  approved: { icon: CircleCheck, tone: "text-status-success" },
  running: { icon: LoaderCircle, tone: "text-lake" },
  done: { icon: CircleCheck, tone: "text-status-success" },
  failed: { icon: CircleX, tone: "text-status-danger" },
  cancelled: { icon: CircleStop, tone: "text-muted-foreground" },
};
