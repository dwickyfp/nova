import { useQuery } from "@tanstack/react-query";
import { ChevronRight, MessageSquare } from "lucide-react";
import { agentsApi } from "@/features/agents/api";
import { useAssistant } from "@/features/assistant/assistant-provider";

/** Most questions the card lists. */
const LIMIT = 4;

/**
 * Frame 01b "Astro suggestions": questions worth asking about your data. They
 * are the sample questions of the agents your role can use; choosing one asks
 * Astro, which answers as your active role.
 */
export function AstroSuggestionsCard() {
  const { askAstro } = useAssistant();
  // Same query as the pin picker, so Home lists agents once.
  const agents = useQuery({ queryKey: ["home", "pin-agents"], queryFn: () => agentsApi.list(), staleTime: 60_000 });
  const questions = [
    ...new Set((agents.data?.agents ?? []).flatMap((agent) => agent.sample_questions ?? []).map((q) => q.trim())),
  ]
    .filter(Boolean)
    .slice(0, LIMIT);

  return (
    <section
      aria-labelledby="home-suggestions-title"
      className="flex w-full shrink-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 md:w-[296px] lg:w-[360px]"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id="home-suggestions-title" className="type-title-section text-foreground">
          Astro suggestions
        </h2>
        <p className="type-caption text-muted-foreground">Questions worth asking about your data</p>
      </div>
      {agents.isLoading ? (
        <p className="type-caption text-muted-foreground">Loading suggestions…</p>
      ) : agents.isError ? (
        <p className="type-caption text-muted-foreground">Suggestions could not be loaded.</p>
      ) : questions.length === 0 ? (
        <p className="type-caption text-muted-foreground">
          No suggestions yet. Agents your role can use add example questions here.
        </p>
      ) : (
        <ul className="-mx-1.5 flex flex-col gap-1">
          {questions.map((question) => (
            <li key={question}>
              <button
                type="button"
                onClick={() => void askAstro(question)}
                className="group flex min-h-8 w-full items-center gap-2.5 rounded-md px-1.5 text-start transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate type-body text-foreground">{question}</span>
                <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
