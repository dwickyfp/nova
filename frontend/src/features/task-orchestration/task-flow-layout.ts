import {
  getViewportForBounds,
  type Edge,
  type Node,
  type Rect,
  type BuiltInEdge,
} from "@xyflow/react";
import type { GraphEdge, GraphNode, ScheduleKind, TaskRunState } from "./api";
import { formatSchedule, type ToneName } from "./presentation";

/** Dagre-free layered layout: parent ranks above, child ranks below (frame 09). */

export type TaskNodeData = {
  label: string;
  schedule: string;
  /** What the step runs: "SQL", "3 statements", "Python". */
  kind: string;
  language: "sql" | "python";
  isFinalizer: boolean;
  lastState: TaskRunState | null;
  tone: ToneName;
  [key: string]: unknown;
};

export type TaskFlowNode = Node<TaskNodeData, "task">;

/** The schedule that starts the task, drawn above its first step. */
export type TriggerNodeData = {
  title: string;
  caption: string;
  [key: string]: unknown;
};

export type TriggerFlowNode = Node<TriggerNodeData, "trigger">;

export const TRIGGER_ID = "__trigger__";

export const NODE_WIDTH = 280;
export const NODE_HEIGHT = 52;
/** The connector between two ranks (frame 09: a 22 px link). */
export const V_GAP = 22;
export const H_GAP = 24;

const DEFAULT_POSITION = { x: 0, y: 0 };

/**
 * Assign each node a rank: 0 for a node with no incoming dependency edge, then
 * one past its deepest parent. Finalizer edges are excluded from the ranking —
 * a finalizer runs *after* the graph completes, so it must not push its target
 * to a later rank — but the finalizer node itself still gets placed after its
 * target.
 *
 * Cycles (which a hand-edited graph could contain) are broken by ignoring an
 * edge back to an already-ranked node, so layout always terminates.
 */
function rankNodes(
  nodes: GraphNode[],
  edges: GraphEdge[],
): Map<string, number> {
  const names = new Set(nodes.map((node) => node.name));
  const dependencies = edges.filter((edge) => edge.edge_kind !== "finalize");
  const ranks = new Map<string, number>();
  const byName = new Map(nodes.map((node) => [node.name, node]));

  const parents = new Map<string, string[]>();
  for (const edge of dependencies) {
    if (!names.has(edge.parent_task) || !names.has(edge.child_task)) continue;
    const list = parents.get(edge.child_task) ?? [];
    list.push(edge.parent_task);
    parents.set(edge.child_task, list);
  }

  const visiting = new Set<string>();
  function rank(name: string): number {
    const cached = ranks.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return 0; // cycle guard
    visiting.add(name);
    const ownParents = parents.get(name) ?? [];
    const value = ownParents.length
      ? Math.max(...ownParents.map((parent) => rank(parent) + 1))
      : 0;
    visiting.delete(name);
    ranks.set(name, value);
    return value;
  }
  for (const node of byName.keys()) rank(node);

  // A finalizer runs after the whole graph completes, so it sits below the
  // last step (frame 09: Notify at the end of the chain).
  const finalizers = new Set(
    edges
      .filter(
        (edge) =>
          edge.edge_kind === "finalize" &&
          names.has(edge.parent_task) &&
          names.has(edge.child_task),
      )
      .map((edge) => edge.child_task),
  );
  let last = -1;
  for (const [name, value] of ranks) {
    if (!finalizers.has(name)) last = Math.max(last, value);
  }
  for (const name of finalizers) ranks.set(name, last + 1);
  return ranks;
}

export function buildTaskFlow(
  nodes: GraphNode[],
  edges: GraphEdge[],
  trigger?: { title: string; caption: string },
): { nodes: (TaskFlowNode | TriggerFlowNode)[]; edges: Edge[] } {
  const ranks = rankNodes(nodes, edges);
  if (trigger) for (const [name, value] of ranks) ranks.set(name, value + 1);
  const columns = new Map<number, string[]>();
  for (const node of nodes) {
    const rank = ranks.get(node.name) ?? 0;
    const column = columns.get(rank) ?? [];
    column.push(node.name);
    columns.set(rank, column);
  }
  for (const column of columns.values()) column.sort();

  const positionOf = new Map<string, { x: number; y: number }>();
  for (const [rank, row] of columns) {
    row.forEach((name, index) => {
      positionOf.set(name, {
        x: (index - (row.length - 1) / 2) * (NODE_WIDTH + H_GAP),
        y: rank * (NODE_HEIGHT + V_GAP),
      });
    });
  }

  const flowNodes: (TaskFlowNode | TriggerFlowNode)[] = nodes.map((node) => ({
    id: node.name,
    type: "task" as const,
    position: positionOf.get(node.name) ?? DEFAULT_POSITION,
    data: {
      label: node.is_finalizer ? `${node.name} (finalizer)` : node.name,
      schedule: [
        formatSchedule(node.schedule_kind as ScheduleKind, node.schedule_expr),
        bodyLabel(node),
      ]
        .filter(Boolean)
        .join(" · "),
      kind: bodyLabel(node) || "SQL",
      language: node.language === "python" ? "python" : "sql",
      isFinalizer: node.is_finalizer,
      lastState: node.last_state,
      tone: taskNodeTone(node),
    },
    sourcePosition: "bottom" as never,
    targetPosition: "top" as never,
  }));

  const flowEdges: Edge[] = [];
  if (trigger) {
    flowNodes.unshift({
      id: TRIGGER_ID,
      type: "trigger",
      position: { x: 0, y: 0 },
      selectable: false,
      data: { title: trigger.title, caption: trigger.caption },
    });
    const roots = nodes.filter(
      (node) => !node.is_finalizer && (ranks.get(node.name) ?? 0) === 1,
    );
    for (const root of roots) {
      flowEdges.push({
        id: `${TRIGGER_ID}->${root.name}`,
        source: TRIGGER_ID,
        target: root.name,
        type: "smoothstep",
        pathOptions: { offset: 6, borderRadius: 6 },
      } as BuiltInEdge);
    }
  }
  // A finalizer runs once the graph has finished, so its link starts at the
  // last steps rather than at the root it is attached to.
  const finalRank = Math.max(
    -1,
    ...nodes
      .filter((node) => !node.is_finalizer)
      .map((node) => ranks.get(node.name) ?? 0),
  );
  const lastSteps = nodes.filter(
    (node) => !node.is_finalizer && ranks.get(node.name) === finalRank,
  );
  for (const edge of edges) {
    const known =
      positionOf.has(edge.parent_task) && positionOf.has(edge.child_task);
    if (!known) continue;
    const isFinalizer = edge.edge_kind === "finalize";
    const sources = isFinalizer
      ? lastSteps.map((node) => node.name)
      : [edge.parent_task];
    for (const source of sources) {
      const flowEdge: BuiltInEdge = {
        id: `${source}->${edge.child_task}:${edge.edge_kind}`,
        source,
        target: edge.child_task,
        type: "smoothstep",
        // The rows sit 22 px apart, so the bend must fit inside that gap.
        pathOptions: { offset: 6, borderRadius: 6 },
        animated: false,
        style: isFinalizer ? { strokeDasharray: "4 3" } : undefined,
      };
      flowEdges.push(flowEdge);
    }
  }

  return { nodes: flowNodes, edges: flowEdges };
}

function taskNodeTone(node: GraphNode): ToneName {
  if (node.is_finalizer) return "primary";
  switch (node.last_state) {
    case "success":
      return "success";
    case "failed":
      return "danger";
    case "running":
      return "info";
    case "abandoned":
      return "warning";
    default:
      return "neutral";
  }
}

/**
 * Where the first card sits when the graph fits at 100% (frame 09): 18 px of
 * canvas padding, the 24 px note, then one 22 px link.
 */
export const FLOW_TOP = 18 + 24 + V_GAP;

/**
 * A graph that fits at 100% hangs from the top of the canvas under the note,
 * centred across (frame 09). A larger one zooms out to fit the space above
 * the drawer.
 */
export function taskFlowViewport(
  bounds: Rect,
  width: number,
  height: number,
  bottomInset: number,
): { x: number; y: number; zoom: number } {
  const visible = Math.max(1, height - Math.max(0, bottomInset));
  if (bounds.width <= width - 32 && bounds.height + FLOW_TOP + 18 <= visible) {
    return {
      x: Math.round((width - bounds.width) / 2 - bounds.x),
      y: FLOW_TOP - bounds.y,
      zoom: 1,
    };
  }
  return getViewportForBounds(bounds, width, visible, 0.01, 1, 0.2);
}

/** What a node runs, when it is more than one SQL statement. */
export function bodyLabel(node: GraphNode): string {
  if (node.language === "python") return "Python";
  const count = node.statement_count ?? 1;
  return count > 1 ? `${count} statements` : "";
}
