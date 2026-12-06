import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { sheetContextMenu } from "./context-menu";
import { emptySheet, parseRange, sheetBody } from "./model";

registerArtifactEditor({
  kind: "sheet",
  label: "Sheet",
  icon: "sheet",
  component: lazy(() => import("./sheet-editor").then((m) => ({ default: m.SheetArtifact }))),
  empty: emptySheet,
  contextMenu: sheetContextMenu,
  describeRegion: (content, anchor) => {
    if (anchor.type !== "cells") return null;
    const box = parseRange(anchor.range);
    const sheet = sheetBody(content).sheets.find((s) => s.sheet_id === anchor.sheet);
    if (!box || !sheet) return null;
    // A block of store rows reads as "7 stores"; anything else as its cell count.
    const rows = box.r1 - box.r0 + 1;
    const keyHeader = sheet.cells[`B${sheet.header_rows[0] ?? 1}`]?.value;
    return typeof keyHeader === "string" && box.c0 <= 1 && box.c1 >= 1 ? `${rows} ${keyHeader.toLowerCase()}s` : `${rows * (box.c1 - box.c0 + 1)} cells`;
  },
});
