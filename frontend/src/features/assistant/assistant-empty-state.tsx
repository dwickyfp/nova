import { ArrowRight, FileCode, Gauge, MessageSquare, MessageSquareText, Table2, Wrench, type LucideIcon } from "lucide-react";
import { GREETING } from "@/features/studio/greeting";
import { useClientDaypart } from "@/features/studio/use-client-daypart";
import { cn } from "@/lib/utils";
import { useApprovalMode } from "./approval-mode";
import { AstroMark } from "./astro-mark";
import { formatWhen } from "./relative-time";
import type { ThreadView } from "./thread-client";
import type { AstroSuggestedAction } from "./surface-registry";

export type AssistantEmptyStateProps = {
  /** First name (or username) the greeting addresses; null greets by the hour alone. */
  userName?: string | null;
  /** The role Astro answers as, named in the introduction. */
  activeRole?: string | null;
  /** Sends a starter prompt. */
  onSendMessage?: (message: string) => void;
  /** Switches the conversation to an existing thread. */
  onOpenThread?: (threadId: string) => void | Promise<void>;
  /** Opens the full chat history. Absent hides "View all". */
  onViewAllChats?: () => void;
  /**
   * Recent conversations to list. Empty or absent hides the section; the panel
   * supplies these from its provider so a bare panel never reaches for data it
   * cannot fetch.
   */
  recentThreads?: ThreadView[];
  /** The thread currently open, highlighted in the list. */
  activeThreadId?: string | null;
  /** The page or file Astro is looking at, shown in the context card. */
  surfaceTitle?: string | null;
  /** Database and schema of that page, shown under its name. */
  surfaceDetail?: string | null;
  suggestedActions?: readonly AstroSuggestedAction[];
  /**
   * A6b, A6c, A7: while a question is drafted or a composer menu is open, the
   * welcome stops after the context card so the menu and draft stand alone.
   */
  short?: boolean;
};

export const ASSISTANT_TOUR_PROMPT = "What can you help me do here?";

const MAX_RECENT_TITLE_LENGTH = 36;
const MAX_RECENT = 3;
const MAX_SUGGESTIONS = 3;

function displayTitle(title: string): string {
  const value = title.trim() || "New conversation";
  const characters = Array.from(value);
  if (characters.length <= MAX_RECENT_TITLE_LENGTH) return value;
  return `${characters.slice(0, MAX_RECENT_TITLE_LENGTH).join("").trimEnd()}…`;
}

const ACTION_ICON: Record<NonNullable<AstroSuggestedAction["icon"]>, LucideIcon> = {
  "file-code": FileCode,
  gauge: Gauge,
  table: Table2,
  wrench: Wrench,
};

const rowFocus =
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset";

/**
 * A1 welcome (RULES §10d): the Astro mark, the greeting, one sentence on what
 * Astro does here and as which role, the page it is looking at, up to three
 * "Try asking" rows from the page, then Recent chats at the bottom.
 */
export function AssistantEmptyState({
  userName,
  activeRole,
  onSendMessage,
  onOpenThread,
  onViewAllChats,
  recentThreads,
  activeThreadId,
  surfaceTitle,
  surfaceDetail,
  suggestedActions,
  short = false,
}: AssistantEmptyStateProps) {
  const recent = (recentThreads ?? []).slice(0, MAX_RECENT);
  const name = userName?.trim();
  const daypart = useClientDaypart();
  const canStart = Boolean(onSendMessage);
  const pageActions = suggestedActions?.slice(0, MAX_SUGGESTIONS) ?? [];
  const actions: AstroSuggestedAction[] = pageActions.length
    ? pageActions
    : [{ label: ASSISTANT_TOUR_PROMPT, prompt: ASSISTANT_TOUR_PROMPT }];
  const role = activeRole?.trim();
  // The promise follows this chat's approval mode (A6c).
  const askAll = useApprovalMode(activeThreadId ?? null) === "need_approval";

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
      <div className="h-5 shrink-0" aria-hidden="true" />
      <AstroMark size="lg" />
      <h2 className="mt-3.5 type-title-page text-foreground">
        {GREETING[daypart]}
        {name ? `, ${name}` : ""}
      </h2>
      <p className="type-body text-ink-secondary">
        I'm Astro. I can explain, write and fix SQL, and look up the data
        {role ? ` ${role}` : " your role"} can see.{" "}
        {askAll ? "I ask before running anything." : "I ask before changing anything."}
      </p>

      {surfaceTitle ? (
        <div className="flex min-h-10 w-full min-w-0 items-center gap-2.5 rounded-lg bg-subtle px-2.5 py-1">
          <FileCode aria-hidden="true" className="size-[15px] shrink-0 text-lake" />
          <div className="flex min-w-0 flex-1 flex-col">
            <p className="truncate type-body-medium text-foreground">
              Looking at {surfaceTitle}
            </p>
            {surfaceDetail ? (
              <p className="truncate type-caption text-muted-foreground">
                {surfaceDetail}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {canStart && !short ? (
        <div className="flex w-full min-w-0 flex-col">
          <p className="type-caption text-muted-foreground">Try asking</p>
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              onClick={() => onSendMessage?.(action.prompt)}
              className={cn(
                "group flex min-h-[34px] w-full min-w-0 items-center gap-2.5 border-b border-border text-start transition-colors hover:bg-subtle max-sm:min-h-11",
                rowFocus,
              )}
            >
              {(() => {
                const Icon = action.icon ? ACTION_ICON[action.icon] : MessageSquareText;
                return <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
              })()}
              <span className="min-w-0 flex-1 truncate type-body text-foreground">
                {action.label}
              </span>
              <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : null}

      <div className="min-h-4 flex-1" aria-hidden="true" />

      {recent.length > 0 && !short ? (
        <div className="flex w-full min-w-0 flex-col gap-0.5">
          <div className="flex items-center">
            <p className="flex-1 type-caption text-muted-foreground">Recent chats</p>
            {onViewAllChats ? (
              <button
                type="button"
                onClick={onViewAllChats}
                className="rounded-xs type-caption text-lake hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                View all
              </button>
            ) : null}
          </div>
          <ul className="flex w-full min-w-0 flex-col gap-0.5">
            {recent.map((thread) => (
              <li key={thread.thread_id} className="w-full min-w-0">
                <button
                  type="button"
                  title={thread.title?.trim() || "New conversation"}
                  disabled={!onOpenThread}
                  aria-current={thread.thread_id === activeThreadId ? "true" : undefined}
                  onClick={() => void onOpenThread?.(thread.thread_id)}
                  className={cn(
                    "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-sm px-1.5 text-start transition-colors max-sm:min-h-11",
                    "hover:bg-muted disabled:cursor-default disabled:hover:bg-transparent",
                    thread.thread_id === activeThreadId && "bg-selected",
                    rowFocus,
                  )}
                >
                  <MessageSquare
                    aria-hidden="true"
                    className="size-[13px] shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">
                    {displayTitle(thread.title)}
                  </span>
                  <span className="shrink-0 whitespace-nowrap type-caption text-muted-foreground">
                    {formatWhen(thread.updated_at)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
