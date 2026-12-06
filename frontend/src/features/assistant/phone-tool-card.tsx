import { useEffect, useState } from "react";
import {
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  Database,
  LoaderCircle,
  Square,
  TriangleAlert,
  UserCog,
  Wrench,
  X,
} from "lucide-react";
import hljs from "highlight.js/lib/core";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { formatSeconds, useTicker } from "./thinking-block";
import {
  TOOL_ICON,
  TOOL_LABEL,
  progressShare,
  toolTarget,
  type ToolCallCardProps,
} from "./tool-call-card";

/** On a phone a query step is "Query data", whichever query tool ran it (P8). */
const PHONE_QUERY_TOOLS = new Set(["query_execute", "semantic_query"]);
/** P8: a Semantic View read names the view, not the SQL behind it. */
const VIEW_READ = "semantic_view_query";

/** P8: the status at the end of a phone card, as an icon and a word. */
const PHONE_STATUS = {
  queued: { Icon: Clock, tone: "text-muted-foreground", label: "Queued" },
  running: { Icon: LoaderCircle, tone: "text-lake animate-spin motion-reduce:animate-none", label: "Running" },
  approved: { Icon: LoaderCircle, tone: "text-lake animate-spin motion-reduce:animate-none", label: "Running" },
  done: { Icon: CircleCheck, tone: "text-status-success", label: "Done" },
  failed: { Icon: CircleX, tone: "text-status-danger", label: "Failed" },
  pending: { Icon: TriangleAlert, tone: "text-status-warning", label: "Needs approval" },
  denied: { Icon: CircleSlash, tone: "text-muted-foreground", label: "Denied" },
  cancelled: { Icon: CircleSlash, tone: "text-muted-foreground", label: "Cancelled" },
} as const;

/** The tables a statement reads, counted for the approval sheet ("reads 1 table"). */
function tablesRead(sql: string): number {
  const names = new Set<string>();
  for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([`\w][`\w.]*)/gi)) names.add(match[1].toLowerCase());
  return names.size;
}

/**
 * A step on a phone (P8): one row with the tool, what it touched and its
 * status; a running step adds its progress and Stop, a failed one says why.
 * A step that waits for approval opens the approval sheet (P9).
 */
export function PhoneToolCard({
  toolCall,
  toolCallId,
  onDecide,
  busy,
  startedAt,
  endedAt,
  progress,
  role,
  onStop,
  retried,
}: ToolCallCardProps) {
  const running = toolCall.status === "running" || toolCall.status === "approved";
  const now = useTicker(running && startedAt !== undefined);
  const decidable = toolCall.status === "pending" && Boolean(onDecide && toolCallId);
  const [sheetOpen, setSheetOpen] = useState(decidable);
  useEffect(() => {
    if (decidable) setSheetOpen(true);
  }, [decidable]);

  const query = PHONE_QUERY_TOOLS.has(toolCall.tool_name);
  const title =
    toolCall.classification === "session_change"
      ? "Change role"
      : query
        ? "Query data"
        : toolCall.tool_name === VIEW_READ
          ? "Read semantic view"
          : TOOL_LABEL[toolCall.tool_name] ?? toolCall.display_name ?? "Work step";
  const Icon =
    toolCall.classification === "session_change"
      ? UserCog
      : query || toolCall.tool_name === VIEW_READ
        ? Database
        : TOOL_ICON[toolCall.tool_name] ?? Wrench;
  // P8: what it touched, why ("Q2 and Q3") and, where SQL runs, as which role.
  const touched = toolTarget(toolCall, null);
  const why = toolCall.purpose && toolCall.purpose !== touched && toolCall.status !== "pending" ? toolCall.purpose : null;
  const target = [
    touched,
    why,
    role && toolCall.sql_preview.trim() ? `as ${role}` : null,
  ].filter(Boolean).join(" · ");
  const status = PHONE_STATUS[toolCall.status];
  const elapsed = startedAt !== undefined ? formatSeconds((endedAt ?? now) - startedAt) : null;
  const time = running && elapsed ? elapsed.replace(/\.\d s$/, " s") : elapsed;
  const share = running ? progressShare(progress) : null;
  const statusText =
    time && toolCall.status !== "pending" && toolCall.status !== "queued" && toolCall.status !== "denied"
      ? `${status.label} · ${time}`
      : status.label;

  const head = (
    <div className="flex min-w-0 items-center gap-2.5">
      <Icon aria-hidden="true" className="size-[18px] shrink-0 text-ink-secondary" />
      <div className="flex min-w-0 flex-1 flex-col text-start">
        <span className="truncate text-[14px] leading-5 font-medium text-foreground">{title}</span>
        {target ? <span className="truncate type-caption text-muted-foreground">{target}</span> : null}
      </div>
      <span className="flex shrink-0 items-center gap-1 type-caption text-ink-secondary tabular-nums">
        <status.Icon aria-hidden="true" className={cn("size-4", status.tone)} />
        {statusText}
      </span>
    </div>
  );

  return (
    <div
      data-slot="tool-call-card"
      data-status={toolCall.status}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-xl border bg-surface px-3 py-2.5",
        toolCall.status === "pending" ? "border-status-warning" : "border-border",
      )}
    >
      {decidable ? (
        <button
          type="button"
          className="min-w-0 rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          aria-label={`${title}: review the approval`}
          onClick={() => setSheetOpen(true)}
        >
          {head}
        </button>
      ) : (
        head
      )}
      {running && onStop ? (
        <div className="flex items-center gap-2">
          <div
            role="progressbar"
            aria-label={`${title} progress`}
            aria-valuenow={share === null ? undefined : Math.round(share * 100)}
            className="h-1 flex-1 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={cn("h-full rounded-full bg-lake", share === null && "w-1/2 animate-pulse motion-reduce:animate-none")}
              style={share === null ? undefined : { width: `${share * 100}%` }}
            />
          </div>
          <Button type="button" variant="outline" className="h-11 gap-2 px-4" onClick={onStop}>
            <Square aria-hidden="true" className="size-[18px]" />
            Stop
          </Button>
        </div>
      ) : null}
      {toolCall.error ? (
        <p role="alert" className="type-caption text-status-danger">{toolCall.error}</p>
      ) : null}
      {retried && toolCall.status === "failed" ? (
        <p className="type-caption text-ink-secondary">
          {retried.purpose
            ? `Astro retried with ${retried.purpose.replace(/\.$/, "")}.`
            : "Astro retried this step."}
        </p>
      ) : null}
      {decidable && toolCallId ? (
        <PhoneApprovalSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title={title}
          toolCall={toolCall}
          role={role}
          busy={busy}
          onDecide={(decision, forChat) => {
            setSheetOpen(false);
            onDecide?.({ toolCallId, decision, ...(forChat ? { forChat: true } : {}) });
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * P9: an approval on a phone is a bottom sheet with full-width buttons.
 * "Allow for this chat" is offered only when the server says what it would
 * cover (a read-only call it could scope, under the admin's tool policy);
 * a change to data asks every time.
 */
function PhoneApprovalSheet({
  open,
  onOpenChange,
  title,
  toolCall,
  role,
  busy,
  onDecide,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  toolCall: ToolCallCardProps["toolCall"];
  role?: string | null;
  busy?: boolean;
  onDecide: (decision: "approve" | "deny", forChat?: boolean) => void;
}) {
  const sources = toolCall.chat_sources ?? [];
  const source = sources.join(", ");
  const readOnly = toolCall.classification === "read_only";
  const lines = toolCall.sql_preview.trim().split("\n");
  const tables = tablesRead(toolCall.sql_preview);
  const facts = [
    role ? `As ${role}` : null,
    tables ? `reads ${tables} table${tables === 1 ? "" : "s"}` : null,
    readOnly ? "changes nothing" : "changes data",
  ].filter(Boolean).join(" · ");
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        overlayClassName="bg-[var(--scrim-sheet)]"
        showCloseButton={false}
        // The sheet itself takes focus, so the question is read first and no
        // button wears a focus ring before it is used.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        className="max-h-[85vh] min-h-[min(calc(505px+env(safe-area-inset-bottom)),85vh)] outline-none gap-2.5 rounded-t-[20px] border-0 px-4 pt-0 pb-[34px] type-compact"
      >
        <div aria-hidden="true" className="flex h-5 items-center justify-center">
          <span className="h-[5px] w-9 rounded-full bg-[var(--border-strong)]" />
        </div>
        <div className="-me-2 -mt-2.5 flex min-h-11 items-center gap-2 ps-1">
          <SheetTitle className="flex-1 text-[16px] leading-[22px] font-medium text-foreground">
            {readOnly && source ? `Allow Astro to read ${source}?` : "Allow this action?"}
          </SheetTitle>
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label="Close" onClick={() => onOpenChange(false)}>
            <X aria-hidden="true" className="size-5" />
          </Button>
        </div>
        <div className="-mt-1.5 flex items-center gap-2.5">
          <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-lg bg-tile-amber-bg text-tile-amber">
            <Database className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-[14px] leading-5 font-medium text-foreground">
              {source ? `${title} on ${source}` : title}
            </span>
            <span className="truncate type-caption text-muted-foreground">{facts}</span>
          </div>
        </div>
        {toolCall.sql_preview.trim() ? (
          <div className="flex max-h-48 overflow-auto rounded-[10px] bg-subtle py-2.5">
            <div aria-hidden="true" className="w-8 shrink-0 text-end font-mono text-[12px] leading-5 text-disabled tabular-nums select-none">
              {lines.map((_, index) => <div key={index}>{index + 1}</div>)}
            </div>
            <pre className="min-w-0 flex-1 ps-2.5 pe-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-foreground">
              <code
                className="hljs font-mono"
                dangerouslySetInnerHTML={{ __html: hljs.highlight(toolCall.sql_preview.trim(), { language: "sql" }).value }}
              />
            </pre>
          </div>
        ) : null}
        <SheetDescription className="type-caption text-ink-secondary">
          {readOnly && source
            ? `${source} is not one of this chat's sources yet, so Astro asks before reading it. Your role's row filters and masks still apply.`
            : readOnly
              ? "Astro asks before running this. Your role's row filters and masks still apply."
              : "This changes data, so Astro asks every time."}
        </SheetDescription>
        <Button type="button" className="h-11 w-full rounded-[10px] text-[14px]" disabled={busy} onClick={() => onDecide("approve")}>
          Allow once
        </Button>
        {readOnly && source ? (
          <Button type="button" variant="outline" className="h-11 w-full rounded-[10px] border-[var(--border-strong)] text-[14px]" disabled={busy} onClick={() => onDecide("approve", true)}>
            Allow for this chat
          </Button>
        ) : null}
        <Button type="button" variant="ghost" className="h-11 w-full rounded-[10px] text-[14px] text-foreground" disabled={busy} onClick={() => onDecide("deny")}>
          Deny
        </Button>
      </SheetContent>
    </Sheet>
  );
}
