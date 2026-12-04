import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCode, Layers, LayoutDashboard, MessageSquare, NotebookPen } from "lucide-react";
import { agentsApi } from "@/features/agents/api";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { useDashboards } from "@/features/native-dataviz/dashboard/hooks";
import { formatRelativeTime, toTime, workspaceEntryType, type WorkspaceTreeResponse } from "./home-data";
import type { Pin as PinRef } from "./home-api";

export type PinTone = "lake" | "green" | "amber" | "teal";

/** Something the caller can open and pin, resolved from its owner's list. */
export type Pinnable = {
  ref: PinRef;
  title: string;
  caption: string;
  icon: typeof FileCode;
  tone: PinTone;
  to: string;
  search?: Record<string, string>;
  sortTime: number;
  section: "recent" | "agents";
};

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
        caption: `Dashboard · ${entry.space.name}`,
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
        caption: "Agent",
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
        caption: "Semantic view",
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

