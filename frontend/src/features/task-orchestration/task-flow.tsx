import { useCallback, useEffect, useMemo } from "react";
import {
  ReactFlow,
  Panel,
  useEdgesState,
  useNodesState,
  useNodesInitialized,
  useReactFlow,
  useStore,
  type Edge,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  AlertCircle,
  CircleSlash,
  CircleX,
  Info,
  Minus,
  Plus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/context/theme-provider";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import type { GraphEdge, GraphNode } from "./api";
import {
  buildTaskFlow,
  taskFlowViewport,
  type TaskFlowNode,
} from "./task-flow-layout";
import { TaskNode, TriggerNode } from "./task-node";

const NODE_TYPES = { task: TaskNode, trigger: TriggerNode };

/**
 * The zoom pill in the canvas corner (frame 09): − 100% + Fit. It sits above
 * the run history drawer so it never hides behind it.
 */
function FlowControls({ bottomInset }: { bottomInset: number }) {
  const { getNodes, getNodesBounds, setViewport, zoomIn, zoomOut } =
    useReactFlow<TaskFlowNode, Edge>();
  const initialized = useNodesInitialized();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const zoom = useStore((state) => state.transform[2]);
  const fit = useCallback(() => {
    if (!initialized || !width || !height) return;
    void setViewport(
      taskFlowViewport(getNodesBounds(getNodes()), width, height, bottomInset),
    );
  }, [
    initialized,
    width,
    height,
    bottomInset,
    getNodes,
    getNodesBounds,
    setViewport,
  ]);

  useEffect(() => {
    fit();
  }, [fit]);

  return (
    <div
      className="absolute left-4 z-10 flex h-7 items-center gap-1 rounded-md border border-border bg-surface px-1.5"
      style={{ bottom: bottomInset + 16 }}
    >
      <button
        type="button"
        aria-label="Zoom out"
        className="flex size-[18px] items-center justify-center rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => void zoomOut()}
      >
        <Minus className="size-3" />
      </button>
      <span className="min-w-8 text-center type-caption text-foreground tabular-nums">
        {Math.round(zoom * 100)}%
      </span>
      <button
        type="button"
        aria-label="Zoom in"
        className="flex size-[18px] items-center justify-center rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => void zoomIn()}
      >
        <Plus className="size-3" />
      </button>
      <button
        type="button"
        aria-label="Fit view"
        title="Fit view"
        className="rounded-xs px-1 type-caption text-ink-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={fit}
      >
        Fit
      </button>
    </div>
  );
}

export function TaskFlow({
  nodes: graphNodes,
  edges: graphEdges,
  isLoading,
  isError,
  onRetry,
  bottomInset = 0,
  selectedName,
  onSelect,
  note,
  noteTone = "neutral",
  trigger,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  /** Pixels hidden behind the bottom drawer, so the fit can avoid them. */
  bottomInset?: number;
  /** The step shown in the inspector. */
  selectedName?: string | null;
  onSelect?: (name: string | null) => void;
  /** One line at the top of the canvas, such as who the task runs as. */
  note?: string;
  /** A failed last run turns the note red (frame 09c). */
  noteTone?: "neutral" | "danger";
  /** The schedule drawn above the first step; keep it referentially stable. */
  trigger?: { title: string; caption: string };
}) {
  // React Flow tags its root with the colour mode, and the theme tokens are
  // scoped to that class, so it must follow the app theme.
  const { resolvedTheme } = useTheme();
  const initial = useMemo(
    () => buildTaskFlow(graphNodes, graphEdges, trigger),
    [graphNodes, graphEdges, trigger],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initial.edges);

  // The graph definition is refetched when the route changes; without this the
  // canvas would keep rendering the previous task's flow because `useNodesState`
  // captures its initial value only once. Selection follows the inspector.
  useEffect(() => {
    setNodes(initial.nodes);
    setEdges(initial.edges);
  }, [initial, setEdges, setNodes]);
  useEffect(() => {
    setNodes((current) =>
      current.map((node) => ({ ...node, selected: node.id === selectedName })),
    );
  }, [initial, selectedName, setNodes]);

  if (isLoading) {
    return (
      <div className="p-4">
        <LoadingLines rows={5} />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="p-4">
        <EmptyState
          variant="error"
          icon={AlertCircle}
          title="Could not load the task flow"
          description="The task API did not respond. Retry to load the graph definition."
          action={
            <Button variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        />
      </div>
    );
  }

  if (graphNodes.length === 0) {
    return (
      <div className="p-4">
        <EmptyState
          icon={CircleSlash}
          title="This task has no steps"
          description="The task definition holds no nodes. A task always has at least itself; a missing node means its definition is no longer readable."
        />
      </div>
    );
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onNodeClick={(_event, node) => {
        if (node.type !== "trigger") onSelect?.(node.id);
      }}
      onPaneClick={() => onSelect?.(null)}
      nodeTypes={NODE_TYPES}
      colorMode={resolvedTheme}
      minZoom={0.01}
      maxZoom={1.5}
      nodesConnectable={false}
      nodesDraggable
      elementsSelectable
      edgesFocusable={false}
      deleteKeyCode={null}
      multiSelectionKeyCode={null}
      proOptions={{ hideAttribution: true }}
      className="bg-subtle [&_.react-flow\_\_edge-path]:!stroke-input [&_.react-flow\_\_edge-path]:!stroke-1 [&_.react-flow\_\_edge-text]:fill-muted-foreground [&_.react-flow\_\_node]:!border-0"
    >
      {note ? (
        <Panel position="top-center" className="!mt-[18px]">
          {noteTone === "danger" ? (
            <span
              role="status"
              className="flex h-6 items-center gap-1.5 rounded-xl bg-status-danger-bg px-2.5 type-caption text-status-danger"
            >
              <CircleX aria-hidden="true" className="size-3" />
              {note}
            </span>
          ) : (
            <span className="flex h-6 items-center gap-1.5 rounded-xl border border-border bg-surface px-2.5 type-caption text-ink-secondary">
              <Info
                aria-hidden="true"
                className="size-3 text-muted-foreground"
              />
              {note}
            </span>
          )}
        </Panel>
      ) : null}
      <FlowControls bottomInset={bottomInset} />
    </ReactFlow>
  );
}
