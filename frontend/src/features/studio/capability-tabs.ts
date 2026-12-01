/** The three Capabilities tabs and their labels, shared by the page and the breadcrumb. */
export type CapabilityTab = "skills" | "connectors" | "memory";

export const CAPABILITY_LABEL: Record<CapabilityTab, string> = {
  skills: "Skills",
  connectors: "MCP Connectors",
  memory: "Memory",
};
