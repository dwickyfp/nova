import { AssistantPanel } from "./assistant-panel";
import { useAssistantPanelProps } from "./assistant-provider";

/**
 * The global Astro panel. Mounted once in the authenticated layout so every
 * route shares one conversation and one open/closed state. The top bar's
 * "Astro" control opens and closes it. On `lg` and up the panel is an inline
 * column of the content surface; below `lg` it becomes a `Sheet`.
 */
export function AssistantDock() {
  const panelProps = useAssistantPanelProps();
  return <AssistantPanel {...panelProps} />;
}
