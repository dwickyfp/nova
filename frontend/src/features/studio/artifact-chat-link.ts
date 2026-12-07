/**
 * The link between a chat and the artifact open beside it (L10, AR2–AR9e,
 * AR10b). The split view owns it: the chat reads which artifact is open and
 * the area the person marked, sends them with each message, and reports
 * Astro's work on the artifact so the panel can show "Astro is editing" with
 * a Stop that stops the chat's run.
 */
import { createContext, useContext } from "react";
import { MousePointer2, SquareDashedMousePointer, Table, TextSelect, type LucideIcon } from "lucide-react";
import type { ArtifactKind, ArtifactRegion, RegionAnchor } from "./artifacts/editor-contract";

/** Astro's work on the open artifact during a chat run. */
export type ArtifactChatWork = {
  /** "Reading the doc", or the summary of the changes being written. */
  detail: string;
  stop: () => void;
} | null;

export type ArtifactChatLink = {
  artifactId: string;
  title: string | null;
  kind: ArtifactKind | null;
  /** Opened with "Edit with AI": the composer starts with the artifact mentioned. */
  mentioned: boolean;
  /** The area the person marked or selected; Astro changes only this. */
  region: ArtifactRegion | null;
  clearRegion: () => void;
  reportWork: (work: ArtifactChatWork) => void;
};

const LinkContext = createContext<ArtifactChatLink | null>(null);

export const ArtifactChatLinkProvider = LinkContext.Provider;

export function useArtifactChatLink(): ArtifactChatLink | null {
  return useContext(LinkContext);
}

/** What a message sends about the open artifact (`artifact` in the turn request). */
export function artifactTurnInput(link: ArtifactChatLink | null) {
  if (!link) return null;
  return {
    artifact_id: link.artifactId,
    ...(link.region ? { region: { label: link.region.label.slice(0, 120), anchor: link.region.anchor } } : {}),
  };
}

const NOUN: Record<RegionAnchor["type"], string> = {
  cells: "range",
  text: "text",
  elements: "selection",
  area: "area",
};

const ICON: Record<RegionAnchor["type"], LucideIcon> = {
  cells: Table,
  text: TextSelect,
  elements: MousePointer2,
  area: SquareDashedMousePointer,
};

export function regionNoun(region: ArtifactRegion): string {
  return NOUN[region.anchor.type] ?? "area";
}

export function regionIcon(region: ArtifactRegion): LucideIcon {
  return ICON[region.anchor.type] ?? SquareDashedMousePointer;
}

/** The composer's prompt while an artifact is open (AR2, AR10b). */
export function artifactPlaceholder(link: ArtifactChatLink | null): string | null {
  if (!link) return null;
  if (link.region) return `What should change in this ${regionNoun(link.region)}?`;
  return "Reply to Astro, or select something in the artifact";
}

/** "Reading the doc" for the artifact tools; null for every other tool. */
export function artifactWorkDetail(toolName: string, kind: ArtifactKind | null, summary?: string): string | null {
  const noun = kind === "slides" ? "deck" : kind ?? "artifact";
  if (toolName === "studio_artifact_read") return `Reading the ${noun}`;
  if (toolName === "studio_artifact_propose") return summary?.trim() || `Writing changes to the ${noun}`;
  return null;
}
