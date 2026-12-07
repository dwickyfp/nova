/**
 * The contract between the Studio artifact shell and one artifact editor.
 *
 * The shell (`artifact-shell.tsx`, owned by `16-studio-artifacts-core`) draws
 * everything that is the same for every artifact: the header (icon, title,
 * subtitle, version chip, presence, Share, More, full width, close), the
 * Astro status bar, the review panel, version history, the region popover and
 * sharing. An editor draws only its own toolbar, body and footer, and reports
 * what the person selects or marks.
 *
 * Editors (Sheet, Doc, Slides, Canvas, Whiteboard, Chart) are built against
 * this file by `16-studio-artifact-editors`. They register in
 * `editors/index.ts` through `registerArtifactEditor` and never fetch or save
 * on their own: every change goes through `onProposeChange`, which the shell
 * sends to the server as one revision. The server checks the base revision,
 * the person's access and the data role; an editor never decides that.
 *
 * Content is opaque to the shell. Each kind owns the shape of its `content`
 * (`ArtifactContent<K>`) and keeps it free of rows a role cannot see: governed
 * data inside an artifact is a reference (`DataBinding`) that is read with
 * the viewer's role when it is drawn.
 */
import type { ComponentType, LazyExoticComponent } from "react";

// ---------------------------------------------------------------------------
// Kinds and documents

export const ARTIFACT_KINDS = ["sheet", "doc", "slides", "canvas", "whiteboard", "chart"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/**
 * A reference to governed data drawn inside an artifact (a sheet range filled
 * by a query, a chart in a doc or slide). The rows are read when drawn, with
 * the viewer's own role; they are never stored in the artifact.
 */
export type DataBinding = {
  binding_id: string;
  /** A saved query, a semantic view or a native dataset the viewer can open. */
  source: { kind: "query" | "semantic_view" | "dataset"; ref: string; label: string };
};

/**
 * The stored document of one artifact kind. The editor that owns the kind
 * defines `body`; the shell reads only `schema` and `bindings`.
 */
export type ArtifactContent<K extends ArtifactKind = ArtifactKind> = {
  kind: K;
  /** `<kind>/<major>`, e.g. `sheet/1`. Editors upcast older majors on read. */
  schema: string;
  body: Record<string, unknown>;
  bindings: DataBinding[];
};

// ---------------------------------------------------------------------------
// The artifact and its revisions

export type ArtifactAccess = "owner" | "edit" | "view";

export type Person = {
  /** StarRocks principal. */
  principal: string;
  display_name: string;
  /** Two letters for the avatar. */
  initials: string;
};

/** Who made a revision or a change: a person, or Astro acting for a person. */
export type Actor = { type: "person"; person: Person } | { type: "astro"; on_behalf_of: Person };

export type ArtifactSummary = {
  artifact_id: string;
  kind: ArtifactKind;
  title: string;
  /** Short qualifier under the title, e.g. "Rp million" for a sheet. */
  subtitle: string | null;
  owner: Person;
  /** Latest accepted revision. */
  revision: number;
  updated_at: string;
  updated_by: Actor;
  /** The chat thread that made it, when there is one. */
  thread_id: string | null;
  /** The caller's access. Sharing never widens data access, only edit rights. */
  access: ArtifactAccess;
  /** Changes Astro proposed that nobody has accepted or rejected yet. */
  pending_changes: number;
  favorite: boolean;
};

export type ArtifactRevision = {
  artifact_id: string;
  revision: number;
  actor: Actor;
  /** One line, e.g. "2 changes by Astro" or "Sara edited G10". */
  summary: string;
  created_at: string;
  /** The run that made it, so Restore can undo a whole run. */
  run_id: string | null;
  content: ArtifactContent;
};

// ---------------------------------------------------------------------------
// Regions: the area a person marks so Astro works only there (AR9–AR9e)

/**
 * A rectangle in the editor body's own coordinate space (CSS px, relative to
 * the element passed as `bodyRef`). The shell places the area outline, chip
 * and popover from it and fades everything outside.
 */
export type ViewportRect = { x: number; y: number; width: number; height: number };

/**
 * What the person marked, in the editor's own terms. The anchor is what the
 * server and Astro see; the rect is only for drawing.
 */
export type RegionAnchor =
  | { type: "cells"; sheet: string; range: string }
  | { type: "text"; block_ids: string[]; start?: number; end?: number }
  | { type: "elements"; container: string | null; element_ids: string[] }
  | { type: "area"; container: string | null; x: number; y: number; width: number; height: number; element_ids: string[] };

export type ArtifactRegion = {
  anchor: RegionAnchor;
  /** The chip text, e.g. "B7:G13", "Slide 3 · chart", "Area". */
  label: string;
  /** The chip's second part, e.g. "7 stores", "4 shapes". */
  detail: string | null;
  /** Lucide icon name for the chip (e.g. "table", "square-dashed-mouse-pointer"). */
  icon: string;
  rect: ViewportRect;
};

/**
 * The shell owns the marked region and the popover; the editor reports what
 * the person marks. Marking starts from the editor's own tool (a drag on the
 * sheet, the "Mark an area" tool on a whiteboard, touch and hold on a phone)
 * or from the shell's right-click item "Ask Astro about this…".
 */
export type RegionApi = {
  region: ArtifactRegion | null;
  /** True while the shell's "mark an area" mode is on; the editor draws a marquee. */
  marking: boolean;
  /** The editor calls this while dragging (with `final: false`) and on release. */
  mark: (region: ArtifactRegion, options?: { final?: boolean }) => void;
  /** Ask about the current selection: opens the region popover at the region. */
  ask: (region: ArtifactRegion) => void;
  clear: () => void;
  /** While Astro works inside a region, the shell fades everything outside it. */
  confined: boolean;
};

/** The editor's current selection, for the composer chip and the context menu. */
export type ArtifactSelection = {
  region: ArtifactRegion;
  /** Status-bar summary, e.g. "42 cells · Sum 61,834". */
  summary: string | null;
};

// ---------------------------------------------------------------------------
// Changes: everything an editor wants to change goes through the shell

/**
 * One JSON-pointer step inside `content.body` (RFC 6901 paths, e.g.
 * `/sheets/0/cells/G9`). `insert` puts `value` before the array index in the
 * path's last segment (`-` appends).
 */
export type BodyPatch =
  | { op: "set"; path: string; value: unknown }
  | { op: "insert"; path: string; value: unknown }
  | { op: "remove"; path: string };

/**
 * One operation, sent as part of one revision. The server applies the two
 * generic forms to the stored content of the artifact's kind:
 *
 * - `<kind>.patch` with `args: { patches: BodyPatch[] }`;
 * - `<kind>.replace` with `args: { body }` for a whole new body.
 *
 * `target` is the editor's human label for the place it changed ("G2:G13",
 * "Slide 3 · chart"), shown in history and review. `bindings` replaces the
 * content's data bindings when present.
 */
export type ArtifactOperation =
  | { op: `${ArtifactKind}.patch`; target: string | null; args: { patches: BodyPatch[] }; bindings?: DataBinding[] }
  | { op: `${ArtifactKind}.replace`; target: string | null; args: { body: Record<string, unknown> }; bindings?: DataBinding[] };

export type ProposeResult =
  | { status: "applied"; revision: number }
  | { status: "conflict"; latest_revision: number }
  | { status: "refused"; reason_code: string; message: string };

export type ChangeStatus = "pending" | "accepted" | "rejected";

/** A text run in a change summary: plain, inserted (lake, underlined) or deleted (red, struck). */
export type ChangeRun = { text: string; mark: "plain" | "insert" | "delete" };

/** One change Astro proposed and that waits for review (AR8). */
export type ArtifactChange = {
  change_id: string;
  /** 1-based order in the run. */
  index: number;
  /** "Summary · sentence 1", "G2:G13", "Slide 3 · chart". */
  location: string;
  runs: ChangeRun[];
  /** Why Astro made it, in business language. */
  reason: string;
  status: ChangeStatus;
  operations: ArtifactOperation[];
  /**
   * The operations that undo this change. A recorded run is already applied
   * to the stored content, so an editor draws "before" from these; a change
   * still streaming has none and is drawn on top of the content.
   */
  inverse?: ArtifactOperation[];
  /** When Astro proposed it, for "now" / "4 s" on margin cards. */
  created_at?: string;
  /** The anchor the editor scrolls to and outlines for "Show in …". */
  anchor: RegionAnchor;
};

// ---------------------------------------------------------------------------
// Astro and people inside the artifact (AR0 §1–3)

/**
 * A cursor or caret drawn inside the editor body. Astro's tag says what it is
 * doing ("Astro · filling G9"); people show their name. The caller's own
 * cursor is not listed.
 */
export type ArtifactCursor = {
  actor: Actor;
  /** Tag text, e.g. "Astro · editing B7" or "Sara". */
  label: string;
  /** Where it points, in the editor's terms; the editor resolves the position. */
  anchor: RegionAnchor;
  /** Pointer, a text caret or a selection box. */
  shape: "pointer" | "caret" | "selection";
  /** Avatar tone index for people (0–7); Astro is always lake. */
  tone: number | null;
};

export type AstroActivity = {
  state: "working" | "paused" | "finished" | "stopped" | "failed";
  /** "Filling G2:G13", "Working only inside the marked area · drawing the Yes path". */
  detail: string;
  step: number | null;
  steps: number | null;
  /** The area Astro is confined to, when the person marked one. */
  region: RegionAnchor | null;
};

// ---------------------------------------------------------------------------
// The editor component

export type ArtifactEditorProps<K extends ArtifactKind = ArtifactKind> = {
  artifact: ArtifactSummary & { kind: K };
  /** The revision being shown: the latest, or an older one in version history (always read-only). */
  revision: ArtifactRevision & { content: ArtifactContent<K> };
  /**
   * True for viewers (AR10d), for an older revision and while a change is
   * being sent. The editor shows no editing tools and calls no `onProposeChange`.
   */
  readOnly: boolean;
  /** Width class: `panel` beside the chat, `page` at full width, `phone`. */
  /** `tablet`: the panel beside a chat on a tablet, read as a table (frame M6). */
  layout: "panel" | "page" | "phone" | "tablet";
  /** The signed-in person, for content an editor attributes (a comment reply, a sticky note's author). */
  viewer: Person;
  region: RegionApi;
  onSelectionChange: (selection: ArtifactSelection | null) => void;
  /** Send one batch of operations as a new revision on top of `revision.revision`. */
  onProposeChange: (operations: ArtifactOperation[], summary: string) => Promise<ProposeResult>;
  /** Pending Astro changes to draw inline (insert, delete, dashed range). */
  changes: ArtifactChange[];
  /**
   * Accept or reject Astro's changes from inside the editor (a doc's margin
   * cards, a chart shelf's Accept). Empty ids mean every pending change.
   * Absent while read-only.
   */
  onReview?: (decision: "accept" | "reject", changeIds: string[]) => void;
  /** The change the review panel asks to show; the editor scrolls to and outlines it. */
  focusedChange: string | null;
  cursors: ArtifactCursor[];
  activity: AstroActivity | null;
  /** Following Astro: the editor keeps Astro's target in view. Any scroll or click calls `onStopFollowing`. */
  following: boolean;
  onStopFollowing: () => void;
};

/** What an editor registers. */
export type ArtifactEditorModule<K extends ArtifactKind = ArtifactKind> = {
  kind: K;
  /** "Sheet", "Doc", … used in subtitles, cards and filters. */
  label: string;
  /** Lucide icon name for cards, the header and the composer chip. */
  icon: string;
  component: ComponentType<ArtifactEditorProps<K>> | LazyExoticComponent<ComponentType<ArtifactEditorProps<K>>>;
  /** A small static preview for gallery cards and chat cards (no data reads). */
  thumbnail?: ComponentType<{ content: ArtifactContent<K> }>;
  /** Content for "New artifact" of this kind. */
  empty: () => ArtifactContent<K>;
  /** Summarise a region for the chip detail, e.g. "7 stores". */
  describeRegion?: (content: ArtifactContent<K>, anchor: RegionAnchor) => string | null;
  /**
   * The editor's own items for the right-click menu on a selection, drawn
   * under the shell's "Ask Astro about this…" row (AR9c): Cut, Copy, Paste,
   * "Insert 7 rows above", "Delete rows 7–13", … `null` is a divider.
   */
  contextMenu?: (region: ArtifactRegion) => (ContextMenuAction | null)[];
};

export type ContextMenuAction = {
  label: string;
  /** Lucide icon name, or none for an indented row. */
  icon?: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
};

/** The editor plugin component every kind implements. */
export type ArtifactEditor<K extends ArtifactKind = ArtifactKind> = ComponentType<ArtifactEditorProps<K>>;
