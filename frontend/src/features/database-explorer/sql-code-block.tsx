import { highlightExplorerSql } from "./sql-highlighter";

export function SqlCodeBlock({
  source,
  label = "SQL",
}: {
  source: string;
  label?: string;
}) {
  const highlighted = highlightExplorerSql(source);

  return (
    <pre
      aria-label={`${label} syntax highlighted code`}
      className="sql-code-block hljs overflow-x-auto rounded-xl border border-border bg-subtle px-4 py-3 type-mono"
    >
      {highlighted ? (
        <code dangerouslySetInnerHTML={{ __html: highlighted }} />
      ) : (
        <code>{source}</code>
      )}
    </pre>
  );
}
