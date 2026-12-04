/**
 * The Capabilities pages and their breadcrumb labels, shared by the page and
 * the top bar. Three are tabs; "upload" is the Upload a skill page (C2), which
 * keeps the Skills tab selected.
 */
export type CapabilityTab = "skills" | "connectors" | "memory" | "upload";

export const CAPABILITY_TABS = ["skills", "connectors", "memory"] as const;

export const CAPABILITY_LABEL: Record<CapabilityTab, string> = {
  skills: "Skills",
  connectors: "MCP Connectors",
  memory: "Memory",
  upload: "Upload a skill",
};
