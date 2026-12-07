import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "./api";
import {
  bodyLabel,
  buildTaskFlow,
  NODE_HEIGHT,
  NODE_WIDTH,
  V_GAP,
  FLOW_TOP,
  taskFlowViewport,
} from "./task-flow-layout";

function node(name: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    name,
    task_id: `id_${name}`,
    schedule_kind: "manual",
    schedule_expr: null,
    timezone: "UTC",
    overlap_policy: "skip",
    when_expr: null,
    created_by: "alice",
    is_finalizer: false,
    last_state: null,
    ...overrides,
  };
}

function edge(
  parent: string,
  child: string,
  edge_kind: "after" | "finalize" = "after",
): GraphEdge {
  return { parent_task: parent, child_task: child, edge_kind };
}

describe("buildTaskFlow", () => {
  it("places a child one row below its parent", () => {
    const { nodes } = buildTaskFlow([node("a"), node("b")], [edge("a", "b")]);

    const a = nodes.find((n) => n.id === "a")!;
    const b = nodes.find((n) => n.id === "b")!;
    expect(a.position.y).toBe(0);
    expect(b.position.y).toBe(NODE_HEIGHT + V_GAP);
    expect(a.position.x).toBe(b.position.x);
  });

  it("ranks a diamond by depth, not insertion order", () => {
    // a -> b -> d, a -> c -> d: d must sit below both b and c.
    const { nodes } = buildTaskFlow(
      [node("d"), node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("a", "c"), edge("b", "d"), edge("c", "d")],
    );

    const rankOf = (name: string) =>
      nodes.find((n) => n.id === name)!.position.y;
    expect(rankOf("a")).toBe(0);
    expect(rankOf("b")).toBe(rankOf("c"));
    expect(rankOf("d")).toBeGreaterThan(rankOf("b"));
  });

  it("places siblings side by side in separate columns", () => {
    const { nodes } = buildTaskFlow(
      [node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("a", "c")],
    );

    const xs = ["b", "c"].map(
      (name) => nodes.find((n) => n.id === name)!.position.x,
    );
    expect(new Set(xs).size).toBe(2);
    expect(Math.abs(xs[0] - xs[1])).toBeGreaterThanOrEqual(NODE_WIDTH);
    // The row is centred under its parent.
    expect(xs[0] + xs[1]).toBe(0);
  });

  it("renders a finalizer below its target without ranking the target", () => {
    const { nodes, edges } = buildTaskFlow(
      [node("a"), node("f", { is_finalizer: true })],
      [edge("a", "f", "finalize")],
    );

    const a = nodes.find((n) => n.id === "a")!;
    const f = nodes.find((n) => n.id === "f")!;
    expect(a.position.y).toBe(0);
    expect(f.position.y).toBeGreaterThan(a.position.y);
    expect(f.data.isFinalizer).toBe(true);

    const finalizerEdge = edges.find(
      (e) => e.source === "a" && e.target === "f",
    )!;
    expect(finalizerEdge.style?.strokeDasharray).toBeTruthy();
  });

  it("puts a finalizer after the last step and links it from there", () => {
    // a -> b -> c; a -finalize-> f. f runs once the graph has finished, so it
    // sits below c, and b keeps rank 1.
    const { nodes, edges } = buildTaskFlow(
      [node("a"), node("b"), node("c"), node("f", { is_finalizer: true })],
      [edge("a", "b"), edge("b", "c"), edge("a", "f", "finalize")],
    );

    const rankOf = (name: string) =>
      nodes.find((n) => n.id === name)!.position.y / (NODE_HEIGHT + V_GAP);
    expect(rankOf("b")).toBe(1);
    expect(rankOf("f")).toBe(3);
    expect(edges.find((e) => e.target === "f")?.source).toBe("c");
  });

  it("draws the schedule above the first step", () => {
    const { nodes, edges } = buildTaskFlow(
      [node("a"), node("b")],
      [edge("a", "b")],
      { title: "Daily 06:00", caption: "Schedule · Asia/Jakarta" },
    );
    const trigger = nodes.find((n) => n.type === "trigger")!;
    expect(trigger.position.y).toBe(0);
    expect(nodes.find((n) => n.id === "a")!.position.y).toBe(
      NODE_HEIGHT + V_GAP,
    );
    expect(edges.some((e) => e.source === trigger.id && e.target === "a")).toBe(
      true,
    );
  });

  it("terminates on a cycle instead of overflowing the stack", () => {
    const { nodes } = buildTaskFlow(
      [node("a"), node("b")],
      [edge("a", "b"), edge("b", "a")],
    );

    expect(nodes).toHaveLength(2);
    for (const n of nodes) {
      expect(Number.isFinite(n.position.x)).toBe(true);
      expect(Number.isFinite(n.position.y)).toBe(true);
    }
  });

  it("drops an edge whose endpoint is not a known node", () => {
    const { edges } = buildTaskFlow([node("a")], [edge("a", "ghost")]);

    expect(edges).toHaveLength(0);
  });

  it("labels a plain dependency as AFTER by omission, not a mislabel", () => {
    const { edges } = buildTaskFlow([node("a"), node("b")], [edge("a", "b")]);

    expect(edges[0].label).toBeUndefined();
    expect(edges[0].style?.strokeDasharray).toBeUndefined();
  });
});

describe("taskFlowViewport", () => {
  it.each([0, 56, 332])(
    "hangs a graph that fits at 100%% under the note above a %ipx drawer",
    (inset) => {
      const bounds = { x: 0, y: 0, width: 200, height: 74 };
      const viewport = taskFlowViewport(bounds, 1200, 800, inset);
      expect(viewport.zoom).toBe(1);
      expect(viewport.x + bounds.width / 2).toBeCloseTo(600);
      expect(viewport.y).toBe(FLOW_TOP);
    },
  );

  it("fits a tall graph entirely above the drawer at a narrow width", () => {
    const bounds = { x: 0, y: 0, width: 744, height: 1800 };
    const viewport = taskFlowViewport(bounds, 320, 700, 332);
    expect(viewport.y).toBeGreaterThan(0);
    expect(viewport.y + bounds.height * viewport.zoom).toBeLessThan(368);
    expect(viewport.x).toBeGreaterThan(0);
    expect(viewport.x + bounds.width * viewport.zoom).toBeLessThan(320);
  });
});

describe("bodyLabel", () => {
  it("names what a node runs beyond one SQL statement", () => {
    expect(bodyLabel(node("a"))).toBe("");
    expect(bodyLabel(node("a", { language: "sql", statement_count: 3 }))).toBe(
      "3 statements",
    );
    expect(bodyLabel(node("a", { language: "python" }))).toBe("Python");
  });

  it("puts it beside the schedule on the node", () => {
    const { nodes } = buildTaskFlow([node("a", { language: "python" })], []);
    expect(nodes[0].data.schedule).toBe("Manual · Python");
  });
});
