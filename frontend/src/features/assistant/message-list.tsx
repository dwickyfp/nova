import type { ReactNode } from "react";
import { ArrowRight, BadgeCheck, BookOpen, Database, FileCode, FileText, Sparkles } from "lucide-react";
import { CitationList, ResultChart } from "@/features/studio/result-cards";
import { ResultTable } from "@/features/studio/result-table";
import { cn } from "@/lib/utils";
import { ThinkingBlock } from "./thinking-block";
import { foldsIntoGroup, ToolGroup } from "./tool-group";
import { useAuthStore } from "@/stores/auth-store";
import { Markdown } from "./markdown";
import type { AttachedQuery } from "./query-attach";
import type { TurnContext } from "./stream-client";
import type { AstroEventInput } from "./app-context";
import { ToolCallCard, type ToolCallCardProps } from "./tool-call-card";
import type { TranscriptMessage } from "./use-assistant-transcript";
import type { AnswerSource, TableBlock } from "./types";
import { ComponentView } from "@/features/studio/runtime/components/registry";
import { AnswerActions } from "./answer-actions";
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
  onExecutionEvent?: (event: AstroEventInput) => void;
  onFixWithAstro?: (prompt: string) => void;
  /** True while a turn streams: the thinking block counts and tools can stop. */
  streaming?: boolean;
  onStop?: () => void;
  /** The stored thread, so a finished answer can be liked or disliked (P8b). */
  threadId?: string | null;
};

type Item =
  | { kind: "message"; message: TranscriptMessage }
  | { kind: "group"; calls: TranscriptMessage[] };

/** Runs of finished calls of one tool fold into a group (A2b, A4). */
function itemsOf(messages: TranscriptMessage[]): Item[] {
  const items: Item[] = [];
  let run: TranscriptMessage[] = [];
  const flush = () => {
    if (foldsIntoGroup(run)) items.push({ kind: "group", calls: run });
    else for (const message of run) items.push({ kind: "message", message });
    run = [];
  };
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call) {
      if (run.length && run[0].tool_call?.tool_name !== message.tool_call.tool_name) flush();
      run.push(message);
    } else if (message.role === "assistant" && !message.content.trim() && (message.blocks ?? []).every((item) => item.kind === "table" && item.block.tool_call_id)) {
      // A tool's rows arrive as their own block; they show in the tool card.
      continue;
    } else {
      flush();
      items.push({ kind: "message", message });
    }
  }
  flush();
  return items;
}

export function MessageList({
  messages,
  onDecide,
  decidingToolCallId,
  statusMessage,
  activeContext,
  onExecutionEvent,
  onFixWithAstro,
  streaming,
  onStop,
  threadId,
}: MessageListProps) {
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null);
  const runsOn = [activeContext?.database, activeContext?.schema].filter(Boolean).join(".") || null;
  // A query's rows show as the Output of the card that ran it (A3).
  const outputs = new Map<string, TableBlock>();
  for (const message of messages)
    for (const item of message.blocks ?? [])
      if (item.kind === "table" && item.block.tool_call_id) outputs.set(item.block.tool_call_id, item.block);
  const toolIds = new Set(messages.flatMap((message) => (message.tool_call_id ? [message.tool_call_id] : [])));
  const lastActivity = messages.map((message) => message.role).lastIndexOf("activity");
  const answering = messages.slice(lastActivity + 1).some((message) => message.role === "assistant" && message.content);
  // The question each answer replied to, so Ask again can send it once more.
  const questions = new Map<string, string>();
  let asked: string | null = null;
  for (const message of messages) {
    if (message.role === "user") asked = message.display_text ?? message.content;
    else if (message.role === "assistant" && asked) questions.set(message.message_id, asked);
  }
  return (
    <div className="flex flex-col gap-3">
      <p role="status" aria-live="polite" className="sr-only">
        {statusMessage ?? ""}
      </p>
      {(() => {
        const list = itemsOf(messages);
        const render = (item: Item) =>
          item.kind === "group" ? (
            <ToolGroup key={item.calls[0].message_id} calls={item.calls} />
          ) : (
            <MessageBubble
              key={item.message.message_id}
              message={item.message}
              onDecide={onDecide}
              busy={decidingToolCallId === item.message.tool_call_id}
              runContext={activeContext}
              onExecutionEvent={onExecutionEvent}
              onFixWithAstro={onFixWithAstro}
              turnRunning={Boolean(streaming) && messages.indexOf(item.message) === lastActivity}
              answering={answering}
              output={item.message.tool_call_id ? outputs.get(item.message.tool_call_id) : undefined}
              shownInCards={toolIds}
              role={role}
              runsOn={runsOn}
              onStop={streaming ? onStop : undefined}
              threadId={threadId}
              question={questions.get(item.message.message_id)}
            />
          );
        const nodes: ReactNode[] = [];
        for (let index = 0; index < list.length; index += 1) {
          const item = list[index];
          // P8: on a phone each reply starts with an "Astro" line.
          const previous = list[index - 1];
          const startsReply =
            (item.kind === "group" || item.message.role !== "user") &&
            previous?.kind === "message" && previous.message.role === "user";
          if (startsReply)
            nodes.push(
              <p key={`astro-${index}`} aria-hidden="true" className="flex items-center gap-1.5 type-caption-medium text-ink-secondary sm:hidden">
                <Sparkles className="size-4 text-lake" />
                Astro
              </p>,
            );
          const next = list[index + 1];
          if (item.kind === "message" && item.message.role === "activity" && next?.kind === "group") {
            // P8b: on a phone the thought and the tools it ran share one row.
            nodes.push(
              <div
                key={`fold-${item.message.message_id}`}
                data-slot="turn-fold"
                className="flex min-w-0 flex-col gap-3 max-sm:flex-row max-sm:flex-wrap max-sm:items-center max-sm:gap-x-3 max-sm:gap-y-0"
              >
                {render(item)}
                {render(next)}
              </div>,
            );
            index += 1;
          } else nodes.push(render(item));
        }
        // Keep a pending decision and the calls leading to it together. Earlier
        // messages remain available by scrolling above the active group.
        let firstTool = list.length;
        while (firstTool > 0) {
          const item = list[firstTool - 1];
          if (item.kind !== "message" || item.message.role !== "tool") break;
          firstTool -= 1;
        }
        const pending = list.slice(firstTool).some((item) =>
          item.kind === "message" && item.message.tool_call?.status === "pending");
        if (pending) {
          const calls = nodes.splice(nodes.length - (list.length - firstTool));
          nodes.push(<div key="pending-calls" className="flex flex-col gap-3 sm:min-h-[calc(100cqh-17px)]">{calls}</div>);
        }
        return nodes;
      })()}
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
  // "sales_db": the schema the query reads, else its database.
  const meta = attachment.schema || attachment.database || "";
  // A2 query chip: 26 high, white, bordered, lake file icon. P8: on a phone
  // it is a 28 px pill naming the file and its lines ("lines 2–8").
  const lines =
    attachment.startLine === attachment.endLine
      ? `line ${attachment.startLine}`
      : `lines ${attachment.startLine}–${attachment.endLine}`;
  return (
    <span
      className="inline-flex h-[26px] max-w-full items-center gap-1.5 rounded-(--radius-nav) border border-border bg-surface px-2 max-sm:h-7 max-sm:gap-1 max-sm:rounded-md"
      title={attachment.sql}
    >
      <FileCode aria-hidden="true" className="size-[13px] shrink-0 text-lake max-sm:size-3.5 max-sm:text-ink-secondary" />
      <span className="min-w-0 truncate type-caption-medium text-foreground max-sm:hidden">
        {attachment.fileName || "Selection"}
      </span>
      {meta ? (
        <span className="min-w-0 truncate type-caption text-muted-foreground max-sm:hidden">{meta}</span>
      ) : null}
      <span className="shrink-0 type-caption text-muted-foreground tabular-nums max-sm:hidden">
        {attachment.endLine - attachment.startLine + 1} ln
      </span>
      <span className="min-w-0 truncate type-caption text-ink-secondary tabular-nums sm:hidden">
        {`${attachment.fileName || "Selection"} · ${lines}`}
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
  onFixWithAstro,
  turnRunning = false,
  answering = false,
  output,
  shownInCards,
  role,
  runsOn,
  onStop,
  threadId,
  question,
}: {
  message: TranscriptMessage;
  onDecide?: ToolCallCardProps["onDecide"];
  busy?: boolean;
  runContext?: TurnContext;
  onExecutionEvent?: (event: AstroEventInput) => void;
  onFixWithAstro?: (prompt: string) => void;
  turnRunning?: boolean;
  answering?: boolean;
  output?: TableBlock;
  shownInCards?: Set<string>;
  role?: string | null;
  runsOn?: string | null;
  onStop?: () => void;
  threadId?: string | null;
  question?: string;
}) {
  if (message.role === "activity") {
    return <ThinkingBlock message={message} turnRunning={turnRunning} answering={answering} />;
  }

  if (message.role === "tool" && message.tool_call) {
    return (
      <ToolCallCard
        toolCall={message.tool_call}
        toolCallId={message.tool_call_id}
        onDecide={onDecide}
        busy={busy}
        startedAt={message.started_at}
        endedAt={message.ended_at}
        progress={message.progress}
        output={output}
        role={role}
        runsOn={runsOn}
        onStop={onStop}
        retried={message.retried}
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
          <div data-slot="user-bubble" className="max-w-[80%] min-w-0 rounded-xl bg-muted px-3 py-2 type-body whitespace-pre-wrap break-words text-foreground max-sm:max-w-[290px] max-sm:rounded-2xl max-sm:px-3.5 max-sm:py-2.5">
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
      <Markdown runContext={runContext} onExecutionEvent={onExecutionEvent} onFixWithAstro={onFixWithAstro}>{text}</Markdown>
      <AnswerBlocks message={message} shownInCards={shownInCards} />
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
        <FollowUps suggestions={message.suggestions} onAsk={onFixWithAstro} />
      ) : null}
      {message.role === "assistant" && message.turn_state === "done" && text ? (
        <AnswerActions
          answer={text}
          threadId={threadId}
          messageId={message.message_id}
          feedback={message.feedback}
          question={question}
          onAsk={onFixWithAstro}
        />
      ) : null}
    </div>
  );
}

/** The tables, charts and sources an answer produced, in the order they came. */
function AnswerBlocks({ message, shownInCards }: { message: TranscriptMessage; shownInCards?: Set<string> }) {
  const blocks = (message.blocks ?? []).filter(
    (item) => !(item.kind === "table" && item.block.tool_call_id && shownInCards?.has(item.block.tool_call_id)),
  );
  if (!blocks.length) return null;
  const citations = blocks.flatMap((item) =>
    item.kind === "citation" ? [item.block] : [],
  );
  // A stored answer has its server id; only then can its draft charts read their rows.
  const stored = message.turn_state === "done" && !message.message_id.startsWith("assistant-");
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2 max-sm:mt-3 max-sm:gap-3">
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
