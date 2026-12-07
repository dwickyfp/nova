import { useEffect, useRef, useState } from "react";
import { Check, GitCompare, MessageSquare, Plus, ShieldCheck, Sparkles, SquarePen, X } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import type { AssistantFileChange, SelectedModel } from "./assistant-provider";
import { ASSISTANT_DEFAULT_WIDTH, ASSISTANT_FILE_REVIEW_WIDTH } from "./assistant-panel-state";
import { AssistantComposer } from "./assistant-composer";
import { AssistantEmptyState } from "./assistant-empty-state";
import { MessageList } from "./message-list";
import type { TurnContext } from "./stream-client";
import type { AstroSuggestedAction } from "./surface-registry";
import type { AstroEventInput } from "./app-context";
import { PanelResizeHandle } from "./panel-resize-handle";
import { ThreadHistory } from "./thread-history";
import type { ThreadView } from "./thread-client";
import type { ToolCallCardProps } from "./tool-call-card";
import type { TranscriptMessage } from "./use-assistant-transcript";
import type { AttachedQuery } from "./query-attach";
import type { SentFile } from "./stream-client";
import { useIsNarrowForAssistant } from "./use-assistant-panel";
import { AstroMark } from "./astro-mark";
import { surfaceDetailOf } from "./surface-detail";

export type AssistantPanelProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Overrides the built-in transcript rendering when supplied. */
  children?: React.ReactNode;
  onSendMessage?: (message: string, files?: SentFile[]) => void;
  /** Where interactive answers keep state and send their actions. */
  disabled?: boolean;
  /** Transcript state. When omitted the panel shows the empty state. */
  messages?: TranscriptMessage[];
  onDecide?: ToolCallCardProps["onDecide"];
  decidingToolCallId?: string | null;
  /** True while a turn is streaming; swaps Send for Stop. */
  streaming?: boolean;
  onStop?: () => void;
  /** Announced to assistive tech on state transitions, never per token. */
  statusMessage?: string | null;
  /** Model pinned for the next turn; null lets the backend choose. */
  selectedModel?: SelectedModel;
  onSelectModel?: (model: SelectedModel) => void;
  /** Clears the conversation so the next message starts a fresh thread. */
  onNewChat?: () => void;
  /** Switches the panel to an existing thread. */
  onOpenThread?: (threadId: string) => void | Promise<void>;
  activeThreadId?: string | null;
  /** True while an existing thread's messages are being fetched. */
  loadingThread?: boolean;
  hasOlderMessages?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => Promise<void>;
  /** Panel width in px (wide mode). Defaults to the standard width when absent. */
  width?: number;
  /** Commits a new panel width after a resize gesture. */
  onResize?: (width: number) => void;
  /**
   * Database/schema/role a code card's Run button executes against. Omitted in
   * a bare panel (no provider), where Run is hidden.
   */
  activeContext?: TurnContext;
  /** Queries attached from the workspace, shown as badges above the composer. */
  attachments?: AttachedQuery[];
  onRemoveAttachment?: (id: string) => void;
  /** Label shown at the left of the header (workspace file, or the default). */
  title?: string;
  /**
   * Set while Astro sits beside an open workspace file (02b): the header says
   * it sees the file, questions are lake bubbles, a proposed change shows as a
   * card and the composer is one row. Other pages keep the A1 panel.
   */
  fileReview?: { change: AssistantFileChange | null };
  /** Name the empty state's greeting addresses. */
  userName?: string | null;
  /** Role Astro answers as, named in the welcome. */
  activeRole?: string | null;
  /** Recent conversations listed in the empty state; omitted hides the section. */
  recentThreads?: ThreadView[];
  suggestedActions?: readonly AstroSuggestedAction[];
  onExecutionEvent?: (event: AstroEventInput) => void;
  onFixWithAstro?: (prompt: string) => void;
};

function AssistantBody({
  onViewAllChats,
  children,
  onSendMessage,
  disabled,
  messages,
  onDecide,
  decidingToolCallId,
  streaming,
  onStop,
  statusMessage,
  loadingThread,
  hasOlderMessages,
  loadingOlderMessages,
  onLoadOlderMessages,
  selectedModel,
  onSelectModel,
  activeContext,
  attachments,
  onRemoveAttachment,
  userName,
  onOpenThread,
  activeThreadId,
  recentThreads,
  suggestedActions,
  onExecutionEvent,
  onFixWithAstro,
  activeRole,
  title,
  fileReview,
}: AssistantPanelProps & { onViewAllChats?: () => void }) {
  const hasTranscript = Boolean(children) || Boolean(messages?.length);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [composing, setComposing] = useState(false);
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  const lastMessage = messages?.[messages.length - 1];
  // Signature of the transcript's visible state, so auto-scroll follows both a
  // new message and each streamed delta appended to the last one.
  const transcriptSignal = `${messages?.length ?? 0}:${lastMessage?.content.length ?? 0}`;

  useEffect(() => {
    // Scroll the transcript viewport itself, not an ancestor: a sentinel plus
    // `scrollIntoView` can scroll the page when the panel is inside a scrolling
    // document, which dragged the whole layout. The viewport is the node Radix
    // marks with `data-slot`, and it is the only element that should move.
    const viewport = scrollRef.current?.querySelector<HTMLElement>(
      "[data-slot=scroll-area-viewport]",
    );
    if (viewport) {
      const previous = prependScrollRef.current;
      if (previous) {
        viewport.scrollTop = previous.top + viewport.scrollHeight - previous.height;
        prependScrollRef.current = null;
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
    }
  }, [transcriptSignal, loadingThread]);
  useEffect(() => {
    if (!loadingOlderMessages) prependScrollRef.current = null;
  }, [loadingOlderMessages]);
  // A4: a card that grows after it lands (a code card's Run adds its rows)
  // keeps the end in view while the reader is at the bottom.
  useEffect(() => {
    const viewport = scrollRef.current?.querySelector<HTMLElement>(
      "[data-slot=scroll-area-viewport]",
    );
    const content = viewport?.firstElementChild;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    let pinned = true;
    let lastHeight = content.getBoundingClientRect().height;
    const onScroll = () => {
      pinned = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 24;
    };
    const observer = new ResizeObserver(() => {
      const height = content.getBoundingClientRect().height;
      if (height > lastHeight && pinned && !prependScrollRef.current)
        viewport.scrollTop = viewport.scrollHeight;
      lastHeight = height;
    });
    viewport.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(content);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [loadingThread]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* `h-0` + `flex-1` pins the scroll area to the leftover space in the
          column, so the transcript scrolls inside the panel rather than the
          page growing taller. */}
      <ScrollArea
        ref={scrollRef}
        // The viewport's content box fills the height, so the welcome can
        // pin Recent chats to the bottom (A1).
        className="h-0 min-h-0 flex-1 [container-type:size] [&_[data-slot=scroll-area-viewport]>div]:!flex [&_[data-slot=scroll-area-viewport]>div]:min-h-full [&_[data-slot=scroll-area-viewport]>div]:flex-col"
      >
        <div
          data-file-review={fileReview ? "" : undefined}
          className={cn(
            "flex w-0 min-w-full flex-1 flex-col px-3.5 pt-3.5 pb-[3px] max-sm:px-4 max-sm:pt-3",
            fileReview &&
              "gap-3 [&_[data-slot=user-bubble]]:max-w-[200px] [&_[data-slot=user-bubble]]:rounded-(--radius-card) [&_[data-slot=user-bubble]]:bg-lake [&_[data-slot=user-bubble]]:px-2.5 [&_[data-slot=user-bubble]]:py-[7px] [&_[data-slot=user-bubble]]:text-[var(--text-inverse)]",
          )}
        >
          {hasOlderMessages && !loadingThread ? (
            <Button type="button" variant="ghost" size="sm" className="mb-3 self-center max-sm:h-11"
              disabled={loadingOlderMessages || streaming} onClick={async () => {
                const viewport = scrollRef.current?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
                if (viewport) prependScrollRef.current = { height: viewport.scrollHeight, top: viewport.scrollTop };
                await onLoadOlderMessages?.();
              }}>
              {loadingOlderMessages ? "Loading…" : "Load older messages"}
            </Button>
          ) : null}
          {loadingThread ? (
            <p role="status" className="p-4 text-center type-caption text-muted-foreground">
              Loading conversation…
            </p>
          ) : (
            (children ??
            (hasTranscript ? (
              <MessageList
                messages={messages ?? []}
                onDecide={onDecide}
                decidingToolCallId={decidingToolCallId}
                statusMessage={statusMessage}
                activeContext={activeContext}
                onExecutionEvent={onExecutionEvent}
                onFixWithAstro={onFixWithAstro}
                streaming={streaming}
                onStop={onStop}
                threadId={activeThreadId}
              />
            ) : (
              <AssistantEmptyState
                userName={userName}
                activeRole={activeContext?.role ?? activeRole}
                onSendMessage={onSendMessage}
                onOpenThread={onOpenThread}
                onViewAllChats={onViewAllChats}
                activeThreadId={activeThreadId}
                recentThreads={recentThreads}
                surfaceTitle={title ?? activeContext?.appContext?.surface.title}
                surfaceDetail={surfaceDetailOf(activeContext)}
                suggestedActions={suggestedActions}
                short={composing}
              />
            )))
          )}
          {fileReview?.change && !loadingThread ? (
            <FileChangeCard change={fileReview.change} busy={streaming} />
          ) : null}
        </div>
      </ScrollArea>
      <AssistantComposer
        onComposingChange={setComposing}
        compact={Boolean(fileReview)}
        onSendMessage={onSendMessage}
        streaming={streaming}
        onStop={onStop}
        disabled={disabled}
        selectedModel={selectedModel}
        onSelectModel={onSelectModel}
        attachments={attachments}
        onRemoveAttachment={onRemoveAttachment}
        astroThreadId={activeThreadId ?? null}
        mentionScope={{ database: activeContext?.database, schema: activeContext?.schema }}
        placeholder={
          fileReview
            ? "Ask about this file"
            : title
              ? "Ask about this file, your data or SQL"
              : "Ask about this page, your data or SQL"
        }
      />
    </div>
  );
}

/**
 * 02b change card: the file Astro changed with its line counts, and Reject or
 * Accept, which do what the editor's review bar does for every change.
 */
function FileChangeCard({ change, busy }: { change: AssistantFileChange; busy?: boolean }) {
  return (
    <section
      aria-label={`Astro's changes to ${change.fileName}`}
      className="flex flex-col gap-2 rounded-(--radius-card) border border-border bg-surface px-3 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <GitCompare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">{change.fileName}</span>
        <span className="shrink-0 type-caption text-status-success tabular-nums">+{change.added}</span>
        <span className="shrink-0 type-caption text-status-danger tabular-nums">−{change.removed}</span>
      </div>
      <div className="flex gap-1.5">
        <Button type="button" variant="secondary" size="sm" className="max-sm:h-11" disabled={busy} onClick={change.onReject}>
          Reject
        </Button>
        <Button type="button" size="sm" className="max-sm:h-11" disabled={busy} onClick={change.onAccept}>
          <Check aria-hidden="true" />
          Accept
        </Button>
      </div>
    </section>
  );
}

/** The chat title: the thread's name once it has one, "New chat" before. */
function chatTitle({
  activeThreadId,
  recentThreads,
  messages,
}: Pick<AssistantPanelProps, "activeThreadId" | "recentThreads" | "messages">) {
  const stored = recentThreads?.find(
    (thread) => thread.thread_id === activeThreadId,
  )?.title?.trim();
  if (stored) return stored;
  const firstQuestion = messages?.find((message) => message.role === "user");
  const text = (firstQuestion?.display_text ?? firstQuestion?.content ?? "").trim();
  return text || "New chat";
}

function HeaderButton({
  label,
  className,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className={cn("[&_svg]:size-3.5 max-sm:size-11 max-sm:rounded-[10px] max-sm:text-ink-secondary max-sm:[&_svg]:!size-5", className)}
          {...props}
        />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * SPEC A1 header: 52 high, padding 0 10 0 14, gap 8, bottom border. The
 * Astro mark, the chat title over a line naming what Astro is looking at with
 * the data-protection shield, then History, New chat and Close.
 */
function AssistantHeader({
  onClose,
  onNewChat,
  onOpenThread,
  activeThreadId,
  busy,
  title,
  lookingAt,
  historyOpen,
  onHistoryOpenChange,
  role,
}: {
  onClose: () => void;
  onNewChat?: () => void;
  onOpenThread?: (threadId: string) => void | Promise<void>;
  activeThreadId?: string | null;
  busy?: boolean;
  title: string;
  lookingAt?: string | null;
  historyOpen: boolean;
  onHistoryOpenChange: (open: boolean) => void;
  role?: string | null;
}) {
  const phone = useIsMobile();
  const actions = (
    <>
      {onOpenThread ? (
        <ThreadHistory
          activeThreadId={activeThreadId ?? null}
          onOpenThread={onOpenThread}
          onNewChat={onNewChat}
          open={historyOpen}
          onOpenChange={onHistoryOpenChange}
          // The open conversation was deleted: start a fresh one.
          onDeletedThread={(threadId) => {
            if (threadId === activeThreadId) onNewChat?.();
          }}
          disabled={busy}
        />
      ) : null}
      {onNewChat ? (
        <HeaderButton label="New chat" onClick={onNewChat} disabled={busy}>
          <SquarePen aria-hidden="true" className="size-3.5 max-sm:size-5" />
        </HeaderButton>
      ) : null}
    </>
  );
  if (phone) {
    // P8: on a phone Astro is its own screen. The header names Astro and what
    // it is looking at, as which role; History and New chat sit at the end.
    return (
      <div data-slot="assistant-header" className="flex shrink-0 items-center gap-1 px-4 pt-3 pb-1">
        <button
          type="button"
          aria-label="Close assistant"
          onClick={onClose}
          className="relative grid size-8 shrink-0 place-items-center rounded-[10px] bg-lake-subtle text-lake before:absolute before:-inset-1.5 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Sparkles aria-hidden="true" className="size-[18px]" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          {/* The sheet is already named "Astro" for screen readers. */}
          <p aria-hidden="true" className="type-title-page text-foreground">Astro</p>
          <p className="truncate type-caption text-muted-foreground">
            {lookingAt ? `Looking at ${lookingAt}` : title}
            {role ? ` · ${role}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      </div>
    );
  }
  return (
    <div
      data-slot="assistant-header"
      className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border ps-3.5 pe-2.5"
    >
      <AstroMark />
      <div className="flex min-w-0 flex-1 flex-col">
        <h2 className="truncate type-body-medium text-foreground">{title}</h2>
        <p className="flex min-w-0 items-center gap-1 type-caption text-muted-foreground">
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                className="grid shrink-0 place-items-center rounded-xs text-status-success focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                aria-label="Enterprise data protection"
              >
                <ShieldCheck aria-hidden="true" className="size-[11px]" />
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <a
                href="https://docs.starrocks.io"
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                Enterprise data protection
              </a>{" "}
              applies to this chat.
            </TooltipContent>
          </Tooltip>
          <span className="truncate">
            {lookingAt ? `Astro · ${lookingAt}` : "Astro"}
          </span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {actions}
        <HeaderButton label="Close assistant" onClick={onClose}>
          <X aria-hidden="true" />
        </HeaderButton>
      </div>
    </div>
  );
}

/**
 * 02b header beside a workspace file: 50 high, padding 0 12 0 16, the lake
 * message tile, "Sees this file · as ROLE" over "Astro", then History, New
 * chat and Close.
 */
/** Frame 02b: the tile, "Sees this file · as ROLE", New chat and Close; past chats stay in the full panel. */
function FileReviewHeader({
  role,
  onClose,
  onNewChat,
  busy,
}: {
  role?: string | null;
  onClose: () => void;
  onNewChat?: () => void;
  busy?: boolean;
}) {
  return (
    <div
      data-slot="assistant-header"
      className="flex h-[50px] shrink-0 items-center gap-2 border-b border-border ps-4 pe-3"
    >
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-[8px] bg-tile-lake-bg text-tile-lake"
      >
        <MessageSquare className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <p className="truncate type-caption text-muted-foreground">
          {role ? `Sees this file · as ${role}` : "Sees this file"}
        </p>
        <h2 className="truncate type-body-medium text-foreground">Astro</h2>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {onNewChat ? (
          <HeaderButton label="New chat" onClick={onNewChat} disabled={busy}>
            <Plus aria-hidden="true" />
          </HeaderButton>
        ) : null}
        <HeaderButton label="Close assistant" onClick={onClose}>
          <X aria-hidden="true" />
        </HeaderButton>
      </div>
    </div>
  );
}

export function AssistantPanel(props: AssistantPanelProps) {
  const { open, onOpenChange } = props;
  const isNarrow = useIsNarrowForAssistant();
  const busy = Boolean(props.streaming) || Boolean(props.loadingThread);
  // Live width during a drag, so the panel edge tracks the pointer instead of
  // only snapping to the committed value on release.
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const header = props.fileReview ? (
    <FileReviewHeader
      role={props.activeContext?.role ?? props.activeRole}
      onClose={() => onOpenChange(false)}
      onNewChat={props.onNewChat}
      busy={busy}
    />
  ) : (
    <AssistantHeader
      onClose={() => onOpenChange(false)}
      onNewChat={props.onNewChat}
      onOpenThread={props.onOpenThread}
      activeThreadId={props.activeThreadId}
      busy={busy}
      title={chatTitle(props)}
      lookingAt={props.title ?? props.activeContext?.appContext?.surface.title}
      historyOpen={historyOpen}
      onHistoryOpenChange={setHistoryOpen}
      role={props.activeContext?.role ?? props.activeRole}
    />
  );

  if (isNarrow) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="right"
          // The header has its own Close; the sheet's built-in one is hidden.
          // Compact (RULES §5b, P8): Astro is full screen; Medium: 360 px panel.
          // T4: on a tablet the 360 px card sits over the editor below the
          // page header, 8 px from the edges, without dimming the page.
          className="flex flex-col gap-0 overflow-hidden p-0 sm:top-20 sm:h-[calc(100%-88px)] sm:max-w-[360px] max-sm:inset-0 max-sm:h-full max-sm:w-full max-sm:rounded-none max-sm:border-0 max-sm:type-compact"
          overlayClassName="sm:bg-transparent"
          // Opening lands in the composer, not on the header's first control
          // (which would raise the data-protection tooltip).
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)
              ?.querySelector<HTMLTextAreaElement>('textarea[name="assistant-message"]')
              ?.focus({ preventScroll: true });
          }}
          showCloseButton={false}
        >
          <SheetTitle className="sr-only">Astro</SheetTitle>
          <div className="flex h-full min-h-0 flex-col">
            {header}
            <AssistantBody {...props} onViewAllChats={props.onOpenThread ? () => setHistoryOpen(true) : undefined} />
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  // Beside a file under review (02b) the panel opens 300 px wide until it is resized.
  const committedWidth =
    props.fileReview && (props.width ?? ASSISTANT_DEFAULT_WIDTH) === ASSISTANT_DEFAULT_WIDTH
      ? ASSISTANT_FILE_REVIEW_WIDTH
      : (props.width ?? ASSISTANT_DEFAULT_WIDTH);
  const width = previewWidth ?? committedWidth;
  const displayWidth = open ? width : 0;
  const dragging = previewWidth !== null;

  return (
    // The wrapper animates its width so the panel slides rather than blinking
    // in and out. The width is inline (a drag-resized value cannot be a static
    // class) and the transition is suspended while dragging so the edge tracks
    // the pointer instead of lagging behind it. `h-full` + `min-h-0` are what
    // bound the transcript's scroll area to the viewport. The aside stays
    // mounted while closed, so `inert` (not unmounting) keeps its transcript
    // and controls out of the tab order and off the accessibility tree.
    <div
      data-state={open ? "open" : "closed"}
      style={{ width: displayWidth }}
      className={cn(
        "relative h-full min-h-0 shrink-0 overflow-hidden",
        !dragging &&
          "transition-[width] duration-200 ease-in-out motion-reduce:transition-none",
      )}
    >
      {open && props.onResize ? (
        <PanelResizeHandle
          width={committedWidth}
          onResize={props.onResize}
          onPreview={setPreviewWidth}
        />
      ) : null}
      <aside
        id="assistant-panel"
        aria-label="Astro"
        inert={!open}
        style={{ width }}
        className="flex h-full min-h-0 flex-col border-l border-border bg-surface"
      >
        {header}
        <AssistantBody {...props} onViewAllChats={props.onOpenThread ? () => setHistoryOpen(true) : undefined} />
      </aside>
    </div>
  );
}
