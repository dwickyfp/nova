import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth-store";
import { byPriority, humanize } from "./format";
import { newspaperApi, type Newspaper, type Story } from "./newspaper-api";

const REFRESH_MS = 60_000;

export function newspaperKey(epoch: number, edition?: string) {
  return ["newspaper", epoch, edition ?? "latest"] as const;
}

/**
 * The reader's edition. The page and the top bar's edition controls share this
 * one query, so the edition number and the paper never disagree.
 */
export function useNewspaper(edition?: string) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const query = useQuery({
    queryKey: newspaperKey(epoch, edition),
    queryFn: ({ signal }) => newspaperApi.read(edition, signal),
    staleTime: 0,
    gcTime: 60_000,
    retry: false,
    // A new pressing arrives by itself while the page is on screen; the server
    // answers from the reader's recent access proof, so this stays cheap.
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  return { ...query, epoch };
}

/** The masthead name a desk's News settings give; the first named desk wins, else "News". */
export function paperName(paper?: Newspaper | null): string {
  return paper?.sections.find((section) => section.paper_name)?.paper_name ?? "News";
}

/** Every story the reader can read, in the server's order for them. */
export function allStories(paper: Newspaper | undefined): Story[] {
  return (paper?.sections ?? []).flatMap((section) => section.stories).sort(byPriority);
}

/** The paper's edition number: the newest of its views. */
export function editionNumber(paper: Newspaper | undefined): number | null {
  if (!paper) return null;
  if (paper.edition_number) return paper.edition_number;
  const numbers = paper.sections.map((section) => section.number ?? 0).filter(Boolean);
  return numbers.length ? Math.max(...numbers) : null;
}

// Where the reader is in the paper, for the breadcrumb in Studio's top bar.
// The page reports it as the reader scrolls; the top bar only reads it.
type Place = { desk: string | null; story: string | null };
let place: Place = { desk: null, story: null };
const listeners = new Set<() => void>();

export function reportNewsPlace(next: Place) {
  if (next.desk === place.desk && next.story === place.story) return;
  place = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The breadcrumb for News: the desk being read and the open story's headline. */
export function useNewsCrumbs(alerts: boolean): string[] {
  const current = useSyncExternalStore(subscribe, () => place, () => place);
  if (alerts) return ["News", "Monitor alerts"];
  const crumbs = ["News"];
  if (current.desk) crumbs.push(humanize(current.desk));
  if (current.story) {
    const headline = current.story;
    crumbs.push(headline.length > 28 ? `${headline.slice(0, 27).trimEnd()}…` : headline);
  }
  return crumbs;
}
