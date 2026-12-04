import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { canvasBody, emptyCanvas } from "./model";

registerArtifactEditor({
  kind: "canvas",
  label: "Canvas",
  icon: "app-window",
  component: lazy(() => import("./canvas-editor").then((m) => ({ default: m.CanvasEditor }))),
  empty: emptyCanvas,
  describeRegion: (content, anchor) => {
    if (anchor.type !== "elements") return null;
    const blocks = canvasBody(content).blocks.filter((b) => anchor.element_ids.includes(b.block_id));
    return blocks.length === 1 ? (blocks[0].type === "section" ? "section" : blocks[0].type.replace("_", " ")) : blocks.length ? `${blocks.length} parts` : null;
  },
});
