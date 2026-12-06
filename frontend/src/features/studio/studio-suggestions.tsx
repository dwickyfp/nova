import { useQuery } from "@tanstack/react-query";
import { ChartLine, ChevronRight, DollarSign, MapPin, Users, type LucideIcon } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";

/** A verified question of a Semantic View the caller can read, with where it comes from. */
export type SuggestedQuestion = { question: string; view: string; metric: string };

export const suggestionsApi = {
  list: (agentId: string | null) =>
    api.get<{ questions: SuggestedQuestion[] }>(
      `/search/suggested-questions${agentId ? `?agent_id=${encodeURIComponent(agentId)}` : ""}`,
    ),
};

/**
 * The welcome page's suggestions: the verified questions of the Semantic
 * Views the active role can read (the server checks each view as the caller),
 * falling back to the agent's own sample questions when there are none.
 */
export function useSuggestedQuestions(agentId: string | null, fallback: string[]): SuggestedQuestion[] {
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null);
  const query = useQuery({
    queryKey: ["studio", "suggested-questions", role, agentId],
    queryFn: async () => (await suggestionsApi.list(agentId)) ?? { questions: [] },
    enabled: Boolean(agentId),
    staleTime: 60_000,
    retry: false,
  });
  const found = query.data?.questions ?? [];
  return found.length ? found : fallback.map((question) => ({ question, view: "", metric: "" }));
}

/** "sales_semantic · refunds": the view and metric a suggestion was verified on (frame M1). */
export function suggestionSource(item: SuggestedQuestion): string {
  return [item.view, item.metric].filter(Boolean).join(" · ");
}

const ICONS: Array<[RegExp, LucideIcon]> = [
  [/financ|margin|cost|revenue|profit|price|fee/i, DollarSign],
  [/customer|member|churn|loyal|people|user/i, Users],
  [/store|city|region|branch|location/i, MapPin],
];

/** The tile icon follows the subject of the view (frames M1 and L1: sales, finance, customers, stores). */
export function suggestionIcon(item: SuggestedQuestion): LucideIcon {
  const subject = `${item.view} ${item.metric}`;
  return ICONS.find(([pattern]) => pattern.test(subject))?.[1] ?? ChartLine;
}

/**
 * mkit `touchRow` list of frame M1: rows 60 high, padding 0 4, gap 12, a
 * border/subtle hairline between rows, a 32 px lake tile, Body/Medium title
 * over a muted Caption source and a 16 px chevron.
 */
export function PhoneSuggestedQuestions({
  questions,
  onPick,
}: {
  questions: SuggestedQuestion[];
  onPick: (question: string) => void;
}) {
  return (
    <section aria-labelledby="suggested-questions" className="flex flex-col gap-3">
      <h2 id="suggested-questions" className="pt-2 pb-0.5 type-caption-medium text-muted-foreground">
        Suggested questions
      </h2>
      <ul className="flex flex-col">
        {questions.slice(0, 3).map((item, index, shown) => {
          const Icon = suggestionIcon(item);
          const source = suggestionSource(item);
          return (
            <li key={item.question}>
              <button
                type="button"
                onClick={() => onPick(item.question)}
                className={cn(
                  "flex h-[60px] w-full items-center gap-3 px-1 text-start hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                  index < shown.length - 1 && "border-b border-divider",
                )}
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-tile-lake-bg text-tile-lake">
                  <Icon aria-hidden="true" className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className="truncate text-[14px] leading-5 font-medium text-foreground">{item.question}</span>
                  {source ? <span className="truncate text-[12px] leading-4 text-muted-foreground">{source}</span> : null}
                </span>
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
