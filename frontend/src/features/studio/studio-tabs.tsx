/**
 * Studio's two workspaces: Agent (the chat) and Dataviz (dashboards with
 * Astro). There is no switch between them; the Dashboards entry in the
 * LakeStudio rail and phone tab bar opens Dataviz (frames M1, M6, M9).
 */
export type StudioTab = "agent" | "dataviz";
