import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { emptySlides, slidesBody } from "./model";

registerArtifactEditor({
  kind: "slides",
  label: "Slides",
  icon: "presentation",
  component: lazy(() => import("./slides-editor").then((m) => ({ default: m.SlidesEditor }))),
  empty: emptySlides,
  describeRegion: (content, anchor) => {
    if (anchor.type !== "elements" && anchor.type !== "area") return null;
    const slide = slidesBody(content).slides.find((s) => s.slide_id === anchor.container);
    const items = slide?.elements.filter((e) => anchor.element_ids.includes(e.element_id)) ?? [];
    if (!items.length) return null;
    return items.length === 1 ? (items[0].type === "chart" ? "chart" : items[0].type) : `${items.length} items`;
  },
});
