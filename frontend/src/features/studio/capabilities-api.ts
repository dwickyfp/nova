import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";

/**
 * Studio Capabilities (frames C1–C4): the caller's skills with their switch
 * and 30-day use, the administrator's connectors with the caller's switches,
 * and every memory kept under the active role.
 */

export type CapabilitySkill = {
  skill_id: string | null;
  name: string;
  description: string;
  /** mine: the caller's own; shared: a team's; builtin: a platform skill. */
  source: "mine" | "shared" | "builtin";
  shared_with: string | null;
  read_only: boolean;
  enabled: boolean;
  /** Chats that loaded the skill in the last 30 days, under the active role. */
  used_30d: number;
};

export type ConnectorToolPermission = "allow" | "never";

export type CapabilityConnector = {
  server_id: string;
  name: string;
  description: string;
  /** listed: chats can use it; disabled: the administrator turned it off. */
  status: "listed" | "disabled";
  /** The caller's own switch. */
  enabled: boolean;
  tools: { tool_id: string; name: string; description: string; permission: ConnectorToolPermission }[];
};

export type StudioMemory = {
  memory_id: string;
  fact: string;
  scope: "all_chats" | "this_agent";
  agent_id: string | null;
  agent_name: string | null;
  source: "chat" | "manual";
  source_thread_id: string | null;
  source_title: string | null;
  shared_definition: boolean;
  created_at: string;
  updated_at: string;
};

export type MemoryPage = {
  memories: StudioMemory[];
  total: number;
  offset: number;
  limit: number;
  enabled: boolean;
};

export type MemorySummary = { count: number; enabled: boolean };

/** The switches Capabilities saves as Studio preferences. */
export type CapabilityPreferences = {
  memory_enabled?: boolean;
  disabled_skills?: string[];
  disabled_connectors?: string[];
  connector_tools?: Record<string, ConnectorToolPermission>;
};

export const capabilitiesApi = {
  skills: () =>
    api.get<{ skills: CapabilitySkill[]; count: number; usage_days: number }>(
      "/agents/studio/capabilities/skills",
    ),
  connectors: () =>
    api.get<{ connectors: CapabilityConnector[]; count: number; can_manage: boolean }>(
      "/agents/studio/capabilities/connectors",
    ),
  memories: (offset: number, limit: number) =>
    api.get<MemoryPage>(`/agents/studio/memories?offset=${offset}&limit=${limit}`),
  memorySummary: () => api.get<MemorySummary>("/agents/studio/memories/summary"),
  addMemory: (body: { fact: string; scope: StudioMemory["scope"]; agent_id?: string | null }) =>
    api.post<{ memory_id: string }>("/agents/studio/memories", body),
  editMemory: (memoryId: string, fact: string) =>
    api.patch<void>(`/agents/studio/memories/${encodeURIComponent(memoryId)}`, { fact }),
  deleteMemory: (memoryId: string) =>
    api.delete<void>(`/agents/studio/memories/${encodeURIComponent(memoryId)}`),
  clearMemory: () => api.delete<{ removed: number }>("/agents/studio/memories"),
  savePreferences: (body: CapabilityPreferences) =>
    api.patch<CapabilityPreferences>("/agents/studio/settings", body),
};

/** Query keys. Every memory key starts with ["studio", "memory"]. */
export const capabilityKeys = {
  skills: (owner?: string, epoch?: number) => ["studio", "capability-skills", owner, epoch] as const,
  connectors: (owner?: string, epoch?: number) =>
    ["studio", "capability-connectors", owner, epoch] as const,
  memories: (owner?: string, epoch?: number, offset = 0, limit = 50) =>
    ["studio", "memory", "list", owner, epoch, offset, limit] as const,
  memorySummary: (owner?: string, epoch?: number) =>
    ["studio", "memory", "summary", owner, epoch] as const,
};

/**
 * How many things Astro remembers about the caller under the active role, and
 * whether chats use memory. Feeds the composer's memory indicator and the
 * account menu's "N saved".
 */
export function useMemorySummary(enabled = true) {
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  return useQuery({
    queryKey: capabilityKeys.memorySummary(owner, epoch),
    queryFn: capabilitiesApi.memorySummary,
    enabled,
    staleTime: 30_000,
  });
}

/** Up to 999 in full, then "1.2K". */
export function compactCount(value: number): string {
  if (value < 1000) return String(value);
  const thousands = value / 1000;
  return `${thousands >= 10 ? Math.round(thousands) : Math.round(thousands * 10) / 10}K`;
}
