import { ArrowRight, LayoutTemplate, MessageSquare, MessageSquareText, SquareFunction, WandSparkles } from "lucide-react";
import type { AgentThread } from "@/features/agents/api";
import { GREETING } from "../greeting";
import { relativeUpdatedAt } from "../thread-time";
import { useClientDaypart } from "../use-client-daypart";

/** D6: four starting points that each name something Astro can do on a dashboard. */
const STARTERS = [
  { icon: WandSparkles, text: "Make this page match our brand" },
  { icon: SquareFunction, text: "Add a calculated field" },
  { icon: MessageSquareText, text: "Explain what changed this week" },
  { icon: LayoutTemplate, text: "Tidy the layout and align visuals" },
];

/**
 * Astro's empty state beside a dashboard (frame D6): a greeting, "Ask Astro"
 * starting points as quiet rows, then the latest Astro chats.
 */
export function DatavizGreeting({
  displayName,
  dashboardTitle,
  onPick,
  recentChats = [],
  onOpenThread,
}: {
  displayName?: string | null;
  dashboardTitle?: string | null;
  onPick?: (text: string) => void;
  recentChats?: AgentThread[];
  onOpenThread?: (threadId: string) => void;
}) {
  const daypart = useClientDaypart();
  const name = displayName?.trim().split(/\s+/)[0];
  return (
    <section aria-label="Dataviz assistant" className="flex flex-col gap-3.5 pt-1.5">
      <div className="flex flex-col gap-1">
        <h1 className="type-title-page text-foreground">
          {GREETING[daypart]}
          {name ? `, ${name}` : ""}
        </h1>
        <p className="type-body text-muted-foreground">
          {dashboardTitle ? `How can I help with ${dashboardTitle}?` : "Open a dashboard to work on it together."}
        </p>
      </div>
      {onPick ? (
        <div className="flex flex-col">
          <h2 className="pb-1.5 type-caption text-muted-foreground">Ask Astro</h2>
          {STARTERS.map(({ icon: Icon, text }) => (
            <button
              key={text}
              type="button"
              onClick={() => onPick(text)}
              className="group flex h-[34px] items-center gap-2 border-b border-divider text-start transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate type-body text-foreground">{text}</span>
              <ArrowRight aria-hidden="true" className="size-[13px] shrink-0 text-disabled group-hover:text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : null}
      {recentChats.length > 0 && onOpenThread ? (
        <div className="flex flex-col gap-1">
          <h2 className="pb-1 type-caption text-muted-foreground">Recent chats</h2>
          {recentChats.slice(0, 3).map((thread) => (
            <button
              key={thread.thread_id}
              type="button"
              onClick={() => onOpenThread(thread.thread_id)}
              className="flex h-7 items-center gap-2 rounded-xs text-start hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <MessageSquare aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">{thread.title || "Untitled"}</span>
              <span className="shrink-0 type-caption text-muted-foreground">{relativeUpdatedAt(thread.updated_at)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
