import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { emptyChart, SHELVES } from "./model";

registerArtifactEditor({
  kind: "chart",
  label: "Chart",
  icon: "chart-column",
  component: lazy(() => import("./chart-editor").then((m) => ({ default: m.ChartEditor }))),
  empty: emptyChart,
  describeRegion: (_content, anchor) => {
    if (anchor.type !== "elements") return null;
    const shelf = SHELVES.find((s) => s.id === anchor.element_ids[0]);
    return shelf ? `${shelf.label} shelf` : null;
  },
});
