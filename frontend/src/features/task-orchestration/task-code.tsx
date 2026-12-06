import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, Copy, FileCode } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingLines } from "@/components/ui/loading-overlay";
import { SqlCodeBlock } from "@/features/database-explorer/sql-code-block";
import { fetchTaskSQL, type GraphNode } from "./api";
import { formatTaskSql, isAccessError } from "./presentation";

/**
 * The code a step runs, in the inspector's Query tab (frame 09): SQL laid out
 * and highlighted, or Python as stored with its packages.
 */
export function TaskCode({
  graphId,
  node,
}: {
  graphId: string;
  node: GraphNode;
}) {
  const navigate = useNavigate();
  const python = node.language === "python";
  const kind = python ? "Python" : "SQL";
  const query = useQuery({
    queryKey: ["task-orchestration", "sql", graphId, node.task_id],
    queryFn: ({ signal }) => fetchTaskSQL(graphId, node.task_id, signal),
  });

  if (query.isLoading) return <LoadingLines rows={4} />;
  if (query.isError) {
    return (
      <EmptyState
        icon={AlertCircle}
        variant="error"
        title={
          isAccessError(query.error)
            ? "Task not found or no access"
            : `Could not load task ${kind}`
        }
        description={`The ${kind} definition is unavailable. Retry to load it.`}
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  }

  const code = query.data?.sql;
  if (!code) {
    return (
      <p className="type-body text-muted-foreground">
        No {kind} definition was recorded for this step.
      </p>
    );
  }
  const copy = () =>
    void navigator.clipboard
      .writeText(code)
      .then(() => toast.success(`${kind} copied`));

  return (
    <div className="flex flex-col gap-3.5">
      {python ? (
        <>
          <p className="type-caption text-muted-foreground">
            Python {query.data?.runtime_version ?? ""}
            {query.data?.packages?.length
              ? ` · Packages: ${query.data.packages.join(", ")}`
              : ""}
          </p>
          <pre
            aria-label="Task Python code"
            className="overflow-x-auto rounded-xl border border-border bg-subtle px-3 py-2.5 type-mono"
          >
            <code>{code}</code>
          </pre>
        </>
      ) : (
        <div className="[&_pre]:px-3 [&_pre]:py-2.5">
          <SqlCodeBlock source={formatTaskSql(code)} label="Task SQL" />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {python ? null : (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void navigate({
                to: "/workspaces",
                search: { q: formatTaskSql(code) },
              })
            }
          >
            <FileCode />
            Open in editor
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={copy}>
          <Copy />
          Copy {kind}
        </Button>
      </div>
    </div>
  );
}
