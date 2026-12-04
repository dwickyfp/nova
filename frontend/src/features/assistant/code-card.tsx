import { useCallback, useRef, useState } from "react";
import { Check, Copy, Loader2, Play, Sparkle, TriangleAlert, UserCog } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/lib/api-client";
import type { QueryResponse } from "@/features/workspaces/types";
import {
  safeNevaSql,
  summarizeQueryForNeva,
} from "@/features/workspaces/neva-feedback";
import type { NevaEventInput } from "./app-context";
import type { TurnContext } from "./stream-client";

export type CodeCardStatus = "idle" | "running" | "success" | "error";
let codeCardSequence = 0;

export type CodeCardProps = {
  code: string;
  language: string;
  /** Rendered highlighted HTML, or null when the language is not supported. */
  highlighted: string | null;
  /** Database/schema/role to run against; omitted hides the Run control. */
  runContext?: TurnContext;
  /** Whether this is a SQL card (the only kind that can be run). */
  runnable?: boolean;
  onExecutionEvent?: (event: NevaEventInput) => void;
  onFixWithNeva?: (prompt: string) => void;
};

function useCopy() {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, []);
  return { copied, copy };
}

const STATUS_LABEL: Record<CodeCardStatus, string> = {
  idle: "Not run",
  running: "Running",
  success: "Success",
  error: "Failed",
};

export function CodeCard({
  code,
  language,
  highlighted,
  runContext,
  runnable,
  onExecutionEvent,
  onFixWithNeva,
}: CodeCardProps) {
  const { copied, copy } = useCopy();
  const [status, setStatus] = useState<CodeCardStatus>("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [table, setTable] = useState<QueryResponse | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const runningRef = useRef(false);
  const needsPassword = code.includes("'<temporary_password>'");
  const needsConfirmation = /\b(DROP|TRUNCATE|DELETE|UPDATE|REVOKE)\b/i.test(
    code,
  );
  const [artifactId] = useState(
    () => `neva-code-${Date.now()}-${++codeCardSequence}`,
  );

  const canRun = Boolean(runnable && runContext);

  const run = useCallback(
    async (confirmed = false, password?: string) => {
      if (!canRun || runningRef.current) return;
      if ((needsPassword || needsConfirmation) && !confirmed) {
        setConfirmOpen(true);
        return;
      }
      if (needsPassword && !password) return;
      if (
        /<[A-Za-z_][\w. -]*>/.test(
          needsPassword
            ? code.split("'<temporary_password>'").join("''")
            : code,
        )
      ) {
        setStatus("error");
        setDetail("Replace the remaining SQL placeholders before running.");
        return;
      }
      runningRef.current = true;

      setStatus("running");
      setDetail(null);
      setTable(null);
      const startedAt = Date.now();
      const executionId = `neva-card-${startedAt}`;
      const surfaceId = runContext?.appContext?.surface.id ?? "nova.global";
      const documentId = runContext?.appContext?.editor?.documentId;
      const safeSql = safeNevaSql(code);
      const evidence = {
        executionId,
        ...(documentId ? { documentId } : {}),
        ...(safeSql ? { sql: safeSql } : { sqlOmitted: true }),
      };
      try {
        onExecutionEvent?.({
          source: "user",
          type: "assistant_artifact_run",
          surfaceId,
          artifactId,
          executionId,
          payload: evidence,
        });
        onExecutionEvent?.({
          source: "execution",
          type: "query_started",
          surfaceId,
          artifactId,
          executionId,
          payload: evidence,
        });
        const results = await api.post<QueryResponse[]>("/query/execute", {
          sql: code,
          ...(needsPassword ? { temporary_password: password } : {}),
          database: runContext?.database ?? null,
          schema: runContext?.schema ?? null,
          role: runContext?.role ?? null,
          max_rows: 500,
          confirm_destructive: confirmed,
        });
        const first = results?.[0];
        const feedback = summarizeQueryForNeva(
          executionId,
          code,
          results ?? [],
          Date.now() - startedAt,
        );
        onExecutionEvent?.({
          source: "execution",
          type: feedback.eventType,
          surfaceId,
          artifactId,
          executionId,
          status:
            feedback.execution.status === "success" ? "success" : "failure",
          payload: {
            ...feedback.eventPayload,
            ...(documentId ? { documentId } : {}),
          },
        });
        const failed = results?.find((result) => !result.success);
        if (!first || failed) {
          setStatus("error");
          setDetail(
            failed?.error
              ? (safeNevaSql(failed.error) ?? "Error details omitted.")
              : "The statement failed.",
          );
          return;
        }
        setStatus("success");
        setDetail(
          results.length > 1
            ? `${results.length} statements completed. ${summarize(results[results.length - 1])}`
            : summarize(first),
        );
        setTable(results.find((result) => result.columns?.length > 0) ?? null);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "The statement could not be run.";
        onExecutionEvent?.({
          source: "execution",
          type: "query_failed",
          surfaceId,
          artifactId,
          executionId,
          status: "failure",
          payload: {
            ...evidence,
            errorMessage: safeNevaSql(message) ?? "Error details omitted.",
          },
        });
        setStatus("error");
        setDetail(safeNevaSql(message) ?? "Error details omitted.");
      } finally {
        runningRef.current = false;
      }
    },
    [
      canRun,
      code,
      runContext?.database,
      runContext?.role,
      runContext?.schema,
      runContext?.appContext?.surface.id,
      runContext?.appContext?.editor?.documentId,
      onExecutionEvent,
      artifactId,
      needsPassword,
      needsConfirmation,
    ],
  );

  const lines = code.replace(/\n$/, "").split("\n");
  const runAs = [runContext?.role, runContext?.database]
    .filter(Boolean);

  return (
    // A4 code card: radius 10, a 32 px head on bg/subtle with the language,
    // the run status, Copy and Run; numbered code; then the result or error.
    <div
      data-slot="code-card"
      className="my-2 min-w-0 overflow-hidden rounded-lg border border-border bg-surface"
    >
      <div className="flex h-8 items-center gap-1.5 border-b border-border bg-subtle ps-2.5 pe-1.5">
        <span className="truncate type-caption-medium text-ink-secondary">
          {(language || "text").toUpperCase() === "SQL" ? "SQL" : language || "Text"}
        </span>
        {canRun ? <StatusText status={status} /> : null}
        <span className="flex-1" />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-sm:h-11"
              aria-label="Copy code"
              onClick={() => void copy(code)}
            >
              {copied ? (
                <Check aria-hidden="true" className="text-status-success" />
              ) : (
                <Copy aria-hidden="true" />
              )}
              {copied ? "Copied" : "Copy"}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? "Copied" : "Copy"}</TooltipContent>
        </Tooltip>
        {canRun ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="max-sm:h-11"
            aria-label="Run statement"
            disabled={status === "running"}
            onClick={() => void run()}
          >
            {status === "running" ? (
              <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            ) : (
              <Play aria-hidden="true" />
            )}
            Run
          </Button>
        ) : null}
      </div>

      <div className="flex overflow-x-auto py-2">
        <div
          aria-hidden="true"
          className="sticky start-0 w-[37px] shrink-0 bg-surface text-end font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums select-none"
        >
          {lines.map((_, index) => (
            <div key={index}>{index + 1}</div>
          ))}
        </div>
        <pre className="min-w-0 flex-1 ps-4 pe-3 font-mono text-[11px] leading-[18px] text-foreground">
          {highlighted ? (
            <code
              className="hljs font-mono"
              // Highlighted markup comes from the fixed language grammars.
              dangerouslySetInnerHTML={{ __html: highlighted }}
            />
          ) : (
            <code className="font-mono">{code}</code>
          )}
        </pre>
      </div>

      {detail && status === "error" ? (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 border-t border-border bg-status-danger-bg p-2.5"
        >
          <p className="type-caption text-status-danger">{detail}</p>
          {onFixWithNeva && safeNevaSql(code) ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() =>
                onFixWithNeva(
                  "Fix the failed SQL from this Astro code card. Explain the proposed change and verify it after I run it.",
                )
              }
            >
              <Sparkle aria-hidden="true" />
              Fix with Astro
            </Button>
          ) : null}
        </div>
      ) : detail ? (
        <p
          role="status"
          className="flex h-[26px] items-center border-t border-border px-2.5 type-caption text-muted-foreground"
        >
          {detail}
        </p>
      ) : null}
      {table ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-start type-body tabular-nums">
            <thead>
              <tr>
                {table.columns.slice(0, 12).map((column, index) => (
                  <th
                    key={index}
                    className="h-[26px] border-b border-border bg-subtle px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground"
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.slice(0, 20).map((row, index) => (
                <tr key={index}>
                  {row.slice(0, 12).map((value, column) => (
                    <td
                      key={column}
                      className="h-[26px] border-b border-divider px-2.5 whitespace-nowrap text-foreground last:border-b-0"
                    >
                      {value === null ? "NULL" : String(value)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {table.rows.length > 20 || table.columns.length > 12 ? (
            <p className="border-t border-border px-2.5 py-1.5 type-caption text-muted-foreground">
              Preview limited to 20 rows and 12 columns.
            </p>
          ) : null}
        </div>
      ) : null}
      {/* A5b: a rose tile, the statement in a code box, who it runs as, and
          Cancel (Ghost) before the Danger action. */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader className="flex-row items-center gap-2.5">
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-md bg-tile-rose-bg text-tile-rose"
            >
              <TriangleAlert className="size-4" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle>
                {needsPassword
                  ? "Create user with a temporary password"
                  : "Confirm SQL execution"}
              </DialogTitle>
              <DialogDescription>
                {needsPassword
                  ? "Enter the temporary password privately. It is sent only for execution and is not added to the conversation."
                  : "This SQL changes or removes data. Completed statements cannot be automatically undone."}
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className="flex flex-col gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              const password = passwordRef.current?.value;
              if (passwordRef.current) passwordRef.current.value = "";
              setConfirmOpen(false);
              void run(true, password);
            }}
          >
            {/* A5b: the statement as a numbered, highlighted code card. */}
            <div className="flex max-h-48 overflow-auto rounded-xl border border-border bg-subtle py-2">
              <div
                aria-hidden="true"
                className="sticky start-0 w-[37px] shrink-0 bg-subtle text-end font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums select-none"
              >
                {lines.map((_, index) => (
                  <div key={index}>{index + 1}</div>
                ))}
              </div>
              <pre className="min-w-0 flex-1 ps-4 pe-3 font-mono text-[11px] leading-[18px] whitespace-pre-wrap text-foreground">
                {highlighted ? (
                  <code
                    className="hljs font-mono"
                    // Highlighted markup comes from the fixed language grammars.
                    dangerouslySetInnerHTML={{ __html: highlighted }}
                  />
                ) : (
                  <code className="font-mono">{code}</code>
                )}
              </pre>
            </div>
            {runAs.length ? (
              <p className="flex items-center gap-1.5 type-caption text-ink-secondary">
                <UserCog aria-hidden="true" className="size-[13px] text-muted-foreground" />
                Runs as {runContext?.role ?? "your active role"}
                {runContext?.database ? ` on ${runContext.database}` : ""}
              </p>
            ) : null}
            {needsPassword ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${artifactId}-password`}>
                  Temporary password
                </Label>
                <Input
                  id={`${artifactId}-password`}
                  ref={passwordRef}
                  type="password"
                  autoComplete="new-password"
                  required
                />
              </div>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant={needsPassword ? "default" : "destructive"}>
                Confirm and run
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const STATUS_TONE: Record<CodeCardStatus, StatusTone> = {
  idle: "neutral",
  running: "info",
  success: "success",
  error: "danger",
};

function StatusText({ status }: { status: CodeCardStatus }) {
  return (
    <StatusBadge data-status={status} tone={STATUS_TONE[status]}>
      {STATUS_LABEL[status]}
    </StatusBadge>
  );
}

function summarize(result: QueryResponse): string {
  const parts: string[] = [];
  if (result.row_count)
    parts.push(`${result.row_count} row${result.row_count === 1 ? "" : "s"}`);
  if (result.affected_rows) parts.push(`${result.affected_rows} affected`);
  parts.push(`${Math.round(result.elapsed_ms)} ms`);
  return parts.join(" · ");
}
