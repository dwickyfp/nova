import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCode, Layers, LayoutDashboard, MessageSquare, NotebookPen } from "lucide-react";
import { agentsApi } from "@/features/agents/api";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { useDashboards } from "@/features/native-dataviz/dashboard/hooks";
import { formatCount, formatRelativeTime, toTime, workspaceEntryType, type WorkspaceTreeResponse } from "./home-data";
import type { Pin as PinRef } from "./home-api";

export type PinTone = "lake" | "green" | "amber" | "teal";

/** Something the caller can open and pin, resolved from its owner's list. */
export type Pinnable = {
  ref: PinRef;
  title: string;
  /** Pinned card caption (frame 01): kind and what changed. */
  caption: string;
  /** Pin picker caption (frame 01e): kind and where it lives. */
  pickerCaption: string;
  icon: typeof FileCode;
  tone: PinTone;
  to: string;
  search?: Record<string, string>;
  sortTime: number;
  section: "recent" | "agents";
};

/** "SQL file · Sales": the kind and the file's own folder. */
function folderCaption(kind: string, path: string | null | undefined): string {
  const parts = (path ?? "").split("/").map((part) => part.trim()).filter(Boolean);
  const folder = parts[parts.length - 1];
  return folder ? `${kind} · ${folder}` : kind;
}

/**
 * Everything the caller may pin, from the owners that already govern it:
 * workspace files, dashboards their role opens, agents and semantic views.
 * A pin whose item the caller can no longer see simply does not resolve.
 */
export function usePinnables(workspace: WorkspaceTreeResponse | undefined) {
  const dashboards = useDashboards();
  const agents = useQuery({ queryKey: ["home", "pin-agents"], queryFn: () => agentsApi.list(), staleTime: 60_000 });
  const views = useQuery({
    queryKey: ["home", "pin-semantic-views"],
    queryFn: () => semanticViewsApi.list(),
    staleTime: 60_000,
  });

  return useMemo(() => {
    const now = Date.now();
    const items: Pinnable[] = [];
    for (const entry of workspace?.entries ?? []) {
      if (entry.entry_type !== "file") continue;
      const notebook = workspaceEntryType(entry.name) === "notebook";
      const edited = entry.updated_at ?? entry.created_at;
      items.push({
        ref: { kind: "file", id: entry.id },
        title: entry.name,
        caption: `${notebook ? "Notebook" : "Workspace"} · edited ${formatRelativeTime(edited, now)}`,
        pickerCaption: folderCaption(notebook ? "Notebook" : "SQL file", entry.path),
        icon: notebook ? NotebookPen : FileCode,
        tone: "lake",
        to: "/workspaces",
        search: { file: entry.id },
        sortTime: toTime(edited),
        section: "recent",
      });
    }
    for (const entry of dashboards.entries) {
      items.push({
        ref: { kind: "dashboard", id: entry.resource_id },
        title: entry.title,
        caption: withCount("Dashboard", entry.widget_count, "widget", entry.space.name),
        pickerCaption: withCount("Dashboard", entry.widget_count, "widget", entry.space.name),
        icon: LayoutDashboard,
        tone: "teal",
        to: "/studio",
        search: { tab: "dataviz", dashboard: entry.resource_id, space: entry.space.id },
        sortTime: toTime(entry.updated_at),
        section: "recent",
      });
    }
    for (const agent of agents.data?.agents ?? []) {
      items.push({
        ref: { kind: "agent", id: agent.agent_id },
        title: agent.name,
        caption: withCount("Agent", agent.question_count, "question"),
        pickerCaption: withCount("Agent", agent.question_count, "question"),
        icon: MessageSquare,
        tone: "amber",
        to: "/studio",
        search: { agent: agent.agent_id },
        sortTime: 0,
        section: "agents",
      });
    }
    for (const view of views.data ?? []) {
      items.push({
        ref: { kind: "semantic_view", id: view.id },
        title: view.name,
        caption: withCount("Semantic view", view.metric_count, "metric"),
        pickerCaption: withCount("Semantic view", view.metric_count, "metric", view.database_name),
        icon: Layers,
        tone: "green",
        to: `/semantic-views/${encodeURIComponent(view.id)}`,
        sortTime: toTime(view.updated_at),
        section: "recent",
      });
    }
    return {
      items,
      loading: dashboards.pending || agents.isLoading || views.isLoading,
    };
  }, [agents.data, agents.isLoading, dashboards.entries, dashboards.pending, views.data, views.isLoading, workspace]);
}

/** "Dashboard · 14 widgets"; without a count, the fallback place or the kind alone. */
function withCount(kind: string, count: number | null | undefined, noun: string, fallback?: string): string {
  if (typeof count === "number") return `${kind} · ${formatCount(count)} ${noun}${count === 1 ? "" : "s"}`;
  return fallback ? `${kind} · ${fallback}` : kind;
}
