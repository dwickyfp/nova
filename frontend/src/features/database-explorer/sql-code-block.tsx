import { highlightExplorerSql } from "./sql-highlighter";

export function SqlCodeBlock({
  source,
  label = "SQL",
}: {
  source: string;
  label?: string;
}) {
  const highlighted = highlightExplorerSql(source);
  const lineCount = source.split("\n").length;

  // Line numbers sit in their own gutter so the code keeps exactly the source text.
  return (
    <div className="flex overflow-hidden rounded-xl border border-border bg-subtle py-3 type-mono">
      <div aria-hidden className="w-9 shrink-0 text-right text-disabled select-none">
        {Array.from({ length: lineCount }, (_, i) => (
          <div key={i}>{i + 1}</div>
        ))}
      </div>
      <pre
        aria-label={`${label} syntax highlighted code`}
        className="sql-code-block hljs min-w-0 flex-1 overflow-x-auto ps-4 pe-4"
      >
        {highlighted ? (
          <code dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <code>{source}</code>
        )}
      </pre>
    </div>
  );
}
