import { useId, useState } from "react";
import { Ban, Check, ChevronDown, Clock, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { HitlPart } from "../turn-reducer";
import { hitlKind } from "./registry";
import type { HitlAnswerBody, HitlRequestSpec, HitlStatus } from "./types";

const DEFAULT_SUMMARY: Record<Exclude<HitlStatus, "pending">, string> = {
  answered: "You answered",
  declined: "You skipped this question",
  allowed: "You allowed this action",
  denied: "You denied this action",
  edited: "You edited the request and ran it",
  refused: "LakeSpace refused the edited request",
  expired: "The request expired",
  cancelled: "Stopped before you answered",
};

function statusIcon(status: HitlStatus) {
  if (status === "denied" || status === "refused") return X;
  if (status === "expired") return Clock;
  if (status === "cancelled" || status === "declined") return Ban;
  return Check;
}

/** What a settled request asked and how it was answered, for the expanded line. */
function Details({ request, part }: { request: HitlRequestSpec; part: HitlPart }) {
  const edited = part.answer?.edited as Record<string, string> | undefined;
  const reason = typeof part.answer?.reason === "string" ? part.answer.reason : null;
  return (
    <div className="mt-2 rounded-[10px] border border-border bg-subtle p-3 type-body">
      <p className="type-body-medium break-words">{request.title}</p>
      {"detail" in request && request.detail ? (
        <p className="mt-1 text-muted-foreground break-words">{request.detail}</p>
      ) : null}
      {request.kind === "approval" && (edited || request.action) ? (
        <p className="mt-2 text-muted-foreground whitespace-pre-wrap break-words">
          {edited ? Object.values(edited).join("\n") : request.action}
        </p>
      ) : null}
      {reason ? <p className="mt-2 text-destructive">{reason}</p> : null}
    </div>
  );
}

/**
 * One human-in-the-loop request in the turn.
 *
 * While it waits and the turn is live it shows the kind's body; once settled it
 * collapses to one line ("You chose: Net revenue") that expands to what was
 * asked. A request the run can no longer receive (stopped, expired, replayed)
 * never offers its controls.
 */
export function HitlRequest({
  part,
  live,
  onAnswer,
}: {
  part: HitlPart;
  /** The run is still streaming, so an answer can reach it. */
  live: boolean;
  onAnswer: (part: HitlPart, body: HitlAnswerBody) => Promise<void>;
}) {
  const titleId = useId();
  const detailsId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const definition = hitlKind(part.kind);
  const request = part.request;

  // Studio agents act without asking: an approval has no registered body, so
  // one stored by an earlier version is shown as it was, never answerable.
  const answerable = live && Boolean(definition);

  if (part.status === "pending" && answerable && request && definition) {
    const { Body } = definition;
    const submit = async (body: HitlAnswerBody) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await onAnswer(part, body);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The answer could not be sent. Try again.");
        setBusy(false);
      }
    };
    // L8: the question reads as the agent's own words above a card holding
    // only what is answered, which ends in the kind's actions row.
    return (
      <section
        aria-labelledby={titleId}
        data-testid="hitl-request"
        data-kind={part.kind}
        className="lakespace-chat-item flex flex-col gap-3"
      >
        <p id={titleId} className="type-body-prose text-foreground break-words">
          {request.title}
          {"detail" in request && request.detail ? ` ${request.detail}` : null}
        </p>
        <div className="flex flex-col gap-3 rounded-(--radius-card) border border-border bg-surface px-4 py-3.5">
          <Body
            request={request as never}
            submit={submit}
            busy={busy}
            titleId={titleId}
            onSkip={definition.skippable ? () => void submit({ action: "decline" }) : undefined}
          />
          {busy && !error ? (
            <p className="inline-flex items-center gap-1.5 type-caption text-muted-foreground" role="status">
              <Loader2 aria-hidden="true" className="size-3 animate-spin" />
              Sending your answer…
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="type-caption text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </section>
    );
  }

  if (part.status === "pending") {
    // Waiting for the request itself (it follows its part on the stream), or a
    // replayed request whose run is gone: nothing can be answered here.
    return answerable ? (
      <p className="lakespace-chat-item inline-flex items-center gap-1.5 type-body text-muted-foreground" role="status">
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
        Preparing a question for you…
      </p>
    ) : null;
  }

  const StatusIcon = statusIcon(part.status);
  const negative = part.status === "denied" || part.status === "refused";
  const summary = part.summary || DEFAULT_SUMMARY[part.status];
  return (
    <div className="lakespace-chat-item" data-testid="hitl-summary" data-status={part.status}>
      <button
        type="button"
        className="inline-flex max-w-full items-start gap-1.5 rounded-md py-0.5 text-start type-body text-muted-foreground hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:hover:text-muted-foreground"
        aria-expanded={open}
        aria-controls={detailsId}
        disabled={!request}
        onClick={() => setOpen((value) => !value)}
      >
        <StatusIcon aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0", negative ? "text-destructive" : undefined)} />
        <span className="min-w-0 break-words">{summary}</span>
        {request ? (
          <ChevronDown aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0 transition-transform", open && "rotate-180")} />
        ) : null}
      </button>
      {open && request ? (
        <div id={detailsId}>
          <Details request={request} part={part} />
        </div>
      ) : null}
    </div>
  );
}
