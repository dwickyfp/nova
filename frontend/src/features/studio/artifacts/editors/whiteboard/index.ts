import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { boardBody, emptyWhiteboard, shapeCount } from "./model";

registerArtifactEditor({
  kind: "whiteboard",
  label: "Whiteboard",
  icon: "pen-tool",
  component: lazy(() => import("./whiteboard-editor").then((m) => ({ default: m.WhiteboardEditor }))),
  empty: emptyWhiteboard,
  describeRegion: (content, anchor) => {
    if (anchor.type !== "elements" && anchor.type !== "area") return null;
    const ids = new Set(boardBody(content).shapes.map((s) => s.shape_id));
    const n = anchor.element_ids.filter((id) => ids.has(id)).length;
    return n ? shapeCount(n) : null;
  },
});
