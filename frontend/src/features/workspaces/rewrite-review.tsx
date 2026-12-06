import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ProposedRewrite } from "@/features/assistant/query-attach";
import { rewriteBlocks } from "./rewrite-blocks";

/**
 * Astro's suggested SQL, floating over the editor as one unified diff: the
 * current lines on top, the suggested lines below them.
 */
export function RewriteReview({
  rewrite,
  onCancel,
  onApply,
  onApplyAndRun,
}: {
  rewrite: ProposedRewrite;
  onCancel: () => void;
  onApply: () => void;
  onApplyAndRun: () => void;
}) {
  const blocks = rewriteBlocks(rewrite);
  const rows = blocks.flatMap((block) => block.rows);
  const added = rows.filter((row) => row.kind === "added").length;
  const removed = rows.filter((row) => row.kind === "removed").length;

  return (
    <section
      aria-label="Suggested change from Astro"
      className="pointer-events-auto flex max-h-[min(60%,26rem)] flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
    >
      <header className="flex h-10 items-center gap-2 border-b border-divider px-3">
        <p className="type-body-medium text-foreground">Suggested change</p>
        <p className="type-caption text-muted-foreground">from Astro</p>
        <p className="ml-auto type-mono tabular-nums">
          <span className={added ? "text-success-strong" : "text-muted-foreground"}>
            +{added}
          </span>{" "}
          <span className={removed ? "text-destructive" : "text-muted-foreground"}>
            −{removed}
          </span>
        </p>
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-2">
        {blocks.map((block) => (
          <div key={block.key} className="py-1">
            {blocks.length > 1 ? (
              <p className="px-2 pb-1 type-mono text-muted-foreground">
                Line {block.line}
              </p>
            ) : null}
            <ol className="overflow-x-auto rounded-md type-mono leading-5">
              {block.rows.map((row, index) => (
                <li
                  key={`${row.kind}-${row.old ?? ""}-${row.new ?? ""}-${index}`}
                  className={cn(
                    "grid w-max min-w-full grid-cols-[2.25rem_2.25rem_1rem_auto]",
                    row.kind === "removed" && "bg-destructive/10",
                    row.kind === "added" && "bg-success/15",
                    row.kind === "context" && "text-muted-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="select-none pr-2 text-right text-disabled tabular-nums"
                  >
                    {row.old}
                  </span>
                  <span
                    aria-hidden="true"
                    className="select-none pr-2 text-right text-disabled tabular-nums"
                  >
                    {row.new}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "select-none",
                      row.kind === "removed" && "text-destructive",
                      row.kind === "added" && "text-success-strong",
                    )}
                  >
                    {row.kind === "removed" ? "−" : row.kind === "added" ? "+" : ""}
                  </span>
                  <span className="whitespace-pre pr-3">
                    {row.kind === "context" ? null : (
                      <span className="sr-only">
                        {row.kind === "removed" ? "Removed: " : "Added: "}
                      </span>
                    )}
                    {row.text || " "}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>

      <footer className="flex h-11 items-center justify-end gap-1.5 border-t border-divider px-3">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onApply}>
          Apply
        </Button>
        <Button type="button" size="sm" onClick={onApplyAndRun}>
          Apply and run
        </Button>
      </footer>
    </section>
  );
}
