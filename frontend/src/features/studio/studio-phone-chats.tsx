import { useMemo, useState } from "react";
import { MessageSquare, Search, SquarePen } from "lucide-react";
import type { Agent, AgentThread } from "@/features/agents/api";
import { PhoneRootBar, tapIconClass } from "./studio-phone-shell";
import { PhoneTouchRow } from "./phone-sheet";

const DAY = 86_400_000;

type Group = { label: "Today" | "This week" | "Earlier"; threads: AgentThread[] };

/** Today, the six days before it, and everything older (frame M5). */
function groupThreads(threads: AgentThread[], now: Date): Group[] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const groups: Group[] = [
    { label: "Today", threads: [] },
    { label: "This week", threads: [] },
    { label: "Earlier", threads: [] },
  ];
  for (const thread of threads) {
    const at = Date.parse(thread.updated_at);
    const index = Number.isNaN(at) || at < today - 6 * DAY ? 2 : at >= today ? 0 : 1;
    groups[index].threads.push(thread);
  }
  return groups.filter((group) => group.threads.length > 0);
}

/** "14:20" today, "Mon" this week, "Nov 24" before. */
function when(iso: string, group: Group["label"]): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  if (group === "Today") return at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (group === "This week") return at.toLocaleDateString(undefined, { weekday: "short" });
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Frame M5: on a phone, History opens the chat list as a page of the Chat
 * tab: a search field, then Today, This week and Earlier with 56 px rows
 * naming the agent and the time of the last change.
 */
export function PhoneChatList({
  threads,
  agents,
  onOpen,
  onNewChat,
}: {
  threads: AgentThread[];
  agents: Agent[];
  onOpen: (threadId: string) => void;
  onNewChat: () => void;
}) {
  const [query, setQuery] = useState("");
  const names = useMemo(() => new Map(agents.map((agent) => [agent.agent_id, agent.name])), [agents]);
  const term = query.trim().toLowerCase();
  const groups = groupThreads(
    term ? threads.filter((thread) => (thread.title || "Untitled chat").toLowerCase().includes(term)) : threads,
    new Date(),
  );

  return (
    <div data-slot="phone-chat-list" className="flex min-h-0 flex-1 flex-col bg-surface">
      <PhoneRootBar
        title="Chats"
        subtitle="Opened from History"
        actions={
          <button type="button" aria-label="New chat" className={tapIconClass} onClick={onNewChat}>
            <SquarePen aria-hidden="true" />
          </button>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-4 pt-3 pb-4">
        <label className="flex h-11 shrink-0 items-center gap-2 rounded-xl bg-muted px-3">
          <Search aria-hidden="true" className="size-[18px] shrink-0 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search chats"
            aria-label="Search chats"
            className="min-w-0 flex-1 bg-transparent text-[16px] leading-[22px] text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none"
          />
        </label>
        {groups.length === 0 ? (
          <p role="status" className="py-6 text-center text-[14px] leading-5 text-muted-foreground">
            {term ? "No chats match your search." : "No chats yet. Start one with New chat."}
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.label} aria-label={group.label} className="flex flex-col gap-1.5">
              <h2 className="pt-2 pb-0.5 type-caption-medium text-muted-foreground">{group.label}</h2>
              <div className="flex flex-col">
                {group.threads.map((thread, index) => (
                  <PhoneTouchRow
                    key={thread.thread_id}
                    icon={<MessageSquare aria-hidden="true" />}
                    tone="slate"
                    title={thread.title || "Untitled chat"}
                    sub={[thread.agent_id ? names.get(thread.agent_id) : null, when(thread.updated_at, group.label)].filter(Boolean).join(" · ")}
                    last={index === group.threads.length - 1}
                    onSelect={() => onOpen(thread.thread_id)}
                  />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
