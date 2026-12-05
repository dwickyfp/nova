import { ArrowRight, BadgeCheck, BookOpen, Database, FileCode, FileText } from "lucide-react";
import { CitationList, ResultChart } from "@/features/studio/result-cards";
import { ResultTable } from "@/features/studio/result-table";
import { cn } from "@/lib/utils";
import { ActivityTrace } from "./activity-trace";
import { Markdown } from "./markdown";
import type { AttachedQuery } from "./query-attach";
import type { TurnContext } from "./stream-client";
import type { NevaEventInput } from "./app-context";
import { ToolCallCard, type ToolCallCardProps } from "./tool-call-card";
import type { TranscriptMessage } from "./use-assistant-transcript";
import type { AnswerSource } from "./types";
import { ComponentView } from "@/features/studio/runtime/components/registry";
import { LayoutView } from "@/features/studio/runtime/components/layout-view";

export type MessageListProps = {
  messages: TranscriptMessage[];
  onDecide?: ToolCallCardProps["onDecide"];
  /** Set while a decision request is in flight for the pending tool call. */
  decidingToolCallId?: string | null;
  /** Announced to assistive tech on state transitions, never per token. */
  statusMessage?: string | null;
  /** Context a SQL code card's Run button executes against. */
  activeContext?: TurnContext;
  onExecutionEvent?: (event: NevaEventInput) => void;
  onFixWithNeva?: (prompt: string) => void;
};

export function MessageList({
  messages,
  onDecide,
  decidingToolCallId,
  statusMessage,
  activeContext,
  onExecutionEvent,
  onFixWithNeva,
}: MessageListProps) {
  return (
    <div className="flex flex-col gap-3">
      <p role="status" aria-live="polite" className="sr-only">
        {statusMessage ?? ""}
      </p>
      {messages.map((message) => (
        <MessageBubble
          key={message.message_id}
          message={message}
          onDecide={onDecide}
          busy={decidingToolCallId === message.tool_call_id}
          runContext={activeContext}
          onExecutionEvent={onExecutionEvent}
          onFixWithNeva={onFixWithNeva}
        />
      ))}
    </div>
  );
}

const TURN_MARKER: Record<
  NonNullable<TranscriptMessage["turn_state"]>,
  string | null
> = {
  streaming: null,
  done: null,
  cancelled: "Stopped before the answer finished.",
  error: null,
};

/**
 * A sent attachment, shown as a read-only card inside the user bubble rather
 * than as the serialized prompt the model received. The wire prompt keeps the
 * full preamble; this is the display form only.
 */
function SentAttachmentCard({ attachment }: { attachment: AttachedQuery }) {
  const meta = [attachment.database, attachment.schema]
    .filter(Boolean)
    .join(" · ");
  // A2 query chip: 26 high, white, bordered, lake file icon.
  return (
    <span
      className="inline-flex h-[26px] max-w-full items-center gap-1.5 rounded-(--radius-nav) border border-border bg-surface px-2"
      title={attachment.sql}
    >
      <FileCode aria-hidden="true" className="size-[13px] shrink-0 text-lake" />
      <span className="min-w-0 truncate type-caption-medium text-foreground">
        {attachment.fileName || "Selection"}
      </span>
      {meta ? (
        <span className="min-w-0 truncate type-caption text-muted-foreground">{meta}</span>
      ) : null}
      <span className="shrink-0 type-caption text-muted-foreground tabular-nums">
        {attachment.endLine - attachment.startLine + 1} ln
      </span>
    </span>
  );
}

function MessageBubble({
  message,
  onDecide,
  busy,
  runContext,
  onExecutionEvent,
  onFixWithNeva,
}: {
  message: TranscriptMessage;
  onDecide?: ToolCallCardProps["onDecide"];
  busy?: boolean;
  runContext?: TurnContext;
  onExecutionEvent?: (event: NevaEventInput) => void;
  onFixWithNeva?: (prompt: string) => void;
}) {
  if (message.role === "activity") {
    return <ActivityTrace message={message} />;
  }

  if (message.role === "tool" && message.tool_call) {
    return (
      <ToolCallCard
        toolCall={message.tool_call}
        toolCallId={message.tool_call_id}
        onDecide={onDecide}
        busy={busy}
      />
    );
  }

  const isUser = message.role === "user";
  const marker = message.turn_state ? TURN_MARKER[message.turn_state] : null;
  const attachments = message.attachments ?? [];
  // A restored message has no structured attachments, so fall back to the wire
  // text. A live send shows the cards plus only the text the user typed.
  const text = isUser
    ? (message.display_text ?? message.content)
    : message.content;

  if (isUser) {
    // A2: right-aligned; attachments as chips above a bg/muted bubble.
    return (
      <div data-role="user" className="flex min-w-0 flex-col items-end gap-1.5">
        {message.file_names?.length ? (
          <div className="flex max-w-full flex-wrap justify-end gap-1.5" aria-label="Attached files">
            {message.file_names.map((name) => (
              <span
                key={name}
                className="inline-flex h-[26px] max-w-full items-center gap-1.5 rounded-(--radius-nav) border border-border bg-surface px-2"
              >
                <FileText aria-hidden="true" className="size-[13px] shrink-0 text-lake" />
                <span className="truncate type-caption-medium text-foreground">{name}</span>
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="flex max-w-full flex-col items-end gap-1.5" aria-label="Attached queries">
            {attachments.map((attachment) => (
              <SentAttachmentCard key={attachment.id} attachment={attachment} />
            ))}
          </div>
        ) : null}
        {text ? (
          <div data-slot="user-bubble" className="max-w-[80%] min-w-0 rounded-xl bg-muted px-3 py-2 type-body whitespace-pre-wrap break-words text-foreground">
            {text}
          </div>
        ) : null}
      </div>
    );
  }

  // The answer is plain text on the panel, no bubble (A4).
  return (
    <div
      data-role={message.role}
      className={cn(
        "flex min-w-0 flex-col type-body text-foreground",
        message.turn_state === "error" &&
          "rounded-lg bg-status-danger-bg px-3 py-2.5 text-status-danger",
      )}
    >
      <Markdown runContext={runContext} onExecutionEvent={onExecutionEvent} onFixWithNeva={onFixWithNeva}>{text}</Markdown>
      <AnswerBlocks message={message} />
      {message.turn_state === "streaming" ? (
        <span
          aria-hidden="true"
          className="mt-1 inline-block h-3.5 w-[7px] animate-pulse rounded-[1px] bg-lake motion-reduce:animate-none"
        />
      ) : null}
      {marker ? (
        <span className="mt-1.5 block type-caption text-muted-foreground">
          {marker}
        </span>
      ) : null}
      {message.turn_state === "done" && message.source ? (
        <SourceLabel source={message.source} />
      ) : null}
      {message.turn_state !== "streaming" && message.suggestions?.length ? (
        <FollowUps suggestions={message.suggestions} onAsk={onFixWithNeva} />
      ) : null}
    </div>
  );
}

/** The tables, charts and sources an answer produced, in the order they came. */
function AnswerBlocks({ message }: { message: TranscriptMessage }) {
  const blocks = message.blocks ?? [];
  if (!blocks.length) return null;
  const citations = blocks.flatMap((item) =>
    item.kind === "citation" ? [item.block] : [],
  );
  // A stored answer has its server id; only then can its draft charts read their rows.
  const stored = message.turn_state === "done" && !message.message_id.startsWith("assistant-");
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2">
      {blocks.map((item, index) =>
        item.kind === "table" ? (
          <ResultTable key={`table-${index}`} block={item.block} />
        ) : item.kind === "chart" ? (
          <ResultChart key={`chart-${index}`} block={item.block} />
        ) : item.kind === "component" ? (
          <ComponentView key={`component-${index}`} block={item.block} ready={stored} />
        ) : item.kind === "ui" ? (
          <LayoutView
            key={item.id}
            block={item.block}
            program={item.block.program}
            streaming={!item.complete && message.turn_state === "streaming"}
            ready={stored}
          />
        ) : null,
      )}
      <CitationList citations={citations} />
    </div>
  );
}

const SOURCE_TEXT: Record<AnswerSource["kind"], string> = {
  semantic_view: "From a Semantic View",
  glossary: "From the business glossary",
  query: "From a query on your data",
  catalog: "From the data catalog",
  guide: "From LakeSpace guides",
};

/** Where the answer came from; only governed sources say "Trusted". */
function SourceLabel({ source }: { source: AnswerSource }) {
  const Icon = source.trusted
    ? BadgeCheck
    : source.kind === "guide"
      ? BookOpen
      : Database;
  return (
    <p
      data-testid="answer-source"
      className="mt-3 flex items-center gap-1.5 type-caption text-ink-secondary"
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "size-[13px] shrink-0",
          source.trusted ? "text-status-success" : "text-muted-foreground",
        )}
      />
      {source.trusted ? (
        <span className="type-caption-medium text-status-success">Trusted</span>
      ) : null}
      {source.trusted ? <span aria-hidden="true" className="text-muted-foreground">·</span> : null}
      <span>{SOURCE_TEXT[source.kind]}</span>
    </p>
  );
}

/** Questions Astro suggests next; choosing one asks it (A4). */
function FollowUps({
  suggestions,
  onAsk,
}: {
  suggestions: string[];
  onAsk?: (prompt: string) => void;
}) {
  if (!onAsk) return null;
  return (
    <div className="mt-3 flex flex-col gap-1" aria-label="Suggested follow-ups">
      {suggestions.map((suggestion) => (
        <button
          key={suggestion}
          type="button"
          onClick={() => onAsk(suggestion)}
          className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md border border-border px-2.5 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
        >
          <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">
            {suggestion}
          </span>
        </button>
      ))}
    </div>
  );
}
