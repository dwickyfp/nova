import { lazy } from "react";
import { registerArtifactEditor } from "../../editor-registry";
import { docBody, emptyDoc, isText, plain } from "./model";

registerArtifactEditor({
  kind: "doc",
  label: "Doc",
  icon: "file-text",
  component: lazy(() => import("./doc-editor").then((m) => ({ default: m.DocEditor }))),
  empty: emptyDoc,
  describeRegion: (content, anchor) => {
    if (anchor.type !== "text") return null;
    const blocks = docBody(content).blocks.filter((b) => anchor.block_ids.includes(b.block_id));
    const text = blocks.map((b) => (isText(b) ? plain(b.spans) : "")).join(" ");
    const part = anchor.start !== undefined && anchor.end !== undefined && anchor.end > anchor.start && blocks.length === 1 ? text.slice(anchor.start, anchor.end) : text;
    const words = part.trim() ? part.trim().split(/\s+/).length : 0;
    return blocks.some((b) => b.type === "chart") ? "chart" : `${words} words`;
  },
});
