import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api-client";

export type Period = "today" | "7d" | "30d";
export type Compare = "previous" | "last_week";
export type MetricId = "queries" | "rows" | "failed_tasks" | "ai_tokens";
export type SectionId = "metrics" | "query_volume" | "pinned" | "recent_work" | "activity" | "suggestions";
export type PinKind = "file" | "dashboard" | "agent" | "semantic_view";

export type Figure = { value: number | null; previous: number | null };

/** `/home/summary`: the caller's own figures over a window and its comparison. */
export type HomeSummary = {
  period: Period;
  compare: Compare;
  window_start: string;
  window_end: string;
  queries: Figure;
  rows: Figure;
  failed_tasks: Figure;
  ai_tokens: Figure;
};

export type ActivityItem = {
  id: string;
  user_name: string | null;
  text: string;
  kind: string;
  event_time: string;
};

export type ActivityResponse = { items: ActivityItem[]; scope: "all" | "own" };

export type Pin = { kind: PinKind; id: string };
export type Pins = { items: Pin[] };

export type HomeLayout = {
  order: SectionId[];
  hidden: SectionId[];
  period: Period;
  hidden_metrics: MetricId[];
};

export const MAX_PINS = 12;
export const DEFAULT_LAYOUT: HomeLayout = {
  order: ["metrics", "query_volume", "pinned", "recent_work", "activity", "suggestions"],
  hidden: ["suggestions"],
  period: "today",
  hidden_metrics: [],
};

function timeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function useHomeSummary(period: Period, compare: Compare) {
  return useQuery<HomeSummary>({
    queryKey: ["home", "summary", period, compare],
    queryFn: () =>
      api.get<HomeSummary>(
        `/home/summary?${new URLSearchParams({ period, compare, tz: timeZone() })}`,
      ),
    staleTime: 60_000,
  });
}

export function useHomeActivity() {
  return useQuery<ActivityResponse>({
    queryKey: ["home", "activity"],
    queryFn: () => api.get<ActivityResponse>("/home/activity?limit=6"),
    staleTime: 60_000,
  });
}

export function usePins() {
  return useQuery<Pins>({ queryKey: ["home", "pins"], queryFn: () => api.get<Pins>("/home/pins") });
}

export function useSavePins() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (pins: Pins) => api.put<Pins>("/home/pins", pins),
    onMutate: async (pins) => {
      await client.cancelQueries({ queryKey: ["home", "pins"] });
      const before = client.getQueryData<Pins>(["home", "pins"]);
      client.setQueryData(["home", "pins"], pins);
      return { before };
    },
    onError: (_error, _pins, context) => client.setQueryData(["home", "pins"], context?.before),
    onSettled: () => client.invalidateQueries({ queryKey: ["home", "pins"] }),
  });
}

export function useHomeLayout() {
  return useQuery<HomeLayout>({
    queryKey: ["home", "layout"],
    queryFn: () => api.get<HomeLayout>("/home/layout"),
    placeholderData: DEFAULT_LAYOUT,
  });
}

export function useSaveLayout() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (layout: HomeLayout) => api.put<HomeLayout>("/home/layout", layout),
    onSuccess: (layout) => client.setQueryData(["home", "layout"], layout),
  });
}

export function samePin(a: Pin, b: Pin): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** A run line names its task; everything else names who did it. */
export function activitySentence(item: ActivityItem): string {
  if (item.kind === "task_graph_run" || !item.user_name) return item.text;
  const who = item.user_name.charAt(0).toUpperCase() + item.user_name.slice(1);
  return `${who} ${item.text}`;
}
