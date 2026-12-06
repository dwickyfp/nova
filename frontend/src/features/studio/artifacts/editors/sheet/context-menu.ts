/**
 * The sheet's items in the right-click menu on a selection (AR9c). The
 * registry asks for them with the region alone, so the open sheet editor
 * binds what the items do; with no editor bound the menu has no sheet items.
 */
import type { ArtifactRegion, ContextMenuAction } from "../../editor-contract";
import { parseRange, type CellBox, type Shift } from "./model";

export type SheetMenuAction = "cut" | "copy" | "paste" | "insert-rows" | "insert-columns" | "clear" | "delete-rows" | "comment" | "format" | "chart";

export type SheetMenuBinding = {
  sheetId: string;
  readOnly: boolean;
  /** Why a shift cannot be made, or null. */
  blocked: (shift: Shift) => string | null;
  run: (action: SheetMenuAction, box: CellBox) => void;
};

let bound: SheetMenuBinding | null = null;

/** The open editor binds its actions; the returned function unbinds them. */
export function bindSheetMenu(binding: SheetMenuBinding): () => void {
  bound = binding;
  return () => { if (bound === binding) bound = null; };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function sheetContextMenu(region: ArtifactRegion): (ContextMenuAction | null)[] {
  const binding = bound;
  const anchor = region.anchor;
  if (!binding || anchor.type !== "cells" || (anchor.sheet && anchor.sheet !== binding.sheetId)) return [];
  const box = parseRange(anchor.range);
  if (!box) return [];
  const rows = box.r1 - box.r0 + 1, cols = box.c1 - box.c0 + 1;
  const ro = binding.readOnly;
  const item = (action: SheetMenuAction, label: string, extra: Partial<ContextMenuAction> = {}): ContextMenuAction =>
    ({ label, run: () => binding.run(action, box), ...extra, disabled: extra.disabled || (ro && action !== "copy" && action !== "chart") });
  return [
    item("cut", "Cut", { icon: "scissors", shortcut: "⌘X" }),
    item("copy", "Copy", { icon: "copy", shortcut: "⌘C" }),
    item("paste", "Paste", { icon: "clipboard-paste", shortcut: "⌘V" }),
    null,
    item("insert-rows", `Insert ${plural(rows, "row")} above`, { icon: "rows-3", disabled: !!binding.blocked({ axis: "row", at: box.r0, count: rows }) }),
    item("insert-columns", `Insert ${plural(cols, "column")} left`, { icon: "columns-3", disabled: !!binding.blocked({ axis: "col", at: box.c0, count: cols }) }),
    item("clear", "Clear contents", { shortcut: "⌫" }),
    item("delete-rows", rows === 1 ? `Delete row ${box.r0 + 1}` : `Delete rows ${box.r0 + 1}–${box.r1 + 1}`,
      { icon: "trash", danger: true, disabled: !!binding.blocked({ axis: "row", at: box.r0, count: -rows }) }),
    null,
    item("comment", "Add comment", { icon: "message-square-plus", shortcut: "⌥⌘M" }),
    item("format", "Format cells…", { icon: "palette", shortcut: "⌘1" }),
    item("chart", "Chart this range", { icon: "chart-column" }),
  ];
}
