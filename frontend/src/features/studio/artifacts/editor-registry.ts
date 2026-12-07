/**
 * Editors register here; the shell looks them up by kind. A kind with no
 * editor registered opens in the shell's read-only fallback, which says the
 * artifact cannot be edited here yet.
 */
import type { ArtifactEditorModule, ArtifactKind } from "./editor-contract";

const editors = new Map<ArtifactKind, ArtifactEditorModule>();

export function registerArtifactEditor<K extends ArtifactKind>(module: ArtifactEditorModule<K>): void {
  editors.set(module.kind, module as unknown as ArtifactEditorModule);
}

export function artifactEditor(kind: ArtifactKind): ArtifactEditorModule | null {
  return editors.get(kind) ?? null;
}

/** Labels and icons used before an editor registers (cards, filters, chips). */
export const KIND_META: Record<ArtifactKind, { label: string; icon: string }> = {
  sheet: { label: "Sheet", icon: "sheet" },
  doc: { label: "Doc", icon: "file-text" },
  slides: { label: "Slides", icon: "presentation" },
  canvas: { label: "Canvas", icon: "app-window" },
  whiteboard: { label: "Whiteboard", icon: "pen-tool" },
  chart: { label: "Chart", icon: "chart-column" },
};
